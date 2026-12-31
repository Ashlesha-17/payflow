import { pool } from "../../db/pool";

export interface HousekeepingOptions {
  idempotencyRetentionHours?: number;
  webhookRetentionDays?: number;
  batchSize?: number;
}

export interface HousekeepingResult {
  idempotencyKeysDeleted: number;
  webhookEventsDeleted: number;
}

const MAX_BATCHES = 50; // a safety limit per run; the next run continues where this one stopped

function positive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Deleting in small batches keeps each statement short, so it never blocks other work for long
async function deleteInBatches(sql: string, seconds: number, batchSize: number): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const res = await pool.query(sql, [seconds, batchSize]);
    const deleted = res.rowCount ?? 0;
    total += deleted;
    if (deleted < batchSize) break;
  }
  return total;
}

const DELETE_IDEMPOTENCY_KEYS = `
  DELETE FROM idempotency_keys
   WHERE (scope, key) IN (
     SELECT scope, key FROM idempotency_keys
      WHERE created_at < now() - make_interval(secs => $1::double precision)
      LIMIT $2)`;

// Deliveries go first, then their events. Events with a delivery still pending are kept.
const DELETE_WEBHOOK_EVENTS = `
  WITH doomed AS (
    SELECT e.id FROM webhook_events e
     WHERE e.created_at < now() - make_interval(secs => $1::double precision)
       AND NOT EXISTS (
         SELECT 1 FROM webhook_deliveries d WHERE d.event_id = e.id AND d.status = 'pending')
     ORDER BY e.created_at
     LIMIT $2
  ), gone AS (
    DELETE FROM webhook_deliveries WHERE event_id IN (SELECT id FROM doomed)
  )
  DELETE FROM webhook_events WHERE id IN (SELECT id FROM doomed)`;

export async function runHousekeeping(opts: HousekeepingOptions = {}): Promise<HousekeepingResult> {
  const hours = positive(
    opts.idempotencyRetentionHours ?? Number(process.env.IDEMPOTENCY_RETENTION_HOURS ?? 24),
    24
  );
  const days = positive(
    opts.webhookRetentionDays ?? Number(process.env.WEBHOOK_EVENT_RETENTION_DAYS ?? 30),
    30
  );
  const batchSize = positive(opts.batchSize ?? 1000, 1000);

  return {
    idempotencyKeysDeleted: await deleteInBatches(DELETE_IDEMPOTENCY_KEYS, hours * 3600, batchSize),
    webhookEventsDeleted: await deleteInBatches(DELETE_WEBHOOK_EVENTS, days * 86400, batchSize),
  };
}