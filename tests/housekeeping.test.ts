import { randomUUID } from "crypto";
import { pool } from "../src/db/pool";
import { runHousekeeping } from "../src/modules/reconciliation/housekeeping";
import { makeKey } from "./helpers";

let merchantId: string;

beforeAll(async () => {
  merchantId = (await makeKey("merchant")).merchantId;
});

afterAll(async () => {
  await pool.end();
});

const count = async (sql: string, params: unknown[]) =>
  Number((await pool.query(sql, params)).rows[0].count);

async function insertKey(scope: string, ageHours: number) {
  await pool.query(
    `INSERT INTO idempotency_keys (scope, key, request_hash, created_at)
     VALUES ($1, $2, 'x', now() - make_interval(hours => $3::int))`,
    [scope, randomUUID(), ageHours]
  );
}

async function insertEndpoint(): Promise<string> {
  const res = await pool.query(
    `INSERT INTO webhook_endpoints (merchant_id, url, secret)
     VALUES ($1, 'https://example.com/hook', 'whsec_test') RETURNING id`,
    [merchantId]
  );
  return res.rows[0].id;
}

async function insertEvent(ageDays: number, deliveryStatus?: string, endpointId?: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO webhook_events (id, merchant_id, type, payload, created_at)
     VALUES ($1, $2, 'test.event', '{}'::jsonb, now() - make_interval(days => $3::int))`,
    [id, merchantId, ageDays]
  );
  if (deliveryStatus) {
    await pool.query(
      `INSERT INTO webhook_deliveries (event_id, endpoint_id, status) VALUES ($1, $2, $3)`,
      [id, endpointId, deliveryStatus]
    );
  }
  return id;
}

const eventExists = async (id: string) =>
  (await count("SELECT count(*) FROM webhook_events WHERE id = $1", [id])) === 1;
const deliveriesOf = (id: string) =>
  count("SELECT count(*) FROM webhook_deliveries WHERE event_id = $1", [id]);

describe("housekeeping", () => {
  it("deletes idempotency keys older than the retention time and keeps recent ones", async () => {
    const scope = `hk-${randomUUID()}`;
    await insertKey(scope, 48);
    await insertKey(scope, 48);
    await insertKey(scope, 1);

    const result = await runHousekeeping({ idempotencyRetentionHours: 24 });

    expect(result.idempotencyKeysDeleted).toBeGreaterThanOrEqual(2);
    expect(await count("SELECT count(*) FROM idempotency_keys WHERE scope = $1", [scope])).toBe(1);
  });

  it("works through a large backlog in batches", async () => {
    const scope = `hk-${randomUUID()}`;
    for (let i = 0; i < 25; i++) await insertKey(scope, 72);

    const result = await runHousekeeping({ idempotencyRetentionHours: 24, batchSize: 10 });

    expect(result.idempotencyKeysDeleted).toBeGreaterThanOrEqual(25); // 3 batches: 10, 10, 5
    expect(await count("SELECT count(*) FROM idempotency_keys WHERE scope = $1", [scope])).toBe(0);
  });

  it("deletes old webhook events with their deliveries, but keeps anything still pending", async () => {
    const endpointId = await insertEndpoint();
    const delivered = await insertEvent(40, "delivered", endpointId);
    const dead = await insertEvent(40, "dead", endpointId);
    const pending = await insertEvent(40, "pending", endpointId);
    const recent = await insertEvent(1, "delivered", endpointId);
    const noDeliveries = await insertEvent(40);

    const result = await runHousekeeping({ webhookRetentionDays: 30 });

    expect(result.webhookEventsDeleted).toBeGreaterThanOrEqual(3);
    // finished and undeliverable events are gone, together with their deliveries
    expect(await eventExists(delivered)).toBe(false);
    expect(await deliveriesOf(delivered)).toBe(0);
    expect(await eventExists(dead)).toBe(false);
    expect(await eventExists(noDeliveries)).toBe(false);
    // a pending delivery still needs its event, and recent events are always kept
    expect(await eventExists(pending)).toBe(true);
    expect(await deliveriesOf(pending)).toBe(1);
    expect(await eventExists(recent)).toBe(true);

    // once the delivery finishes, the old event can go too
    await pool.query("UPDATE webhook_deliveries SET status = 'delivered' WHERE event_id = $1", [
      pending,
    ]);
    await runHousekeeping({ webhookRetentionDays: 30 });
    expect(await eventExists(pending)).toBe(false);
    expect(await eventExists(recent)).toBe(true);
  });
});