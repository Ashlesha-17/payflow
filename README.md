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