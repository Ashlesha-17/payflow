# PayFlow

[![CI](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml)

A payments backend: wallets, payments, refunds and webhooks on a double-entry ledger.
It is built to stay correct under retries, crashes and concurrent requests.

> **Portfolio project.** The bank is simulated and no real money moves.

**Stack:** Node.js · TypeScript · Express · PostgreSQL · Redis · Docker · Jest · GitHub Actions

## Highlights

| Problem | How PayFlow handles it |
|---|---|
| Two requests spend the same balance | Row-level locks (`SELECT ... FOR UPDATE`). 100 parallel transfers on one wallet produce exactly the affordable number of successes, and no deadlocks. |
| A client retries after a timeout | `Idempotency-Key` header. A repeated or concurrent request moves money exactly once. |
| Payments need a clear lifecycle | State machine: created → authorized → captured → partially refunded / refunded, with funds held in escrow. |
| Merchants need to hear about events | HMAC-signed webhooks from a transactional outbox, with exponential-backoff retries and a dead-letter state. |
| One client floods the API | Redis token bucket per API key (atomic Lua script), `429` with `Retry-After`. |
| The bank is slow or down | Circuit breaker (closed, open, half-open). A timed-out charge stays *pending* and a reconciliation job settles it by asking the bank. |
| Ledger entries must never be rewritten | Append-only ledger, enforced by a database trigger. |

## Architecture

```mermaid
flowchart LR
  client["Merchant or client"] -->|"HTTPS + API key"| api["API<br/>Express + TypeScript"]
  api -->|"rate limit check"| redis[("Redis")]
  api -->|"ledger, payments, outbox"| pg[("PostgreSQL")]
  api -->|"through a circuit breaker"| bank["Simulated bank"]
  worker["Webhook worker"] -->|"claims due deliveries"| pg
  worker -->|"signed POST with retries"| hook["Merchant webhook endpoint"]
```

- The **API** authenticates every request, rate limits it, and writes money movements to PostgreSQL in single transactions.
- **PostgreSQL** holds everything that must be correct: the ledger, payments, idempotency records and the webhook outbox.
- **Redis** only holds rate-limit counters, which are safe to lose.
- The **worker** is a separate process that sends webhooks, so a slow merchant server never slows the API.

## Quick start

You need Node.js 22 and Docker.

```bash
git clone https://github.com/Ashlesha-17/payflow.git
cd payflow
cp .env.example .env          # on Windows: copy .env.example .env
docker compose up -d          # starts PostgreSQL and Redis; the tables are created on first start
npm install
npm test                      # runs the full test suite
npm run dev                   # starts the API on http://localhost:3000
```

In a second terminal, start the webhook worker:

```bash
npm run worker
```

Check that it is running, and create your first admin API key (it is shown once, so save it):

```bash
curl http://localhost:3000/health
npm run create-key -- admin "Admin"
```

Ports used locally: API `3000`, PostgreSQL `5433`, Redis `6380`.

If you ever change a file in `src/db/migrations`, remove the database volume (`docker compose down -v`) so the files run again.