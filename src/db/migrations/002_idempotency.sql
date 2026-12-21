CREATE TABLE idempotency_keys (
    scope         TEXT NOT NULL,          -- which operation: 'transfer', 'topup', ...
    key           TEXT NOT NULL,          -- the client's Idempotency-Key header
    request_hash  TEXT NOT NULL,          -- fingerprint of the request body
    response      JSONB,                  -- stored result, replayed on retry
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, key)
);

CREATE INDEX idx_idempotency_keys_created ON idempotency_keys (created_at);