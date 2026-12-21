import { pool } from "../../db/pool";
import { signPayload } from "./signature";
import { assertSafeWebhookUrl } from "./urlSafety";

export const MAX_ATTEMPTS = 6;
const LEASE_SECONDS = 60; // a claimed delivery is hidden this long; a crashed worker's jobs come back
const REQUEST_TIMEOUT_MS = 5000;
const BASE_DELAY_MS = 5000;

// 5s, 10s, 20s, 40s, 80s ... capped at one hour
export function computeBackoffMs(attempt: number, baseMs = BASE_DELAY_MS): number {
  return Math.min(baseMs * 2 ** (attempt - 1), 60 * 60 * 1000);
}

interface Job {
  id: string;
  event_id: string;
  endpoint_id: string;
  attempts: number;
}

interface SendResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

// Several workers can run at once: SKIP LOCKED makes each pick different rows.
const CLAIM_SQL = `
  WITH due AS (
    SELECT id FROM webhook_deliveries
     WHERE status = 'pending'
       AND next_attempt_at <= now()
       AND ($2::uuid IS NULL OR endpoint_id = $2::uuid)
     ORDER BY next_attempt_at
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )
  UPDATE webhook_deliveries d
     SET next_attempt_at = now() + make_interval(secs => $3::double precision)
    FROM due
   WHERE d.id = due.id
  RETURNING d.id, d.event_id, d.endpoint_id, d.attempts`;

async function send(
  url: string,
  secret: string,
  eventId: string,
  eventType: string,
  body: string
): Promise<SendResult> {
  try {
    assertSafeWebhookUrl(url); // re-checked at send time, not only when the endpoint was created
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual", // never follow redirects (they could point at internal hosts)
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": "PayFlow-Webhooks/1.0",
        "payflow-signature": signPayload(secret, timestamp, body),
        "payflow-event-id": eventId,
        "payflow-event-type": eventType,
      },
      body,
    });
    await res.body?.cancel(); // we do not read the response
    const ok = res.status >= 200 && res.status < 300;
    return { ok, statusCode: res.status, error: ok ? null : `HTTP ${res.status}` };
  } catch (err: any) {
    return { ok: false, statusCode: null, error: String(err?.message ?? err).slice(0, 300) };
  }
}

async function markDelivered(job: Job, statusCode: number) {
  await pool.query(
    `UPDATE webhook_deliveries
        SET status = 'delivered', attempts = $2, last_status_code = $3,
            last_error = NULL, delivered_at = now()
      WHERE id = $1`,
    [job.id, job.attempts + 1, statusCode]
  );
}

async function markFailed(job: Job, result: SendResult) {
  const attempts = job.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await pool.query(
      `UPDATE webhook_deliveries
          SET status = 'dead', attempts = $2, last_status_code = $3, last_error = $4
        WHERE id = $1`,
      [job.id, attempts, result.statusCode, result.error]
    );
    return;
  }
  const delayMs = Math.round(computeBackoffMs(attempts) * (1 + Math.random() * 0.1)); // small jitter
  await pool.query(
    `UPDATE webhook_deliveries
        SET attempts = $2, last_status_code = $3, last_error = $4,
            next_attempt_at = now() + make_interval(secs => $5::double precision)
      WHERE id = $1`,
    [job.id, attempts, result.statusCode, result.error, delayMs / 1000]
  );
}

async function markDead(job: Job, error: string) {
  await pool.query(
    `UPDATE webhook_deliveries SET status = 'dead', last_error = $2 WHERE id = $1`,
    [job.id, error]
  );
}

async function deliverOne(job: Job): Promise<void> {
  const { rows } = await pool.query(
    `SELECT e.type, e.payload, ep.url, ep.secret, ep.active
       FROM webhook_events e, webhook_endpoints ep
      WHERE e.id = $1 AND ep.id = $2`,
    [job.event_id, job.endpoint_id]
  );
  const info = rows[0];
  if (!info) return markDead(job, "Event or endpoint missing");
  if (!info.active) return markDead(job, "Endpoint disabled");

  const body = JSON.stringify(info.payload);
  const result = await send(info.url, info.secret, job.event_id, info.type, body);
  if (result.ok) await markDelivered(job, result.statusCode!);
  else await markFailed(job, result);
}

// Claims due deliveries and sends them. Returns how many were attempted.
// `endpointId` narrows the work to one endpoint (used by tests).
export async function processDueDeliveries(
  opts: { batchSize?: number; endpointId?: string } = {}
): Promise<number> {
  const { rows } = await pool.query<Job>(CLAIM_SQL, [
    opts.batchSize ?? 20,
    opts.endpointId ?? null,
    LEASE_SECONDS,
  ]);

  await Promise.all(
    rows.map((job) =>
      deliverOne(job).catch((err) => console.error("webhook delivery crashed:", err))
    )
  );
  return rows.length;
}