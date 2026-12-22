import { randomUUID } from "crypto";
import { pool } from "../src/db/pool";
import { fakeBank } from "../src/modules/provider/fakeBank";
import { bankBreaker } from "../src/modules/provider/providerClient";
import { reconcilePendingFundings } from "../src/modules/reconciliation/fundings.reconcile";
import { as, makeKey } from "./helpers";

type Api = ReturnType<typeof as>;

let admin: Api;
let merchantA: Api;
let merchantAId: string;

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  const a = await makeKey("merchant");
  merchantA = as(a.apiKey);
  merchantAId = a.merchantId;
});

beforeEach(() => {
  fakeBank.reset();
  bankBreaker.reset();
});

afterAll(async () => {
  await pool.end();
});

async function newWallet() {
  const res = await merchantA.post("/accounts").send({ ownerRef: "wallet" });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

const balanceOf = async (id: string) =>
  (await admin.get(`/accounts/${id}`)).body.balance as number;

// A funding where the bank answered too slowly. With declineRate 1 the bank declines it.
async function timedOutFunding(walletId: string, amount: number, declineRate = 0) {
  fakeBank.configure({ latencyMs: 800, declineRate }); // the test timeout is 300 ms
  const res = await merchantA.post("/fundings").send({ accountId: walletId, amount });
  expect(res.status).toBe(202);
  expect(res.body.status).toBe("pending");
  fakeBank.configure({ latencyMs: 20 }); // the bank is quick again for the reconciliation
  return res.body as { id: string };
}

const statusOf = async (fundingId: string) =>
  (await merchantA.get(`/fundings/${fundingId}`)).body;

describe("reconciling pending fundings", () => {
  it("credits the wallet when the bank confirms it took the money", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 7000);
    expect(await balanceOf(wallet.id)).toBe(0); // charged at the bank, not credited yet

    const report = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });
    expect(report).toMatchObject({ checked: 1, credited: 1, failed: 0, leftPending: 0 });

    const settled = await statusOf(funding.id);
    expect(settled.status).toBe("succeeded");
    expect(settled.providerRef).toBe((fakeBank.lookup(funding.id) as any).providerRef);
    expect(settled.transactionId).toBeDefined();
    expect(await balanceOf(wallet.id)).toBe(7000);

    // merchants hear about it through a webhook event
    const events = await pool.query(
      `SELECT type FROM webhook_events
        WHERE merchant_id = $1 AND payload->'data'->'funding'->>'id' = $2`,
      [merchantAId, funding.id]
    );
    expect(events.rows.map((r) => r.type)).toEqual(["funding.succeeded"]);
  });

  it("marks a funding failed when the bank has no record of it", async () => {
    const wallet = await newWallet();
    // simulates a crash after saving the intent but before the bank was ever called
    const { rows } = await pool.query(
      `INSERT INTO fundings (account_id, requester_id, amount, status, request_hash)
       VALUES ($1, $2, 4000, 'pending', 'test') RETURNING id`,
      [wallet.id, merchantAId]
    );
    const id = rows[0].id as string;

    const report = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [id] });
    expect(report).toMatchObject({ checked: 1, credited: 0, failed: 1 });

    expect(await statusOf(id)).toMatchObject({ status: "failed", failureCode: "NO_BANK_RECORD" });
    expect(await balanceOf(wallet.id)).toBe(0);
  });

  it("marks a funding failed when the bank had declined it", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 3000, 1); // declined, but we timed out

    const report = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });
    expect(report).toMatchObject({ checked: 1, failed: 1 });

    expect(await statusOf(funding.id)).toMatchObject({
      status: "failed",
      failureCode: "PROVIDER_DECLINED",
    });
    expect(await balanceOf(wallet.id)).toBe(0);
  });

  it("leaves a funding pending while the bank is unreachable, then settles it later", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 5000);

    fakeBank.configure({ down: true });
    const first = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });
    expect(first).toMatchObject({ checked: 1, leftPending: 1, credited: 0, failed: 0 });
    expect(first.items[0].reason).toMatch(/Could not reach the bank/);
    expect((await statusOf(funding.id)).status).toBe("pending");
    expect(await balanceOf(wallet.id)).toBe(0);

    fakeBank.configure({ down: false });
    const second = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });
    expect(second).toMatchObject({ checked: 1, credited: 1 });
    expect(await balanceOf(wallet.id)).toBe(5000);
  });

  it("skips fundings younger than the grace period", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 5000);

    const report = await reconcilePendingFundings({ minAgeSeconds: 3600, ids: [funding.id] });
    expect(report.checked).toBe(0);
    expect((await statusOf(funding.id)).status).toBe("pending");
  });

  it("credits only once, however many times it runs", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 6000);

    const first = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });
    const second = await reconcilePendingFundings({ minAgeSeconds: 0, ids: [funding.id] });

    expect(first.credited).toBe(1);
    expect(second.checked).toBe(0); // it is no longer pending
    expect(await balanceOf(wallet.id)).toBe(6000); // not 12000
  });

  it("is available to admins only, through the API", async () => {
    const wallet = await newWallet();
    const funding = await timedOutFunding(wallet.id, 2500);

    expect((await merchantA.post("/reconciliation/fundings").send({})).status).toBe(403);
    expect(
      (await admin.post("/reconciliation/fundings").send({ fundingIds: ["not-a-uuid"] })).status
    ).toBe(400);

    const res = await admin
      .post("/reconciliation/fundings")
      .send({ minAgeSeconds: 0, fundingIds: [funding.id] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checked: 1, credited: 1 });
    expect(res.body.items[0]).toMatchObject({ fundingId: funding.id, action: "credited" });
    expect(await balanceOf(wallet.id)).toBe(2500);
  });
});