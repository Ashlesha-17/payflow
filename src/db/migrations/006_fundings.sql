CREATE TABLE IF NOT EXISTS fundings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id      UUID NOT NULL REFERENCES accounts (id),
    requester_id    UUID NOT NULL REFERENCES merchants (id),   -- who made the request
    amount          BIGINT NOT NULL CHECK (amount > 0),        -- paise
    status          TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
    failure_code    TEXT,
    failure_reason  TEXT,
    provider_ref    TEXT,
    transaction_id  UUID REFERENCES ledger_transactions (id),
    idempotency_key TEXT,
    request_hash    TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (requester_id, idempotency_key)        -- rows without a key never conflict
);
CREATE INDEX IF NOT EXISTS idx_fundings_pending ON fundings (created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_fundings_account ON fundings (account_id, created_at DESC);

-- The account that "holds" the money coming in from the bank. It goes negative,
-- like your bank account in the earlier demos, so all balances still add up to zero.
INSERT INTO accounts (id, owner_ref, type)
VALUES ('00000000-0000-0000-0000-0000000000b1', 'bank-clearing', 'system')
ON CONFLICT (id) DO NOTHING;