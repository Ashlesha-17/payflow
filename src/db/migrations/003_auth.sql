CREATE TABLE IF NOT EXISTS merchants (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id  UUID NOT NULL REFERENCES merchants (id),
    key_prefix   TEXT NOT NULL,                 -- first chars, safe to display
    key_hash     TEXT NOT NULL UNIQUE,          -- SHA-256 of the full key
    role         TEXT NOT NULL CHECK (role IN ('admin', 'merchant')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at   TIMESTAMPTZ
);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS merchant_id UUID REFERENCES merchants (id);
CREATE INDEX IF NOT EXISTS idx_accounts_merchant ON accounts (merchant_id);