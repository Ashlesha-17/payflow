import { randomUUID } from "crypto";
import { pool } from "../src/db/pool";
import { PROVIDER_CLEARING_ACCOUNT_ID } from "../src/modules/fundings/fundings.service";
import { fakeBank } from "../src/modules/provider/fakeBank";
import { bankBreaker } from "../src/modules/provider/providerClient";
import { as, makeKey } from "./helpers";

type Api = ReturnType<typeof as>;

let admin: Api;
let merchantA: Api;
let merchantAId: string;
let merchantB: Api;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  const a = await makeKey("merchant");
  merchantA = as(a.apiKey);
  merchantAId = a.merchantId;
  merchantB = as((await makeKey("merchant")).apiKey);
});

// every test starts with a healthy bank and a closed breaker
beforeEach(() => {
  fakeBank.reset();
  bankBreaker.reset();
});

afterAll(async () => {
  await pool.end();
});

async function newWallet(api: Api = merchantA) {
  const res = await api.post("/accounts").send({ ownerRef: "wallet" });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

const balanceOf = async (id: string) =>
  (await admin.get(`/accounts/${id}`)).body.balance as number;

function fund(api: Api, accountId: string, amount: number, idempotencyKey?: string) {
  const req = api.post("/fundings");
  if (idempotencyKey) req.set("Idempotency-Key", idempotencyKey);
  return req.send({ accountId, amount });
}

describe("wallet funding: outcomes", () => {
  it("funds a wallet through the bank and mirrors it in the ledger", async () => {
    const wallet = await newWallet();

    const res = await fund(merchantA, wallet.id, 5000);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "succeeded", amount: 5000, accountId: wallet.id });
    expect(res.body.providerRef).toMatch(/^bank_/);
    expect(res.body.transactionId).toBeDefined();

    expect(await balanceOf(wallet.id)).toBe(5000);

    // double entry: the bank's clearing account is debited, the wallet is credited
    const entries = await pool.query(
      `SELECT account_id, direction, amount FROM ledger_entries
        WHERE transaction_id = $1 ORDER BY direction`,
      [res.body.transactionId]
    );
    expect(entries.rows).toEqual([
      { account_id: wallet.id, direction: "CREDIT", amount: "5000" },
      { account_id: PROVIDER_CLEARING_ACCOUNT_ID, direction: "DEBIT", amount: "5000" },
    ]);

    const fetched = await merchantA.get(`/fundings/${res.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe("succeeded");
    expect(fakeBank.lookup(res.body.id)).toMatchObject({ status: "succeeded", amount: 5000 });
  });

  it("records a decline as failed and leaves the wallet untouched", async () => {
    const wallet = await newWallet();
    fakeBank.configure({ declineRate: 1 });

    const res = await fund(merchantA, wallet.id, 5000);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("PROVIDER_DECLINED");
    expect(res.body.funding).toMatchObject({ status: "failed", failureCode: "PROVIDER_DECLINED" });

    expect(await balanceOf(wallet.id)).toBe(0);
    expect((await merchantA.get(`/fundings/${res.body.funding.id}`)).body.status).toBe("failed");
  });

  it("records a bank error as failed: the bank processed nothing", async () => {
    const wallet = await newWallet();
    fakeBank.configure({ errorRate: 1 });

    const res = await fund(merchantA, wallet.id, 5000);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(res.body.funding.status).toBe("failed");

    expect(await balanceOf(wallet.id)).toBe(0);
    expect(fakeBank.processedCount).toBe(0);
  });

  it("leaves the funding pending on a timeout, even though the bank took the money", async () => {
    const wallet = await newWallet();
    fakeBank.configure({ latencyMs: 800 }); // the test timeout is 300 ms

    const res = await fund(merchantA, wallet.id, 5000);
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("pending");

    // the customer was charged at the bank, but the wallet was not credited
    expect(fakeBank.lookup(res.body.id)).toMatchObject({ status: "succeeded", amount: 5000 });
    expect(await balanceOf(wallet.id)).toBe(0);
    expect((await merchantA.get(`/fundings/${res.body.id}`)).body.status).toBe("pending");
  });
});

describe("wallet funding: idempotency", () => {
  it("returns the same funding for a repeated key and charges the bank once", async () => {
    const wallet = await newWallet();
    const key = randomUUID();

    const first = await fund(merchantA, wallet.id, 5000, key);
    const second = await fund(merchantA, wallet.id, 5000, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(second.headers["idempotent-replayed"]).toBe("true");

    expect(fakeBank.callCount).toBe(1);
    expect(await balanceOf(wallet.id)).toBe(5000);
  });

  it("rejects the same key with a different amount", async () => {
    const wallet = await newWallet();
    const key = randomUUID();

    expect((await fund(merchantA, wallet.id, 3000, key)).status).toBe(201);
    const res = await fund(merchantA, wallet.id, 4000, key);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await balanceOf(wallet.id)).toBe(3000);
  });

  it("charges the bank once when 5 identical requests arrive at the same time", async () => {
    const wallet = await newWallet();
    const key = randomUUID();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => fund(merchantA, wallet.id, 5000, key))
    );

    // the request that got there first finishes the job; the others may see it still pending
    for (const r of responses) expect([201, 202]).toContain(r.status);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(fakeBank.callCount).toBe(1);
    expect(fakeBank.processedCount).toBe(1);
    expect(await balanceOf(wallet.id)).toBe(5000);

    const final = await merchantA.get(`/fundings/${responses[0].body.id}`);
    expect(final.body.status).toBe("succeeded");
  });

  it("keeps idempotency keys separate per caller", async () => {
    const walletA = await newWallet(merchantA);
    const walletB = await newWallet(merchantB);
    const key = "shared-key-123";

    const a = await fund(merchantA, walletA.id, 1000, key);
    const b = await fund(admin, walletB.id, 1000, key); // a different caller, the same key

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
    expect(b.headers["idempotent-replayed"]).toBeUndefined();
    expect(await balanceOf(walletB.id)).toBe(1000);
  });
});

describe("wallet funding: circuit breaker", () => {
  it("opens after repeated bank errors, fails fast without calling the bank, then recovers", async () => {
    const wallet = await newWallet();
    fakeBank.configure({ errorRate: 1 });

    for (let i = 0; i < 5; i++) {
      const res = await fund(merchantA, wallet.id, 1000);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("PROVIDER_UNAVAILABLE");
    }
    expect((await admin.get("/provider")).body.breaker.state).toBe("OPEN");

    // now the breaker blocks calls before they reach the bank
    const callsBefore = fakeBank.callCount;
    const blocked = await fund(merchantA, wallet.id, 1000);
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe("CIRCUIT_OPEN");
    expect(blocked.body.funding.status).toBe("failed");
    expect(fakeBank.callCount).toBe(callsBefore);

    // the bank recovers; after the cool-down two successful trial calls close the breaker
    fakeBank.configure({ errorRate: 0 });
    await sleep(350); // the test cool-down is 300 ms
    expect((await fund(merchantA, wallet.id, 1000)).status).toBe(201);
    expect((await fund(merchantA, wallet.id, 1000)).status).toBe(201);
    expect((await admin.get("/provider")).body.breaker.state).toBe("CLOSED");
    expect(await balanceOf(wallet.id)).toBe(2000);
  });

  it("does not open the breaker for declines, because the bank is answering normally", async () => {
    const wallet = await newWallet();
    fakeBank.configure({ declineRate: 1 });

    for (let i = 0; i < 8; i++) {
      const res = await fund(merchantA, wallet.id, 1000);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("PROVIDER_DECLINED");
    }

    const { breaker } = (await admin.get("/provider")).body;
    expect(breaker.state).toBe("CLOSED");
    expect(breaker.failureRate).toBe(0);
  });
});

describe("wallet funding: rules and events", () => {
  it("enforces who can fund what", async () => {
    const walletA = await newWallet(merchantA);

    // another merchant cannot fund, or even see, this wallet
    expect((await fund(merchantB, walletA.id, 1000)).status).toBe(404);
    const funded = await fund(merchantA, walletA.id, 1000);
    expect((await merchantB.get(`/fundings/${funded.body.id}`)).status).toBe(404);

    // unknown accounts and system accounts
    expect((await fund(merchantA, randomUUID(), 1000)).status).toBe(404);
    const system = (await admin.post("/accounts").send({ ownerRef: "sys", type: "system" })).body;
    expect((await fund(admin, system.id, 1000)).status).toBe(400);
  });

  it("keeps the bank controls admin-only", async () => {
    expect((await merchantA.get("/provider")).status).toBe(403);
    expect((await merchantA.post("/provider/chaos").send({ errorRate: 0.5 })).status).toBe(403);
    expect((await merchantA.post("/provider/reset").send({})).status).toBe(403);

    const set = await admin.post("/provider/chaos").send({ errorRate: 0.5, latencyMs: 10 });
    expect(set.status).toBe(200);
    expect(set.body.chaos).toMatchObject({ errorRate: 0.5, latencyMs: 10 });
    expect((await admin.post("/provider/chaos").send({ declineRate: 2 })).status).toBe(400);

    const reset = await admin.post("/provider/reset").send({});
    expect(reset.body.chaos.errorRate).toBe(0);
    expect(reset.body.breaker.state).toBe("CLOSED");
  });

  it("validates the request body", async () => {
    const wallet = await newWallet();
    for (const amount of [0, 10.5, -5, "100"]) {
      const res = await merchantA.post("/fundings").send({ accountId: wallet.id, amount });
      expect(res.status).toBe(400);
    }
    expect((await merchantA.post("/fundings").send({ amount: 100 })).status).toBe(400);
    expect((await merchantA.post("/fundings").send({ accountId: "nope", amount: 100 })).status).toBe(400);
    expect((await merchantA.get("/fundings/not-a-uuid")).status).toBe(400);
  });

  it("queues a webhook event for each funding result", async () => {
    const wallet = await newWallet();

    await fund(merchantA, wallet.id, 1000); // succeeds
    fakeBank.configure({ declineRate: 1 });
    await fund(merchantA, wallet.id, 1000); // declined

    const { rows } = await pool.query(
      `SELECT type FROM webhook_events
        WHERE merchant_id = $1 AND payload->'data'->'funding'->>'accountId' = $2
        ORDER BY created_at`,
      [merchantAId, wallet.id]
    );
    expect(rows.map((r) => r.type)).toEqual(["funding.succeeded", "funding.failed"]);
  });
});