CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Accounts: user wallets and system accounts (e.g. the simulated bank)
CREATE TABLE accounts (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_ref   TEXT NOT NULL,                       -- user/merchant id, added properly later
    type        TEXT NOT NULL CHECK (type IN ('user', 'system')),
    currency    CHAR(3) NOT NULL DEFAULT 'INR',
    balance     BIGINT NOT NULL DEFAULT 0,           -- paise, never floats
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- user wallets can never go negative; system accounts may
    CONSTRAINT balance_non_negative_for_users
        CHECK (type = 'system' OR balance >= 0)
);

CREATE INDEX idx_accounts_owner_ref ON accounts (owner_ref);

-- One row per money movement; groups the debit and credit entries together
CREATE TABLE ledger_transactions (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type        TEXT NOT NULL,                       -- 'topup', 'transfer', 'refund', ...
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Immutable double-entry rows
CREATE TABLE ledger_entries (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  UUID NOT NULL REFERENCES ledger_transactions (id),
    account_id      UUID NOT NULL REFERENCES accounts (id),
    direction       TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount          BIGINT NOT NULL CHECK (amount > 0),   -- paise
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_ledger_entries_account ON ledger_entries (account_id, id DESC);
CREATE INDEX idx_ledger_entries_txn ON ledger_entries (transaction_id);

-- Ledger rows can never be changed or deleted
CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_no_update
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();