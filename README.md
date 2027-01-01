# PayFlow

[![CI](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Ashlesha-17/payflow/actions/workflows/ci.yml)

A payments backend: wallets, payments, refunds and webhooks on a double-entry ledger.
It is built to stay correct under retries, crashes and concurrent requests.

> **Portfolio project.** The bank is simulated and no real money moves.

**Stack:** Node.js · TypeScript · Express · PostgreSQL · Redis · Docker · Jest · GitHub Actions

## Contents

- [Highlights](#highlights)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [API](#api)
- [How it works](#how-it-works)
- [Data model](#data-model)
- [Design decisions](#design-decisions)
- [Testing and CI](#testing-and-ci)
- [Performance](#performance)
- [Known limitations](#known-limitations)
- [Project structure](#project-structure)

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

| Command | What it does |
|---|---|
| `npm run dev` | Starts the API with auto-reload |
| `npm run worker` | Starts the webhook delivery worker |
| `npm test` | Runs all tests (needs PostgreSQL and Redis running) |
| `npx tsc --noEmit` | Type-checks the whole project |
| `npm run create-key -- <admin\|merchant> "<name>"` | Creates a merchant and prints its API key once |

## Configuration

Settings come from environment variables (see `.env.example`).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | API port |
| `DATABASE_URL` | required | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6380` | Redis connection string |
| `RATE_LIMIT_CAPACITY` | `100` | Token bucket size per API key (at least 2) |
| `RATE_LIMIT_REFILL_PER_SEC` | `20` | Tokens added per second |
| `RATE_LIMIT_ENABLED` | on | Set to `false` to switch rate limiting off |
| `ALLOW_LOCAL_WEBHOOKS` | off | Set to `true` to allow `http://localhost` webhook URLs (development only) |
| `BANK_TIMEOUT_MS` | `2000` | How long to wait for the simulated bank |
| `BANK_BREAKER_OPEN_MS` | `10000` | How long the circuit breaker stays open before testing the bank again |
| `NODE_ENV` | unset | `production` switches off the `/provider` demo routes |

## API

Base URL: `http://localhost:3000`

### Conventions

- **Authentication:** every endpoint except `GET /health` needs `Authorization: Bearer pf_live_...`. Keys are stored only as SHA-256 hashes and are shown once, when they are created.
- **Roles:** an **admin** can do everything. A **merchant** can only see and use its own accounts, payments, fundings and webhook endpoints. Anything that belongs to another merchant answers `404`, so ids cannot be probed.
- **Money** is an integer number of **paise** (`12050` is ₹120.50). Ids are UUIDs and timestamps are ISO 8601 in UTC.
- **Idempotency:** send an `Idempotency-Key` header (up to 255 characters) on `POST /transfers`, `/accounts/:id/topup`, `/payments`, `/payments/:id/refund` and `/fundings`. A replayed response carries `Idempotent-Replayed: true`.
- **Rate limits:** every response carries `X-RateLimit-Limit` and `X-RateLimit-Remaining`. When the bucket is empty the API answers `429` with a `Retry-After` header.
- **Pagination:** list endpoints return `{ "items": [...], "nextCursor": "..." }`. Pass `nextCursor` back as `?cursor=` to get the next page, and `nextCursor` is `null` on the last page.

### Endpoints

**Accounts and ledger**

| Method | Path | Who | What it does |
|---|---|---|---|
| `POST` | `/accounts` | any | Create an account. Merchants get user accounts that they own. Admins can also create `system` accounts (such as a bank) and choose the owner. |
| `GET` | `/accounts/:id` | any | Account details and balance |
| `GET` | `/accounts/:id/transactions` | any | Ledger history, newest first (`limit` 1 to 100, `cursor`). Amounts are signed: credits are positive and debits are negative. |
| `POST` | `/accounts/:id/topup` | admin | Move money from a system account into a wallet (idempotent) |
| `POST` | `/transfers` | any | Move money between two accounts (merchants: their own accounts only) (idempotent) |

**Payments**

| Method | Path | Who | What it does |
|---|---|---|---|
| `POST` | `/payments` | any | Create a payment from a customer wallet to a merchant wallet (idempotent) |
| `GET` | `/payments/:id` | any | The payment and its full status history |
| `POST` | `/payments/:id/authorize` | any | Hold the funds in escrow. If the customer cannot afford it, the payment becomes `failed` and the answer is `422`. |
| `POST` | `/payments/:id/capture` | any | Pay the merchant from escrow |
| `POST` | `/payments/:id/void` | any | Release the hold back to the customer |
| `POST` | `/payments/:id/refund` | any | Full or partial refund (`{ "amount": ... }`), never more than was paid (idempotent) |

**Wallet funding through the bank**

| Method | Path | Who | What it does |
|---|---|---|---|
| `POST` | `/fundings` | any | Fund a wallet from the bank (idempotent). `201` succeeded, `202` pending (the bank timed out and the outcome is unknown), `422` declined, `503` bank unavailable or circuit open. |
| `GET` | `/fundings/:id` | any | Funding status |

**Webhooks**

| Method | Path | Who | What it does |
|---|---|---|---|
| `POST` | `/webhooks/endpoints` | any | Register a URL. The signing secret (`whsec_...`) is returned once. |
| `GET` | `/webhooks/endpoints` | any | List active endpoints |
| `DELETE` | `/webhooks/endpoints/:id` | any | Deactivate an endpoint (`204`) |
| `GET` | `/webhooks/deliveries` | any | Delivery log (`status` = `pending`, `delivered` or `dead`; `limit`) |
| `POST` | `/webhooks/deliveries/:id/retry` | any | Re-queue a `dead` delivery |

**Admin and demo tools**

| Method | Path | Who | What it does |
|---|---|---|---|
| `POST` | `/merchants` | admin | Create a merchant and its API key |
| `POST` | `/reconciliation/fundings` | admin | Settle pending fundings by asking the bank (`minAgeSeconds`, `limit`, `fundingIds`) |
| `GET` | `/provider` | admin | Simulated bank settings and circuit breaker state |
| `POST` | `/provider/chaos` | admin | Make the simulated bank slow, flaky, declining or down (`latencyMs`, `errorRate`, `declineRate`, `down`) |
| `POST` | `/provider/reset` | admin | Reset the simulated bank and the breaker |
| `GET` | `/provider/charges/:reference` | admin | What the bank really did with a reference (a funding id) |

The `/provider` routes are demo tools and are switched off when `NODE_ENV=production`.

### Errors

Errors always look like this:

```json
{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "Insufficient funds" } }
```

Validation errors can also include a `details` array with the fields that were wrong. Failed fundings also include the `funding` object.

| Status | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `INVALID_JSON` | Bad input |
| 401 | `UNAUTHORIZED` | Missing, unknown or revoked API key |
| 403 | `FORBIDDEN` | The key's role is not allowed to do this |
| 404 | `NOT_FOUND`, `ROUTE_NOT_FOUND` | Does not exist, or belongs to another merchant |
| 409 | `INVALID_STATE` | The payment's status does not allow this action |
| 422 | `INSUFFICIENT_FUNDS` | Not enough balance |
| 422 | `IDEMPOTENCY_KEY_REUSED` | The same key was already used for a different request |
| 422 | `REFUND_EXCEEDS_PAYMENT` | Refunds would add up to more than the payment |
| 422 | `PROVIDER_DECLINED` | The bank declined the funding |
| 429 | `RATE_LIMITED` | Too many requests. See `Retry-After`. |
| 503 | `PROVIDER_UNAVAILABLE`, `CIRCUIT_OPEN` | The bank failed, or calls to it are temporarily disabled |

### Walkthrough

The commands below use bash syntax. On Windows, run them in Git Bash, or translate them to PowerShell. Replace the `<...>` placeholders with values from earlier responses.

```bash
export BASE=http://localhost:3000
export ADMIN_KEY=pf_live_...          # from: npm run create-key -- admin "Admin"
```

**1. Create a merchant (admin).** The API key is shown only in this response.

```bash
curl -s -X POST $BASE/merchants \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Chai Corner"}'
```
```json
{ "merchantId": "f46c4cd0-...", "apiKey": "pf_live_...", "role": "merchant" }
```
Use that key as `MERCHANT_KEY` for the merchant's calls below.

**2. Create a customer wallet and a shop wallet** (as the merchant), and a bank account (as the admin).

```bash
curl -s -X POST $BASE/accounts -H "Authorization: Bearer $MERCHANT_KEY" \
  -H "Content-Type: application/json" -d '{"ownerRef":"customer"}'
```
```json
{ "id": "82ace9b7-...", "ownerRef": "customer", "type": "user", "currency": "INR", "balance": 0, "merchantId": "f46c4cd0-..." }
```
Repeat with `{"ownerRef":"shop"}`. As the admin, create the bank with `{"ownerRef":"bank","type":"system"}`.

**3. Put ₹500 in the customer's wallet (admin).**

```bash
curl -s -X POST $BASE/accounts/<customer-id>/topup \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: topup-001" \
  -d '{"bankAccountId":"<bank-id>","amount":50000}'
```
```json
{ "transactionId": "b59c2b5d-..." }
```

**4. Create, authorize and capture a ₹120 payment (as the merchant).**

```bash
curl -s -X POST $BASE/payments -H "Authorization: Bearer $MERCHANT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"payerAccountId":"<customer-id>","merchantAccountId":"<shop-id>","amount":12000}'
```
```json
{ "id": "cd6826e0-...", "merchantId": "f46c4cd0-...", "payerAccountId": "82ace9b7-...", "merchantAccountId": "f0327f41-...",
  "amount": 12000, "refundedAmount": 0, "status": "created", "createdAt": "2026-12-21T20:52:13.134Z" }
```
```bash
curl -s -X POST $BASE/payments/<payment-id>/authorize -H "Authorization: Bearer $MERCHANT_KEY"
curl -s -X POST $BASE/payments/<payment-id>/capture   -H "Authorization: Bearer $MERCHANT_KEY"
```
After `authorize` the customer's wallet is down by 12000 (held in escrow), and after `capture` the shop's wallet is up by 12000.

**5. Refund ₹50 of it.**

```bash
curl -s -X POST $BASE/payments/<payment-id>/refund -H "Authorization: Bearer $MERCHANT_KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: refund-001" -d '{"amount":5000}'
```
```json
{ "refundId": "...", "transactionId": "...", "paymentId": "cd6826e0-...", "amount": 5000,
  "status": "partially_refunded", "refundedAmount": 5000 }
```

**6. See the ledger history of the shop's wallet.**

```bash
curl -s "$BASE/accounts/<shop-id>/transactions?limit=10" -H "Authorization: Bearer $MERCHANT_KEY"
```
```json
{ "items": [
    { "entryId": "11", "transactionId": "...", "type": "refund",  "direction": "DEBIT",  "amount": -5000,  "counterpartyAccountId": "82ace9b7-...", "createdAt": "..." },
    { "entryId": "9",  "transactionId": "...", "type": "capture", "direction": "CREDIT", "amount": 12000, "counterpartyAccountId": "00000000-0000-0000-0000-0000000000e5", "createdAt": "..." }
  ],
  "nextCursor": null }
```

### Webhook events

Register an endpoint and PayFlow sends a signed `POST` for each of these events:
`payment.created`, `payment.authorized`, `payment.captured`, `payment.voided`, `payment.failed`, `payment.partially_refunded`, `payment.refunded`, `funding.succeeded` and `funding.failed`.

```bash
curl -s -X POST $BASE/webhooks/endpoints -H "Authorization: Bearer $MERCHANT_KEY" \
  -H "Content-Type: application/json" -d '{"url":"https://example.com/hooks/payflow"}'
```

Headers on every delivery: `PayFlow-Signature`, `PayFlow-Event-Id` and `PayFlow-Event-Type`. Body:

```json
{
  "id": "7d168e96-f5e6-46d6-889d-dad51a23562b",
  "type": "payment.captured",
  "createdAt": "2026-12-21T20:52:13.337Z",
  "data": {
    "payment": {
      "id": "cd6826e0-b6a8-43a0-9c69-cd19404fdfef",
      "merchantId": "f46c4cd0-...",
      "payerAccountId": "82ace9b7-...",
      "merchantAccountId": "f0327f41-...",
      "amount": 5000,
      "refundedAmount": 0,
      "status": "captured",
      "createdAt": "2026-12-21T20:52:13.134Z"
    }
  }
}
```

Funding events carry `data.funding` instead of `data.payment`. For a signature-checking receiver, see [`examples/webhook-receiver.ts`](examples/webhook-receiver.ts).

## How it works

### The ledger

Every account has a balance in **paise** (₹100.50 is stored as `10050`), so there are no floating-point errors.
Every movement of money is written as **two ledger entries**: a debit on the sender and a credit on the receiver, in one database transaction.
A balance is always `credits − debits`, so the balances of all accounts add up to zero.
The `ledger_entries` table is append-only: a trigger rejects any update or delete, so a mistake is fixed with a new reversing entry.

Example: a top-up of ₹500 from the bank, then a transfer of ₹120.50 from Alice to Bob.

| Step | Bank | Alice | Bob | Sum |
|---|---|---|---|---|
| Start | 0 | 0 | 0 | 0 |
| Top-up Alice with 50000 | -50000 | 50000 | 0 | 0 |
| Alice pays Bob 12050 | -50000 | 37950 | 12050 | 0 |

To stop two requests from spending the same money, a transfer locks both accounts (always in the same id order, so opposite transfers cannot deadlock), checks the balance, writes the entries and updates both balances. Wallets can never go negative, and a database constraint backs that up. System accounts such as the bank can.

### Payment lifecycle

```mermaid
stateDiagram-v2
  [*] --> created
  created --> authorized: authorize, funds held in escrow
  created --> failed: customer cannot afford it
  authorized --> captured: capture, merchant is paid
  authorized --> voided: void, hold released
  captured --> partially_refunded: partial refund
  captured --> refunded: full refund
  partially_refunded --> partially_refunded: another partial refund
  partially_refunded --> refunded: rest of the amount refunded
```

| Action | Money movement |
|---|---|
| Authorize | customer wallet → escrow |
| Capture | escrow → merchant wallet |
| Void | escrow → customer wallet |
| Refund | merchant wallet → customer wallet (never more than was paid) |

Legal transitions are defined in one place and unit-tested, and every status change is recorded in an audit table.
Each change runs under a lock on the payment row, so 10 simultaneous capture requests pay the merchant exactly once.

### Idempotency

Clients send an `Idempotency-Key` header on requests that move money. PayFlow stores the key with a fingerprint of the request, in the **same transaction** as the money movement:

- the same key and the same request returns the original result and moves no money
- the same key with a different request is rejected with `422`
- identical requests that arrive at the same time are serialized by the unique index in Postgres, so only one runs
- failed requests roll back together with their key, so the client can retry after fixing the problem

### Webhooks

```mermaid
sequenceDiagram
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant M as Merchant server
  API->>DB: change payment status, write event, queue delivery in one transaction
  W->>DB: claim due deliveries using SKIP LOCKED
  W->>M: POST the signed event
  alt merchant answers 2xx
    M-->>W: 200 OK
    W->>DB: mark delivered
  else error or timeout
    W->>DB: schedule a retry
  end
```

- **Transactional outbox:** the event is written in the same transaction as the state change, so an event exists if and only if the change really happened.
- **Signed:** each request carries `PayFlow-Signature: t=<timestamp>,v1=<HMAC-SHA256 of "timestamp.body">`. Receivers verify the signature in constant time and reject old timestamps. See [`examples/webhook-receiver.ts`](examples/webhook-receiver.ts).
- **Retries:** failed deliveries are retried after about 5, 10, 20, 40 and 80 seconds (with a little jitter). After 6 failed attempts a delivery is marked `dead`, and the merchant can re-queue it through the API.
- **At-least-once:** a retry carries the same `PayFlow-Event-Id`, so receivers can de-duplicate. Events can arrive out of order, so the payload includes the payment's status and timestamps.
- **Safe URLs:** webhook URLs must be `https` and cannot point at private or metadata addresses, and redirects are never followed.

### Funding a wallet through the bank, and the circuit breaker

Wallets are funded from a simulated bank. The call to the bank is made **outside** any database transaction, so a slow network never holds database locks.

```mermaid
flowchart TD
  A["POST /fundings"] --> B["Save the funding as pending"]
  B --> C["Call the bank through the circuit breaker"]
  C -->|"approved"| D["Credit the wallet, status succeeded"]
  C -->|"declined"| E["Status failed"]
  C -->|"error, or breaker open"| F["Status failed, nothing was charged"]
  C -->|"timeout"| G["Stays pending, outcome unknown"]
  G --> H["Reconciliation asks the bank what happened"]
  H --> D
  H --> E
```

The three ways a bank call can go wrong are treated differently:

| Outcome | Did the bank charge? | Wallet | Counts against the breaker? |
|---|---|---|---|
| Declined | Refused it | untouched | No (the bank answered normally) |
| Server error, or breaker open | No | untouched | Yes |
| Timeout | **Unknown** | untouched, funding stays `pending` | Yes |

The funding's id is sent to the bank as a reference, so retries can never charge twice.

```mermaid
stateDiagram-v2
  [*] --> CLOSED
  CLOSED --> OPEN: failure rate too high
  OPEN --> HALF_OPEN: after the cool-down
  HALF_OPEN --> CLOSED: trial calls succeed
  HALF_OPEN --> OPEN: a trial call fails
```

- **Closed:** calls go through, and the breaker watches the last 10 calls.
- **Open:** calls fail immediately with `CIRCUIT_OPEN` and the bank is not touched.
- **Half-open:** after the cool-down a few trial calls test the bank, and one failure re-opens the breaker.

**Reconciliation:** a pending funding older than the grace period is settled by asking the bank what it did with that reference, then crediting the wallet or marking the funding failed. It uses the same locked step as the normal request path, so a funding can never be credited twice. If the bank is unreachable, the funding stays pending and is retried on the next run.

### Rate limiting

Every API key has a token bucket in Redis (a capacity of 100 and a refill of 20 tokens per second by default). Reads cost 1 token and requests that write cost 2.
The bucket update runs as one Lua script inside Redis, so parallel requests cannot all see the same token count, and it uses Redis's own clock.
An empty bucket gives `429` with `Retry-After`, and responses carry `X-RateLimit-Limit` and `X-RateLimit-Remaining`.
If Redis is down, requests are allowed through, because the ledger stays correct without the limiter.

## Data model

Created by the SQL files in `src/db/migrations`, which run in order.

| Table | Purpose |
|---|---|
| `accounts` | Wallets and system accounts. `balance` is in paise, and a constraint keeps user wallets from going negative. |
| `ledger_transactions` | One row per money movement (`topup`, `transfer`, `capture`, `refund`, `funding`, ...) |
| `ledger_entries` | Append-only debit and credit rows, two or more per transaction. A trigger blocks updates and deletes. |
| `idempotency_keys` | Idempotency key, request fingerprint and stored response |
| `merchants`, `api_keys` | Merchants and their hashed API keys, with roles and revocation |
| `payments`, `payment_events`, `refunds` | The payment, its status history, and each refund |
| `fundings` | Wallet fundings through the bank, including the ones whose outcome is unknown (`pending`) |
| `webhook_endpoints`, `webhook_events`, `webhook_deliveries` | Registered URLs, the event outbox, and the delivery queue |

## Design decisions

1. **Money is an integer number of paise.** There are no floats anywhere near money. The ledger entries are the source of truth, and `accounts.balance` is a cached total updated in the same transaction as the entries. The cost is that two representations could drift if the code had a bug, which is why the tests check that they agree.
2. **Locks are taken in a fixed order.** A transfer locks its two accounts in ascending id order, so two opposite transfers cannot wait on each other forever. The deadlock test runs 100 opposite transfers.
3. **The webhook queue lives in PostgreSQL.** Writing the event in the same transaction as the state change (the outbox pattern) makes it impossible to have a change without its event. Workers claim rows with `FOR UPDATE SKIP LOCKED` and a lease, so several workers can run, and a crashed worker's jobs come back after 60 seconds. The trade-off is polling and limited throughput, and past a certain scale this would move to a real message broker.
4. **The bank is called outside the database transaction.** Holding a transaction open across a network call would tie up connections and locks. So the funding is saved first as `pending`, the bank is called, and the result is recorded in a short second transaction.
5. **A timeout means "unknown", not "failed".** The bank may have taken the money and lost the reply. Marking it failed would lose the customer's money, and marking it succeeded would credit money that was never confirmed. The funding stays `pending` and reconciliation asks the bank, using the funding id as the reference. The bank treats a repeated reference as the same charge, so asking or retrying cannot double charge.
6. **Two idempotency mechanisms, on purpose.** For ledger operations the key is stored in the same transaction as the money movement. Fundings include an external call that cannot sit inside a transaction, so they use a unique index on the funding row and send the funding id to the bank as its own idempotency reference.
7. **The circuit breaker only counts unhealthy answers.** A decline means the bank is working, so it does not count. Errors and timeouts do. The breaker uses a rolling window with a minimum number of calls, so one unlucky request cannot open it, and a clock that tests can control.
8. **Rate limiting is atomic and fails open.** The token bucket is a single Lua script using Redis's clock, so concurrent requests and several API servers agree. If Redis is down, requests are allowed, because PostgreSQL still guarantees the money is right and only the flood protection is lost.
9. **API keys are hashed with SHA-256.** They are long random strings, so there is nothing to brute-force, and SHA-256 is fast to check on every request. Passwords would need bcrypt or argon2, but API keys do not.
10. **Other merchants' resources answer `404`, not `403`.** A `403` would confirm that an id exists.
11. **The worker is a separate process.** Webhook delivery can be slow because it depends on merchants' servers. A separate process means that never affects API latency, and it can be scaled on its own.

## Testing and CI

113 tests in 14 suites, run by Jest and Supertest against real PostgreSQL and Redis (not mocks).

```bash
docker compose up -d       # PostgreSQL and Redis must be running
npm test                   # everything
npx jest tests/transfer.test.ts     # one file
npx tsc --noEmit           # type check
```

What the tests cover:

- **Concurrency:** 100 parallel transfers on one wallet (exactly the affordable number succeed), 100 opposite-direction transfers (no deadlock), 10 parallel captures (the merchant is paid once), 10 parallel refunds (never more than the payment), 8 parallel requests with the same idempotency key, 5 parallel fundings with the same key (the bank is charged once), and 100 parallel token-bucket requests (exactly the capacity is granted).
- **Idempotency:** replays, conflicting request bodies, per-merchant key separation, and failures that do not store the key.
- **Payments:** every legal and illegal state transition, escrow balances, and refund limits.
- **Webhooks:** signature verification and tampering, replay protection, retries with backoff, the dead-letter state and manual retry, the outbox rolling back with the state change, merchant isolation, and URL safety.
- **Resilience:** all three circuit breaker states with a fake clock, the three bank failure types, reconciliation of unknown outcomes, and the bank being unreachable during reconciliation.
- **Access rules:** authentication, revoked keys, merchant isolation and admin-only routes.

The rate limiter is switched off in tests unless a test switches it on, so the other suites are not throttled.
Tests write to the database you point them at, and the ledger is append-only, so a long-lived development database accumulates test rows.

**CI** (GitHub Actions) runs on every push: install, type check, create the schema from the migration files, then all tests, against fresh PostgreSQL 16 and Redis 7 containers.
## Screenshots

**CI: all 113 tests passing on a clean machine**

![CI run](docs/ci-run.png)

**A signed webhook as a merchant's server receives it**

![Webhook headers](docs/webhook-headers.png)

**Circuit breaker: five bank errors open the breaker, then calls fail fast without touching the bank**

![Circuit breaker demo](docs/circuit-breaker.png)

## Performance

Load test with [k6](https://k6.io) (`loadtest/payflow.js`), 60 seconds per run, three runs:
30 transfers per second, 8 payment flows per second (create, authorize, capture) and 30 history reads per second (two requests each),
which is about 114 requests per second in total.

| | Median of 3 runs |
|---|---|
| Throughput | 114 requests/s |
| Failed requests | 0% |
| p95 latency, all requests | 25 ms |
| p95 latency by type | transfers 28 ms, payments 25 ms, reads 10 ms |

Across the three runs, p95 latency was between 24 and 49 ms. One run had a short stall (maximum latency 2.8 s) with no failures.

**Conditions:** one API instance, PostgreSQL and Redis in Docker on the same laptop as the load generator (Intel Core i3-1115G4, 2 cores / 4 threads, 8 GB RAM), with the rate limiter and the reconciliation timer switched off.
Numbers from a laptop are a rough guide and not a capacity guarantee.

**Limit found:** at about twice this load (roughly 210 requests per second), p95 latency rose to 1.3 s because requests queued up.
I have not yet isolated the cause. My guess is the shared escrow row that every payment locks, and the database connection pool of 10.

Run it yourself (the API must be started with `RATE_LIMIT_ENABLED=false` and `RECONCILE_INTERVAL_SECONDS=0`):

```bash
k6 run -e ADMIN_KEY=<an admin key> -e SCALE=0.5 -e DURATION=60s loadtest/payflow.js
```

## Known limitations

This is a portfolio project, so some things are deliberately simple.

**Simplified on purpose**
- The bank is simulated. There is no real payment provider, no card data, no PCI scope and no real money. Everything is in one currency (INR).
- There is one shared escrow account, so every authorization locks the same row. That limits throughput, and a production system would hold funds per merchant or per payment.
- The circuit breaker and the simulated bank keep their state in one process's memory. Several API instances would each have their own breaker, and a shared breaker would keep its state in Redis.
- Authorized payments never expire on their own.

**Edges I know about**
- Webhook events for one payment can arrive out of order, because deliveries are sent in parallel. Receivers should use the status and timestamps in the payload.
- Webhook signing secrets are stored in plain text, because they must be readable to sign requests. A production system would encrypt them at rest.
- Webhook URLs are checked for private addresses by their text, so a hostname that resolves to a private IP could get through. A production fix would check the resolved address at connection time.
- There is no rate limit before authentication, so requests with bad keys still reach the database.
- Deactivating a webhook endpoint leaves its pending deliveries to be marked dead the next time they come due, not immediately.
- Old idempotency keys and webhook events are never cleaned up.

**Not built yet**
- A scheduled integrity check of the whole ledger (every balance against its entries, and the total across all accounts)
- Reconciliation on a timer (today an admin triggers it through the API)
- Load-test numbers
- A migration runner (the SQL files run automatically on a new database, or by hand)
- OpenAPI documentation, and a deployment

## Project structure

```
src/
  app.ts, server.ts, worker.ts      Express app, API entry point, webhook worker
  config/env.ts                     validated environment settings
  db/                               PostgreSQL pool, Redis client, migrations/ (001 to 006)
  errors.ts                         application error types
  lib/circuitBreaker.ts             generic circuit breaker
  middleware/                       authentication, error handling, rate limiting
  modules/
    accounts/                       accounts, ledger writes, transfers
    auth/                           API key creation and verification
    fundings/                       wallet funding through the bank
    idempotency/                    idempotency key handling
    merchants/                      merchant creation
    payments/                       payment lifecycle and state machine
    provider/                       simulated bank, breaker wiring, demo controls
    ratelimit/                      token bucket (Lua script)
    reconciliation/                 settling pending fundings
    transactions/                   ledger history with cursor pagination
    webhooks/                       outbox, signing, delivery worker, URL safety
  scripts/createKey.ts              creates API keys from the command line
tests/                              Jest and Supertest tests
examples/webhook-receiver.ts        a receiver that verifies PayFlow signatures
.github/workflows/ci.yml            CI pipeline
docker-compose.yml                  PostgreSQL and Redis for local development
```

---

Built by [Ashlesha Mandhare](https://github.com/Ashlesha-17).