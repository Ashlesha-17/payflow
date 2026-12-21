import { randomUUID } from "crypto";
import request from "supertest";
import { app } from "../src/app";
import { pool } from "../src/db/pool";
import { as, makeKey } from "./helpers";

let admin: ReturnType<typeof as>;
let merchantA: ReturnType<typeof as> & { merchantId: string; apiKey: string };
let merchantB: ReturnType<typeof as> & { merchantId: string; apiKey: string };
let bankId: string;

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  const a = await makeKey("merchant");
  const b = await makeKey("merchant");
  merchantA = { ...as(a.apiKey), ...a };
  merchantB = { ...as(b.apiKey), ...b };
  bankId = (await admin.post("/accounts").send({ ownerRef: "bank", type: "system" })).body.id;
});

afterAll(async () => {
  await pool.end();
});

async function fundedAccount(owner: { post: ReturnType<typeof as>["post"] }, paise: number) {
  const acc = (await owner.post("/accounts").send({ ownerRef: "wallet" })).body;
  await admin.post(`/accounts/${acc.id}/topup`).send({ bankAccountId: bankId, amount: paise });
  return acc as { id: string; merchantId: string };
}

describe("authentication", () => {
  it("rejects missing, malformed and unknown API keys with 401", async () => {
    expect((await request(app).get(`/accounts/${randomUUID()}`)).status).toBe(401);
    expect(
      (await request(app).get(`/accounts/${randomUUID()}`).set("Authorization", "pf_live_abc")).status
    ).toBe(401);
    expect(
      (await request(app).get(`/accounts/${randomUUID()}`).set("Authorization", "Bearer nope")).status
    ).toBe(401);
  });

  it("rejects a revoked key", async () => {
    const k = await makeKey("merchant");
    const api = as(k.apiKey);
    expect((await api.post("/accounts").send({ ownerRef: "x" })).status).toBe(201);

    await pool.query("UPDATE api_keys SET revoked_at = now() WHERE merchant_id = $1", [k.merchantId]);

    const res = await api.post("/accounts").send({ ownerRef: "x" });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
  });
});

describe("authorization", () => {
  it("merchants cannot create system accounts", async () => {
    const res = await merchantA.post("/accounts").send({ ownerRef: "bank", type: "system" });
    expect(res.status).toBe(403);
  });

  it("accounts created by a merchant belong to that merchant", async () => {
    const res = await merchantA.post("/accounts").send({ ownerRef: "w", merchantId: randomUUID() });
    expect(res.status).toBe(201);
    expect(res.body.merchantId).toBe(merchantA.merchantId);
  });

  it("merchants cannot top up", async () => {
    const acc = (await merchantA.post("/accounts").send({ ownerRef: "w" })).body;
    const res = await merchantA
      .post(`/accounts/${acc.id}/topup`)
      .send({ bankAccountId: bankId, amount: 1000 });
    expect(res.status).toBe(403);
  });

  it("a merchant cannot read another merchant's account, but an admin can", async () => {
    const acc = (await merchantA.post("/accounts").send({ ownerRef: "w" })).body;

    expect((await merchantA.get(`/accounts/${acc.id}`)).status).toBe(200);
    expect((await merchantB.get(`/accounts/${acc.id}`)).status).toBe(404);
    expect((await admin.get(`/accounts/${acc.id}`)).status).toBe(200);
  });

  it("merchants can transfer between their own accounts", async () => {
    const from = await fundedAccount(merchantA, 5000);
    const to = (await merchantA.post("/accounts").send({ ownerRef: "w2" })).body;

    const res = await merchantA.post("/transfers").send({ fromId: from.id, toId: to.id, amount: 2000 });
    expect(res.status).toBe(201);
    expect((await merchantA.get(`/accounts/${to.id}`)).body.balance).toBe(2000);
  });

  it("merchants cannot move money from or to another merchant's account", async () => {
    const mine = await fundedAccount(merchantA, 5000);
    const theirs = await fundedAccount(merchantB, 5000);

    const steal = await merchantA.post("/transfers").send({ fromId: theirs.id, toId: mine.id, amount: 1000 });
    const push = await merchantA.post("/transfers").send({ fromId: mine.id, toId: theirs.id, amount: 1000 });
    expect(steal.status).toBe(404);
    expect(push.status).toBe(404);

    expect((await admin.get(`/accounts/${mine.id}`)).body.balance).toBe(5000);
    expect((await admin.get(`/accounts/${theirs.id}`)).body.balance).toBe(5000);
  });

  it("only admins can create merchants, and the new key works", async () => {
    expect((await merchantA.post("/merchants").send({ name: "Nope" })).status).toBe(403);

    const created = await admin.post("/merchants").send({ name: "New Shop" });
    expect(created.status).toBe(201);
    expect(created.body.apiKey).toMatch(/^pf_live_/);

    const res = await as(created.body.apiKey).post("/accounts").send({ ownerRef: "w" });
    expect(res.status).toBe(201);
    expect(res.body.merchantId).toBe(created.body.merchantId);
  });

  it("the same Idempotency-Key from two merchants does not collide", async () => {
    const a1 = await fundedAccount(merchantA, 5000);
    const a2 = (await merchantA.post("/accounts").send({ ownerRef: "a2" })).body;
    const b1 = await fundedAccount(merchantB, 5000);
    const b2 = (await merchantB.post("/accounts").send({ ownerRef: "b2" })).body;
    const key = "shared-key-123";

    const ra = await merchantA.post("/transfers").set("Idempotency-Key", key).send({ fromId: a1.id, toId: a2.id, amount: 700 });
    const rb = await merchantB.post("/transfers").set("Idempotency-Key", key).send({ fromId: b1.id, toId: b2.id, amount: 700 });

    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    expect(ra.body.transactionId).not.toBe(rb.body.transactionId);
    expect((await merchantA.get(`/accounts/${a2.id}`)).body.balance).toBe(700);
    expect((await merchantB.get(`/accounts/${b2.id}`)).body.balance).toBe(700);
  });
});