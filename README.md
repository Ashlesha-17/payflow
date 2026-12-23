# PayFlow

[![CI](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml)

A payments backend: wallets, payments, refunds and webhooks on a double-entry ledger.
Built with Node.js, TypeScript, PostgreSQL, Redis and Docker, and tested with Jest.

## What it does

- **Double-entry ledger** with row-level locking. 100 parallel transfers produce zero overspends and no deadlocks.
- **Idempotency keys**, so retried requests move money exactly once, even when they arrive at the same time.
- **Payment lifecycle** as a state machine: authorize, capture, void and partial refunds, with funds held in escrow.
- **Signed webhooks** (HMAC) using a transactional outbox, exponential-backoff retries and a dead-letter state.
- **Rate limiting** per API key with a Redis token bucket.
- **Circuit breaker** around a simulated bank, plus a reconciliation job that settles timed-out payments.
- **API keys** with merchant isolation and admin-only endpoints.

## Run it

```bash
git clone https://github.com/Ashlesha-17/payflow.git
cd payflow
cp .env.example .env        # on Windows: copy .env.example .env
docker compose up -d        # starts Postgres and Redis (tables are created on first start)
npm install
npm test                    # runs the whole test suite
npm run dev                 # starts the API on http://localhost:3000
```

Full documentation (architecture diagram, API reference, demo and load-test results) is coming soon.