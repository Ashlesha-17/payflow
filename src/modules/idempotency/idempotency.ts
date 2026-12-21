import type { PoolClient } from "pg";
import { IdempotencyKeyReusedError } from "../../errors";

interface IdempotencyOptions {
  scope: string;
  key?: string;
  requestHash: string;
}

// Must be called inside an open DB transaction (same client as the real work).
// First call with a key: runs `work` and stores its result.
// Repeat call with the same key and same request: returns the stored result, no work.
// Same key with a different request: throws IdempotencyKeyReusedError.
export async function runIdempotent<T>(
  client: PoolClient,
  opts: IdempotencyOptions,
  work: () => Promise<T>
): Promise<{ result: T; replayed: boolean }> {
  if (!opts.key) {
    return { result: await work(), replayed: false };
  }

  // If another transaction is inserting the same key right now, this statement
  // WAITS until that transaction commits or rolls back. That is what makes
  // concurrent duplicates safe.
  const inserted = await client.query(
    `INSERT INTO idempotency_keys (scope, key, request_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (scope, key) DO NOTHING
     RETURNING key`,
    [opts.scope, opts.key, opts.requestHash]
  );

  if (inserted.rowCount === 1) {
    const result = await work();
    await client.query(
      `UPDATE idempotency_keys SET response = $3::jsonb WHERE scope = $1 AND key = $2`,
      [opts.scope, opts.key, JSON.stringify(result)]
    );
    return { result, replayed: false };
  }

  const { rows } = await client.query(
    `SELECT request_hash, response FROM idempotency_keys WHERE scope = $1 AND key = $2`,
    [opts.scope, opts.key]
  );
  const existing = rows[0];

  if (existing.request_hash !== opts.requestHash) {
    throw new IdempotencyKeyReusedError();
  }
  return { result: existing.response as T, replayed: true };
}