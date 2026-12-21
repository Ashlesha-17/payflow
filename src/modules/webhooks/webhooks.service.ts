import { randomBytes } from "crypto";
import { pool } from "../../db/pool";
import { NotFoundError } from "../../errors";
import { assertSafeWebhookUrl } from "./urlSafety";

// The secret is returned once, here. After that it is never shown again.
export async function createEndpoint(merchantId: string, rawUrl: string) {
  const url = assertSafeWebhookUrl(rawUrl).toString();
  const secret = `whsec_${randomBytes(24).toString("hex")}`;
  const { rows } = await pool.query(
    `INSERT INTO webhook_endpoints (merchant_id, url, secret)
     VALUES ($1, $2, $3) RETURNING id, url, created_at`,
    [merchantId, url, secret]
  );
  return {
    id: rows[0].id as string,
    url: rows[0].url as string,
    secret,
    createdAt: new Date(rows[0].created_at).toISOString(),
  };
}

export async function listEndpoints(merchantId: string) {
  const { rows } = await pool.query(
    `SELECT id, url, created_at FROM webhook_endpoints
      WHERE merchant_id = $1 AND active ORDER BY created_at`,
    [merchantId]
  );
  return {
    items: rows.map((r) => ({
      id: r.id as string,
      url: r.url as string,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function deactivateEndpoint(merchantId: string, id: string): Promise<void> {
  const res = await pool.query(
    `UPDATE webhook_endpoints SET active = false
      WHERE id = $1 AND merchant_id = $2 AND active RETURNING id`,
    [id, merchantId]
  );
  if (res.rowCount === 0) throw new NotFoundError("Endpoint not found");
}

export async function listDeliveries(
  merchantId: string,
  opts: { status?: "pending" | "delivered" | "dead"; limit: number }
) {
  const { rows } = await pool.query(
    `SELECT d.id, d.event_id, d.endpoint_id, d.status, d.attempts, d.last_status_code,
            d.last_error, d.next_attempt_at, d.delivered_at, d.created_at, e.type AS event_type
       FROM webhook_deliveries d
       JOIN webhook_events e ON e.id = d.event_id
       JOIN webhook_endpoints ep ON ep.id = d.endpoint_id
      WHERE ep.merchant_id = $1 AND ($2::text IS NULL OR d.status = $2)
      ORDER BY d.created_at DESC
      LIMIT $3`,
    [merchantId, opts.status ?? null, opts.limit]
  );
  return {
    items: rows.map((r) => ({
      id: r.id as string,
      eventId: r.event_id as string,
      eventType: r.event_type as string,
      endpointId: r.endpoint_id as string,
      status: r.status as string,
      attempts: r.attempts as number,
      lastStatusCode: r.last_status_code as number | null,
      lastError: r.last_error as string | null,
      nextAttemptAt: new Date(r.next_attempt_at).toISOString(),
      deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

// Puts a dead delivery back in the queue. Only the owning merchant can do this.
export async function retryDelivery(merchantId: string, id: string) {
  const res = await pool.query(
    `UPDATE webhook_deliveries
        SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
      WHERE id = $1 AND status = 'dead'
        AND endpoint_id IN (SELECT id FROM webhook_endpoints WHERE merchant_id = $2)
      RETURNING id`,
    [id, merchantId]
  );
  if (res.rowCount === 0) throw new NotFoundError("Delivery not found or not retryable");
  return { id, status: "pending" };
}