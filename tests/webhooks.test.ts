import http from "http";
import type { AddressInfo } from "net";
import { pool } from "../src/db/pool";
import { MAX_ATTEMPTS, processDueDeliveries } from "../src/modules/webhooks/delivery";
import { verifySignature } from "../src/modules/webhooks/signature";
import { as, makeKey } from "./helpers";

type Api = ReturnType<typeof as>;

let admin: Api;
let server: http.Server;
let port: number;
let mode: "ok" | "fail" = "ok";
const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  process.env.ALLOW_LOCAL_WEBHOOKS = "true"; // the test receiver is on 127.0.0.1
  admin = as((await makeKey("admin")).apiKey);

  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = mode === "ok" ? 200 : 500;
      res.end("done");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.ALLOW_LOCAL_WEBHOOKS;
  await pool.end();
});

beforeEach(() => {
  received.length = 0;
  mode = "ok";
});

const hookUrl = () => `http://127.0.0.1:${port}/hook`;

async function merchantWithEndpoint() {
  const key = await makeKey("merchant");
  const api = as(key.apiKey);
  const res = await api.post("/webhooks/endpoints").send({ url: hookUrl() });
  expect(res.status).toBe(201);
  return { api, merchantId: key.merchantId, ep: res.body as { id: string; secret: string; url: string } };
}

// A customer wallet (funded) and a shop wallet, both owned by the merchant
async function newShop(api: Api) {
  const bank = (await admin.post("/accounts").send({ ownerRef: "bank", type: "system" })).body;
  const customer = (await api.post("/accounts").send({ ownerRef: "customer" })).body;
  const shop = (await api.post("/accounts").send({ ownerRef: "shop" })).body;
  const top = await admin
    .post(`/accounts/${customer.id}/topup`)
    .send({ bankAccountId: bank.id, amount: 10000 });
  expect(top.status).toBe(201);
  return { customer, shop } as { customer: { id: string }; shop: { id: string } };
}

async function newPayment(
  api: Api,
  customer: { id: string },
  shop: { id: string },
  amount = 1000
) {
  const res = await api
    .post("/payments")
    .send({ payerAccountId: customer.id, merchantAccountId: shop.id, amount });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

const makeDue = (endpointId: string) =>
  pool.query(
    "UPDATE webhook_deliveries SET next_attempt_at = now() WHERE endpoint_id = $1 AND status = 'pending'",
    [endpointId]
  );

describe("webhooks", () => {
  it("rejects unsafe endpoint URLs", async () => {
    const api = as((await makeKey("merchant")).apiKey);
    delete process.env.ALLOW_LOCAL_WEBHOOKS; // the production rules apply for this test
    try {
      for (const url of [
        "http://example.com/hook",
        "https://localhost/hook",
        "https://169.254.169.254/latest",
        "https://10.0.0.5/x",
        "not a url",
      ]) {
        expect((await api.post("/webhooks/endpoints").send({ url })).status).toBe(400);
      }
    } finally {
      process.env.ALLOW_LOCAL_WEBHOOKS = "true";
    }
  });

  it("returns the secret once and never in listings", async () => {
    const api = as((await makeKey("merchant")).apiKey);
    const created = await api.post("/webhooks/endpoints").send({ url: hookUrl() });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^whsec_/);

    const list = await api.get("/webhooks/endpoints");
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].url).toBe(hookUrl());
    expect(list.body.items[0].secret).toBeUndefined();
  });

  it("delivers a signed event for every payment status change", async () => {
    const { api, ep } = await merchantWithEndpoint();
    const { customer, shop } = await newShop(api);
    const p = await newPayment(api, customer, shop, 3000);
    expect((await api.post(`/payments/${p.id}/authorize`).send({})).status).toBe(200);
    expect((await api.post(`/payments/${p.id}/capture`).send({})).status).toBe(200);

    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(3);
    expect(received).toHaveLength(3);

    const types = received.map((r) => r.headers["payflow-event-type"]).sort();
    expect(types).toEqual(["payment.authorized", "payment.captured", "payment.created"]);

    for (const r of received) {
      expect(verifySignature(ep.secret, r.headers["payflow-signature"] as string, r.body)).toBe(true);
      const event = JSON.parse(r.body);
      expect(event.id).toBe(r.headers["payflow-event-id"]);
      expect(event.data.payment.id).toBe(p.id);
    }

    const delivered = await api.get("/webhooks/deliveries?status=delivered");
    expect(delivered.body.items).toHaveLength(3);
  });

  it("retries with backoff and delivers once the receiver recovers", async () => {
    const { api, ep } = await merchantWithEndpoint();
    const { customer, shop } = await newShop(api);
    mode = "fail";
    await newPayment(api, customer, shop);

    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(1);
    let d = (
      await pool.query(
        "SELECT status, attempts, last_status_code, next_attempt_at FROM webhook_deliveries WHERE endpoint_id = $1",
        [ep.id]
      )
    ).rows[0];
    expect(d.status).toBe("pending");
    expect(d.attempts).toBe(1);
    expect(d.last_status_code).toBe(500);
    expect(new Date(d.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

    // not due yet, so nothing is attempted
    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(0);

    mode = "ok";
    await makeDue(ep.id);
    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(1);
    d = (
      await pool.query("SELECT status, attempts FROM webhook_deliveries WHERE endpoint_id = $1", [ep.id])
    ).rows[0];
    expect(d.status).toBe("delivered");
    expect(d.attempts).toBe(2);

    // at-least-once: the retry carries the same event id so receivers can de-duplicate
    expect(received).toHaveLength(2);
    expect(received[0].headers["payflow-event-id"]).toBe(received[1].headers["payflow-event-id"]);
  });

  it("goes dead after the maximum attempts and can be retried manually", async () => {
    const { api, ep } = await merchantWithEndpoint();
    const { customer, shop } = await newShop(api);
    mode = "fail";
    await newPayment(api, customer, shop);

    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await makeDue(ep.id);
      expect(await processDueDeliveries({ endpointId: ep.id })).toBe(1);
    }

    const dead = await api.get("/webhooks/deliveries?status=dead");
    expect(dead.body.items).toHaveLength(1);
    expect(dead.body.items[0].attempts).toBe(MAX_ATTEMPTS);
    expect(dead.body.items[0].lastStatusCode).toBe(500);

    // dead deliveries are never picked up again on their own
    await makeDue(ep.id);
    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(0);

    mode = "ok";
    const retry = await api.post(`/webhooks/deliveries/${dead.body.items[0].id}/retry`).send({});
    expect(retry.status).toBe(200);
    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(1);
    expect((await api.get("/webhooks/deliveries?status=delivered")).body.items).toHaveLength(1);
  });

  it("writes an event only when the state change commits", async () => {
    const { api, merchantId } = await merchantWithEndpoint();
    const { customer, shop } = await newShop(api);
    const count = async () =>
      Number(
        (await pool.query("SELECT count(*) FROM webhook_events WHERE merchant_id = $1", [merchantId]))
          .rows[0].count
      );

    const p = await newPayment(api, customer, shop);
    expect(await count()).toBe(1); // payment.created

    // an illegal transition rolls back, so it emits nothing
    expect((await api.post(`/payments/${p.id}/capture`).send({})).status).toBe(409);
    expect(await count()).toBe(1);

    // a declined authorization commits the 'failed' state, so its event exists
    const big = await newPayment(api, customer, shop, 999999); // +1 created
    expect((await api.post(`/payments/${big.id}/authorize`).send({})).status).toBe(422);
    expect(await count()).toBe(3); // + payment.failed
  });

  it("keeps merchants isolated from each other's events and endpoints", async () => {
    const a = await merchantWithEndpoint();
    const b = await merchantWithEndpoint();
    const { customer, shop } = await newShop(a.api);
    await newPayment(a.api, customer, shop);

    expect(await processDueDeliveries({ endpointId: b.ep.id })).toBe(0);
    expect(received).toHaveLength(0);
    expect((await b.api.get("/webhooks/deliveries")).body.items).toHaveLength(0);
    expect((await a.api.get("/webhooks/deliveries")).body.items).toHaveLength(1);
    expect((await b.api.delete(`/webhooks/endpoints/${a.ep.id}`)).status).toBe(404);
  });

  it("stops delivering to a deactivated endpoint", async () => {
    const { api, ep } = await merchantWithEndpoint();
    const { customer, shop } = await newShop(api);
    await newPayment(api, customer, shop); // one pending delivery

    expect((await api.delete(`/webhooks/endpoints/${ep.id}`)).status).toBe(204);
    expect(await processDueDeliveries({ endpointId: ep.id })).toBe(1);
    expect(received).toHaveLength(0); // no HTTP request was made

    const dead = await api.get("/webhooks/deliveries?status=dead");
    expect(dead.body.items).toHaveLength(1);
    expect(dead.body.items[0].lastError).toMatch(/disabled/i);

    await newPayment(api, customer, shop); // new events no longer create deliveries
    expect((await api.get("/webhooks/deliveries")).body.items).toHaveLength(1);
  });
});