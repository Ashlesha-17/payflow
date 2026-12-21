import { randomUUID } from "crypto";
import { pool } from "../src/db/pool";
import { as, makeKey } from "./helpers";

let admin: ReturnType<typeof as>;
let merchantA: ReturnType<typeof as>;
let merchantB: ReturnType<typeof as>;

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  merchantA = as((await makeKey("merchant")).apiKey);
  merchantB = as((await makeKey("merchant")).apiKey);
});

afterAll(async () => {
  await pool.end();
});

// A customer wallet and a shop wallet, both owned by merchant A
async function scenario(customerFunds: number) {
  const bank = (await admin.post("/accounts").send({ ownerRef: "bank", type: "system" })).body;
  const customer = (await merchantA.post("/accounts").send({ ownerRef: "customer" })).body;
  const shop = (await merchantA.post("/accounts").send({ ownerRef: "shop" })).body;
  if (customerFunds > 0) {
    const res = await admin
      .post(`/accounts/${customer.id}/topup`)
      .send({ bankAccountId: bank.id, amount: customerFunds });
    expect(res.status).toBe(201);
  }
  return { customer, shop } as { customer: { id: string }; shop: { id: string } };
}

const balance = async (id: string) =>
  (await admin.get(`/accounts/${id}`)).body.balance as number;

async function createPayment(customerId: string, shopId: string, amount: number) {
  const res = await merchantA
    .post("/payments")
    .send({ payerAccountId: customerId, merchantAccountId: shopId, amount });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string };
}

async function authorized(customerFunds: number, amount: number) {
  const { customer, shop } = await scenario(customerFunds);
  const payment = await createPayment(customer.id, shop.id, amount);
  expect((await merchantA.post(`/payments/${payment.id}/authorize`).send({})).status).toBe(200);
  return { customer, shop, payment };
}

async function captured(customerFunds: number, amount: number) {
  const ctx = await authorized(customerFunds, amount);
  expect((await merchantA.post(`/payments/${ctx.payment.id}/capture`).send({})).status).toBe(200);
  return ctx;
}

describe("payment lifecycle", () => {
  it("creates, authorizes and captures, moving money at each step", async () => {
    const { customer, shop } = await scenario(10000);
    const p = await createPayment(customer.id, shop.id, 3000);
    expect(p.status).toBe("created");

    const auth = await merchantA.post(`/payments/${p.id}/authorize`).send({});
    expect(auth.status).toBe(200);
    expect(auth.body.status).toBe("authorized");
    expect(await balance(customer.id)).toBe(7000); // held in escrow
    expect(await balance(shop.id)).toBe(0);

    const cap = await merchantA.post(`/payments/${p.id}/capture`).send({});
    expect(cap.body.status).toBe("captured");
    expect(await balance(customer.id)).toBe(7000);
    expect(await balance(shop.id)).toBe(3000);

    const got = await merchantA.get(`/payments/${p.id}`);
    expect(got.body.events.map((e: any) => e.toStatus)).toEqual([
      "created",
      "authorized",
      "captured",
    ]);
  });

  it("void releases the hold and blocks a later capture", async () => {
    const { customer, payment } = await authorized(10000, 4000);
    expect(await balance(customer.id)).toBe(6000);

    const voided = await merchantA.post(`/payments/${payment.id}/void`).send({});
    expect(voided.body.status).toBe("voided");
    expect(await balance(customer.id)).toBe(10000);

    const cap = await merchantA.post(`/payments/${payment.id}/capture`).send({});
    expect(cap.status).toBe(409);
    expect(cap.body.error.code).toBe("INVALID_STATE");
  });

  it("marks the payment failed when the customer cannot afford it", async () => {
    const { customer, shop } = await scenario(1000);
    const p = await createPayment(customer.id, shop.id, 5000);

    const res = await merchantA.post(`/payments/${p.id}/authorize`).send({});
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("INSUFFICIENT_FUNDS");

    expect((await merchantA.get(`/payments/${p.id}`)).body.status).toBe("failed");
    expect(await balance(customer.id)).toBe(1000);

    const again = await merchantA.post(`/payments/${p.id}/authorize`).send({});
    expect(again.status).toBe(409);
  });

  it("rejects illegal transitions with 409", async () => {
    const { customer, shop } = await scenario(10000);
    const p = await createPayment(customer.id, shop.id, 2000);

    expect((await merchantA.post(`/payments/${p.id}/capture`).send({})).status).toBe(409);

    expect((await merchantA.post(`/payments/${p.id}/authorize`).send({})).status).toBe(200);
    expect((await merchantA.post(`/payments/${p.id}/authorize`).send({})).status).toBe(409);
    expect((await merchantA.post(`/payments/${p.id}/refund`).send({ amount: 100 })).status).toBe(409);
  });

  it("supports partial refunds up to a full refund", async () => {
    const { customer, shop, payment } = await captured(10000, 3000);

    const r1 = await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 1000 });
    expect(r1.status).toBe(201);
    expect(r1.body.status).toBe("partially_refunded");
    expect(r1.body.refundedAmount).toBe(1000);
    expect(await balance(customer.id)).toBe(8000);
    expect(await balance(shop.id)).toBe(2000);

    const r2 = await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 2000 });
    expect(r2.body.status).toBe("refunded");
    expect(await balance(customer.id)).toBe(10000);
    expect(await balance(shop.id)).toBe(0);

    expect((await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 1 })).status).toBe(409);
  });

  it("rejects refunds that exceed the payment amount", async () => {
    const { customer, shop, payment } = await captured(10000, 3000);

    const tooBig = await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 4000 });
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.error.code).toBe("REFUND_EXCEEDS_PAYMENT");

    expect((await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 2000 })).status).toBe(201);
    const over = await merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 1500 });
    expect(over.status).toBe(422);

    expect(await balance(customer.id)).toBe(9000);
    expect(await balance(shop.id)).toBe(1000);
  });

  it("an idempotent refund retry refunds only once", async () => {
    const { customer, shop, payment } = await captured(10000, 3000);
    const key = randomUUID();

    const first = await merchantA.post(`/payments/${payment.id}/refund`).set("Idempotency-Key", key).send({ amount: 1000 });
    const second = await merchantA.post(`/payments/${payment.id}/refund`).set("Idempotency-Key", key).send({ amount: 1000 });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.refundId).toBe(first.body.refundId);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(await balance(customer.id)).toBe(8000); // 7000 + 1000, not 9000
    expect(await balance(shop.id)).toBe(2000);
  });

  it("rejects an idempotency key reused with a different refund amount", async () => {
    const { payment } = await captured(10000, 3000);
    const key = randomUUID();

    await merchantA.post(`/payments/${payment.id}/refund`).set("Idempotency-Key", key).send({ amount: 1000 });
    const res = await merchantA.post(`/payments/${payment.id}/refund`).set("Idempotency-Key", key).send({ amount: 500 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("captures only once when 10 captures arrive in parallel", async () => {
    const { shop, payment } = await authorized(10000, 5000);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => merchantA.post(`/payments/${payment.id}/capture`).send({}))
    );

    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(9);
    expect(await balance(shop.id)).toBe(5000); // paid once, not 10 times
  });

  it("refunds exactly the captured amount under 10 parallel refunds", async () => {
    const { customer, shop, payment } = await captured(10000, 5000);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        merchantA.post(`/payments/${payment.id}/refund`).send({ amount: 1000 })
      )
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(5);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(5);
    expect(await balance(customer.id)).toBe(10000);
    expect(await balance(shop.id)).toBe(0);

    const got = await merchantA.get(`/payments/${payment.id}`);
    expect(got.body.status).toBe("refunded");
    expect(got.body.refundedAmount).toBe(5000);
  });

  it("keeps payments private to their merchant", async () => {
    const { customer, shop } = await scenario(10000);
    const p = await createPayment(customer.id, shop.id, 1000);

    expect((await merchantB.get(`/payments/${p.id}`)).status).toBe(404);
    expect((await merchantB.post(`/payments/${p.id}/authorize`).send({})).status).toBe(404);
    expect((await admin.get(`/payments/${p.id}`)).status).toBe(200);

    const stolen = await merchantB
      .post("/payments")
      .send({ payerAccountId: customer.id, merchantAccountId: shop.id, amount: 500 });
    expect(stolen.status).toBe(404);
  });

  it("validates input", async () => {
    const { customer, shop } = await scenario(1000);
    const send = (body: object) => merchantA.post("/payments").send(body);

    expect((await send({ payerAccountId: customer.id, merchantAccountId: shop.id, amount: 0 })).status).toBe(400);
    expect((await send({ payerAccountId: customer.id, merchantAccountId: shop.id, amount: 10.5 })).status).toBe(400);
    expect((await send({ payerAccountId: customer.id, merchantAccountId: customer.id, amount: 100 })).status).toBe(400);
    expect((await send({ payerAccountId: randomUUID(), merchantAccountId: shop.id, amount: 100 })).status).toBe(404);
    expect((await merchantA.get("/payments/not-a-uuid")).status).toBe(400);
  });
});