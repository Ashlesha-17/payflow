import { randomUUID } from "crypto";
import request from "supertest";
import { app } from "../src/app";
import { pool } from "../src/db/pool";

afterAll(async () => {
  await pool.end();
});

async function newAccount(ownerRef: string, type: "user" | "system" = "user") {
  const res = await request(app).post("/accounts").send({ ownerRef, type });
  expect(res.status).toBe(201);
  return res.body as { id: string; balance: number };
}

async function fundedUser(paise: number) {
  const bank = await newAccount("bank", "system");
  const user = await newAccount("user");
  const res = await request(app)
    .post(`/accounts/${user.id}/topup`)
    .send({ bankAccountId: bank.id, amount: paise });
  expect(res.status).toBe(201);
  return user;
}

describe("PayFlow API", () => {
  it("GET /health returns ok", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("creates accounts, tops up and transfers", async () => {
    const a = await fundedUser(10000);
    const b = await newAccount("user-b");

    const t = await request(app)
      .post("/transfers")
      .send({ fromId: a.id, toId: b.id, amount: 2500 });
    expect(t.status).toBe(201);
    expect(t.body.transactionId).toBeDefined();

    const ra = await request(app).get(`/accounts/${a.id}`);
    const rb = await request(app).get(`/accounts/${b.id}`);
    expect(ra.body.balance).toBe(7500);
    expect(rb.body.balance).toBe(2500);
  });

  it("returns 422 on insufficient funds", async () => {
    const a = await fundedUser(1000);
    const b = await newAccount("user-b");
    const res = await request(app)
      .post("/transfers")
      .send({ fromId: a.id, toId: b.id, amount: 5000 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("INSUFFICIENT_FUNDS");
  });

  it("returns 400 for invalid amounts", async () => {
    const a = await fundedUser(1000);
    const b = await newAccount("user-b");
    for (const amount of [10.5, -100, 0]) {
      const res = await request(app)
        .post("/transfers")
        .send({ fromId: a.id, toId: b.id, amount });
      expect(res.status).toBe(400);
    }
  });

  it("returns 400 when transferring to the same account", async () => {
    const a = await fundedUser(1000);
    const res = await request(app)
      .post("/transfers")
      .send({ fromId: a.id, toId: a.id, amount: 100 });
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown account and 400 for a malformed id", async () => {
    const missing = await request(app).get(`/accounts/${randomUUID()}`);
    expect(missing.status).toBe(404);

    const bad = await request(app).get("/accounts/not-a-uuid");
    expect(bad.status).toBe(400);
  });

  it("returns 400 for malformed JSON", async () => {
    const res = await request(app)
      .post("/transfers")
      .set("Content-Type", "application/json")
      .send("{ bad json");
    expect(res.status).toBe(400);
  });

  it("handles 30 parallel HTTP transfers without overspending", async () => {
    const a = await fundedUser(3000);
    const b = await newAccount("user-b");

    const responses = await Promise.all(
      Array.from({ length: 30 }, () =>
        request(app).post("/transfers").send({ fromId: a.id, toId: b.id, amount: 200 })
      )
    );

    const ok = responses.filter((r) => r.status === 201).length;
    const rejected = responses.filter((r) => r.status === 422).length;
    expect(ok).toBe(15); // 3000 / 200
    expect(rejected).toBe(15);

    expect((await request(app).get(`/accounts/${a.id}`)).body.balance).toBe(0);
    expect((await request(app).get(`/accounts/${b.id}`)).body.balance).toBe(3000);
  });
});