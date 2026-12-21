import { randomUUID } from "crypto";
import { pool } from "../src/db/pool";
import { as, makeKey } from "./helpers";

let api: ReturnType<typeof as>;

beforeAll(async () => {
  api = as((await makeKey("admin")).apiKey);
});

afterAll(async () => {
  await pool.end();
});

async function newAccount(ownerRef: string, type: "user" | "system" = "user") {
  const res = await api.post("/accounts").send({ ownerRef, type });
  return res.body as { id: string };
}

async function setup(paise: number) {
  const bank = await newAccount("bank", "system");
  const a = await newAccount("a");
  const b = await newAccount("b");
  await api.post(`/accounts/${a.id}/topup`).send({ bankAccountId: bank.id, amount: paise });
  return { bank, a, b };
}

const balanceOf = async (id: string) =>
  (await api.get(`/accounts/${id}`)).body.balance as number;

describe("idempotency", () => {
  it("replays the same response and moves money only once", async () => {
    const { a, b } = await setup(10000);
    const key = randomUUID();
    const body = { fromId: a.id, toId: b.id, amount: 3000 };

    const first = await api.post("/transfers").set("Idempotency-Key", key).send(body);
    const second = await api.post("/transfers").set("Idempotency-Key", key).send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.transactionId).toBe(first.body.transactionId);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(second.headers["idempotent-replayed"]).toBe("true");

    expect(await balanceOf(a.id)).toBe(7000);
    expect(await balanceOf(b.id)).toBe(3000);
  });

  it("rejects the same key with a different request body", async () => {
    const { a, b } = await setup(10000);
    const key = randomUUID();

    await api
      .post("/transfers")
      .set("Idempotency-Key", key)
      .send({ fromId: a.id, toId: b.id, amount: 1000 });

    const res = await api
      .post("/transfers")
      .set("Idempotency-Key", key)
      .send({ fromId: a.id, toId: b.id, amount: 2000 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await balanceOf(a.id)).toBe(9000);
  });

  it("treats different keys as different transfers", async () => {
    const { a, b } = await setup(10000);
    const body = { fromId: a.id, toId: b.id, amount: 1000 };

    await api.post("/transfers").set("Idempotency-Key", randomUUID()).send(body);
    await api.post("/transfers").set("Idempotency-Key", randomUUID()).send(body);

    expect(await balanceOf(a.id)).toBe(8000);
  });

  it("executes only once when the same key arrives in parallel", async () => {
    const { a, b } = await setup(10000);
    const key = randomUUID();
    const body = { fromId: a.id, toId: b.id, amount: 1500 };

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        api.post("/transfers").set("Idempotency-Key", key).send(body)
      )
    );

    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(new Set(responses.map((r) => r.body.transactionId)).size).toBe(1);
    expect(await balanceOf(a.id)).toBe(8500); // debited once, not 8 times
    expect(await balanceOf(b.id)).toBe(1500);
  });

  it("does not store failures, so the same key can succeed after top-up", async () => {
    const { bank, a, b } = await setup(1000);
    const key = randomUUID();
    const body = { fromId: a.id, toId: b.id, amount: 5000 };

    const failed = await api.post("/transfers").set("Idempotency-Key", key).send(body);
    expect(failed.status).toBe(422);
    expect(failed.body.error.code).toBe("INSUFFICIENT_FUNDS");

    await api.post(`/accounts/${a.id}/topup`).send({ bankAccountId: bank.id, amount: 10000 });

    const retry = await api.post("/transfers").set("Idempotency-Key", key).send(body);
    expect(retry.status).toBe(201);
    expect(await balanceOf(b.id)).toBe(5000);
  });

  it("works on top-ups too", async () => {
    const bank = await newAccount("bank", "system");
    const user = await newAccount("u");
    const key = randomUUID();
    const body = { bankAccountId: bank.id, amount: 4000 };

    await api.post(`/accounts/${user.id}/topup`).set("Idempotency-Key", key).send(body);
    await api.post(`/accounts/${user.id}/topup`).set("Idempotency-Key", key).send(body);

    expect(await balanceOf(user.id)).toBe(4000);
  });

  it("rejects an oversized Idempotency-Key with 400", async () => {
    const { a, b } = await setup(1000);
    const res = await api
      .post("/transfers")
      .set("Idempotency-Key", "x".repeat(300))
      .send({ fromId: a.id, toId: b.id, amount: 100 });
    expect(res.status).toBe(400);
  });
});