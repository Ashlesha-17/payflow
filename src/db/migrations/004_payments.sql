CREATE TABLE IF NOT EXISTS payments (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id          UUID NOT NULL REFERENCES merchants (id),
    payer_account_id     UUID NOT NULL REFERENCES accounts (id),
    merchant_account_id  UUID NOT NULL REFERENCES accounts (id),
    amount               BIGINT NOT NULL CHECK (amount > 0),          -- paise
    refunded_amount      BIGINT NOT NULL DEFAULT 0,
    status               TEXT NOT NULL CHECK (status IN
        ('created', 'authorized', 'captured', 'failed', 'voided', 'partially_refunded', 'refunded')),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT refunded_within_amount CHECK (refunded_amount >= 0 AND refunded_amount <= amount),
    CONSTRAINT payer_differs_from_merchant CHECK (payer_account_id <> merchant_account_id)
);
CREATE INDEX IF NOT EXISTS idx_payments_merchant ON payments (merchant_id, created_at DESC);

-- Audit trail: one row per status change
CREATE TABLE IF NOT EXISTS payment_events (
    id           BIGSERIAL PRIMARY KEY,
    payment_id   UUID NOT NULL REFERENCES payments (id),
    from_status  TEXT,
    to_status    TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_events_payment ON payment_events (payment_id, id);

CREATE TABLE IF NOT EXISTS refunds (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id      UUID NOT NULL REFERENCES payments (id),
    amount          BIGINT NOT NULL CHECK (amount > 0),
    transaction_id  UUID NOT NULL REFERENCES ledger_transactions (id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refunds_payment ON refunds (payment_id);

-- The holding account used between authorize and capture (fixed id so code can reference it)
INSERT INTO accounts (id, owner_ref, type)
VALUES ('00000000-0000-0000-0000-0000000000e5', 'escrow', 'system')
ON CONFLICT (id) DO NOTHING;