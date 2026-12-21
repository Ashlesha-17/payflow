import { randomUUID } from "crypto";
import type { PoolClient } from "pg";

// Call this inside the SAME transaction as the state change it describes.
// It writes the event and one pending delivery per active endpoint of the merchant.
export async function emitEvent(
  client: PoolClient,
  merchantId: string,
  type: string,
  data: Record<string, unknown>
): Promise<void> {
  const eventId = randomUUID();
  const payload = { id: eventId, type, createdAt: new Date().toISOString(), data };

  await client.query(
    `INSERT INTO webhook_events (id, merchant_id, type, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [eventId, merchantId, type, JSON.stringify(payload)]
  );
  await client.query(
    `INSERT INTO webhook_deliveries (event_id, endpoint_id)
     SELECT $1, id FROM webhook_endpoints WHERE merchant_id = $2 AND active`,
    [eventId, merchantId]
  );
}