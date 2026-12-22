import { createHash } from "crypto";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool";
import { IdempotencyKeyReusedError, NotFoundError, ValidationError } from "../../errors";
import { CallTimeoutError, CircuitOpenError } from "../../lib/circuitBreaker";
import { findAccount } from "../accounts/accounts.repo";
import { getAccount, moveMoney } from "../accounts/accounts.service";
import type { AuthContext } from "../auth/apiKeys";
import { ProviderDeclinedError, ProviderUnavailableError } from "../provider/errors";
import { chargeBank } from "../provider/providerClient";
import { emitEvent } from "../webhooks/events";

// Holding account created by migration 006
export const PROVIDER_CLEARING_ACCOUNT_ID = "00000000-0000-0000-0000-0000000000b1";

const COLUMNS =
  "id, account_id, amount, status, failure_code, failure_reason, provider_ref, transaction_id, created_at";

const inputSchema = z.object({
  accountId: z.string().uuid(),
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), // paise
});

export interface Funding {
  id: string;
  accountId: string;
  amount: number;
  status: "pending" | "succeeded" | "failed";
  failureCode: string | null;
  failureReason: string | null;
  providerRef: string | null;
  transactionId: string | null;
  createdAt: string;
}

export type Outcome =
  | { kind: "succeeded"; providerRef: string }
  | { kind: "failed"; code: string; reason: string } // the bank did NOT take the money
  | { kind: "unknown" }; // timeout: the bank may or may not have taken the money

function toFunding(row: any): Funding {
  return {
    id: row.id,
    accountId: row.account_id,
    amount: Number(row.amount),
    status: row.status,
    failureCode: row.failure_code ?? null,
    failureReason: row.failure_reason ?? null,
    providerRef: row.provider_ref ?? null,
    transactionId: row.transaction_id ?? null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// Asks the bank, and turns whatever happens into one of three outcomes
async function callBank(funding: Funding): Promise<Outcome> {
  try {
    const { providerRef } = await chargeBank(funding.id, funding.amount);
    return { kind: "succeeded", providerRef };
  } catch (err) {
    if (err instanceof ProviderDeclinedError) {
      return { kind: "failed", code: "PROVIDER_DECLINED", reason: err.message };
    }
    if (err instanceof CircuitOpenError) {
      return { kind: "failed", code: "CIRCUIT_OPEN", reason: "The bank connection is temporarily disabled" };
    }
    if (err instanceof ProviderUnavailableError) {
      return { kind: "failed", code: "PROVIDER_UNAVAILABLE", reason: err.message };
    }
    if (err instanceof CallTimeoutError) return { kind: "unknown" };
    throw err; // a bug: leave the funding pending rather than guess
  }
}

// Records the result in one database transaction. The row lock and the pending check
// make this safe to call from the request AND from the reconciliation job: whoever
// gets there first settles it, and the other one sees it is already settled.
export async function settle(funding: Funding, outcome: Outcome): Promise<Funding> {
  if (outcome.kind === "unknown") return funding;

  return withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT ${COLUMNS} FROM fundings WHERE id = $1 FOR UPDATE`,
      [funding.id]
    );
    const current = toFunding(locked.rows[0]);
    if (current.status !== "pending") return current; // already settled by someone else

    let updatedRow;
    if (outcome.kind === "succeeded") {
      const { transactionId } = await moveMoney(
        client,
        PROVIDER_CLEARING_ACCOUNT_ID,
        current.accountId,
        current.amount,
        "funding"
      );
      updatedRow = await client.query(
        `UPDATE fundings
            SET status = 'succeeded', provider_ref = $2, transaction_id = $3, updated_at = now()
          WHERE id = $1 RETURNING ${COLUMNS}`,
        [current.id, outcome.providerRef, transactionId]
      );
    } else {
      updatedRow = await client.query(
        `UPDATE fundings
            SET status = 'failed', failure_code = $2, failure_reason = $3, updated_at = now()
          WHERE id = $1 RETURNING ${COLUMNS}`,
        [current.id, outcome.code, outcome.reason]
      );
    }
    const updated = toFunding(updatedRow.rows[0]);

    const account = await findAccount(client, updated.accountId);
    if (account?.merchantId) {
      await emitEvent(client, account.merchantId, `funding.${updated.status}`, { funding: updated });
    }
    return updated;
  });
}

export async function fundAccount(
  auth: AuthContext,
  input: { accountId: string; amount: number },
  idempotencyKey?: string
): Promise<{ funding: Funding; replayed: boolean }> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => i.message).join(", "));
  }
  const { accountId, amount } = parsed.data;

  const account = await getAccount(accountId); // 404 if it does not exist
  if (auth.role !== "admin" && account.merchantId !== auth.merchantId) {
    throw new NotFoundError("Account not found"); // 404 hides other merchants' accounts
  }
  if (account.type !== "user") throw new ValidationError("Only user accounts can be funded");

  const requestHash = createHash("sha256").update(JSON.stringify([accountId, amount])).digest("hex");

  // Step 1: save the intent. A repeated Idempotency-Key hits the unique index and inserts nothing.
  const inserted = await pool.query(
    `INSERT INTO fundings (account_id, requester_id, amount, status, idempotency_key, request_hash)
     VALUES ($1, $2, $3, 'pending', $4, $5)
     ON CONFLICT (requester_id, idempotency_key) DO NOTHING
     RETURNING ${COLUMNS}`,
    [accountId, auth.merchantId, amount, idempotencyKey ?? null, requestHash]
  );

  if (inserted.rowCount === 0) {
    const existing = await pool.query(
      `SELECT ${COLUMNS}, request_hash FROM fundings
        WHERE requester_id = $1 AND idempotency_key = $2`,
      [auth.merchantId, idempotencyKey]
    );
    if (existing.rows[0].request_hash !== requestHash) throw new IdempotencyKeyReusedError();
    return { funding: toFunding(existing.rows[0]), replayed: true };
  }

  // Step 2: ask the bank (no database transaction is open here)
  const funding = toFunding(inserted.rows[0]);
  const outcome = await callBank(funding);

  // Step 3: record what happened
  return { funding: await settle(funding, outcome), replayed: false };
}

export async function getFunding(auth: AuthContext, id: string): Promise<Funding> {
  const { rows } = await pool.query(
    `SELECT f.id, f.account_id, f.amount, f.status, f.failure_code, f.failure_reason,
            f.provider_ref, f.transaction_id, f.created_at,
            f.requester_id, a.merchant_id AS account_merchant_id
       FROM fundings f JOIN accounts a ON a.id = f.account_id
      WHERE f.id = $1`,
    [id]
  );
  const row = rows[0];
  if (
    !row ||
    (auth.role !== "admin" &&
      row.account_merchant_id !== auth.merchantId &&
      row.requester_id !== auth.merchantId)
  ) {
    throw new NotFoundError("Funding not found");
  }
  return toFunding(row);
}

// Fundings still waiting for an answer, oldest first. `minAgeSeconds` is the grace
// period: a request that is still in flight also looks pending, so we skip young rows.
export async function listPendingFundings(opts: {
  minAgeSeconds: number;
  limit: number;
  ids?: string[];
}): Promise<Funding[]> {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM fundings
      WHERE status = 'pending'
        AND created_at <= now() - make_interval(secs => $1::double precision)
        AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))
      ORDER BY created_at
      LIMIT $2`,
    [opts.minAgeSeconds, opts.limit, opts.ids ?? null]
  );
  return rows.map(toFunding);
}