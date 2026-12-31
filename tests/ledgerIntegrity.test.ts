import type { PoolClient } from "pg";
import { pool } from "../src/db/pool";
import { PROVIDER_CLEARING_ACCOUNT_ID } from "../src/modules/fundings/fundings.service";
import { ESCROW_ACCOUNT_ID } from "../src/modules/payments/payments.service";
import { fakeBank } from "../src/modules/provider/fakeBank";
import { bankBreaker } from "../src/modules/provider/providerClient";
import {
  IntegrityReport,
  runIntegrityChecks,
} from "../src/modules/reconciliation/ledger.integrity";
import { as, makeKey } from "./helpers";

type Api = ReturnType<typeof as>;

let admin: Api;
let merchantA: Api;
let merchantAId: string;
const seed = {} as { walletId: string; refundedPaymentId: string; fundingId: string };

beforeAll(async () => {
  fakeBank.reset();
  bankBreaker.reset();

  admin = as((await makeKey("admin")).apiKey);
  const a = await makeKey("merchant");
  merchantA = as(a.apiKey);
  merchantAId = a.merchantId;

  const bank = (await admin.post("/accounts").send({ ownerRef: "bank", type: "system" })).body;
  const wallet = (await merchantA.post("/accounts").send({ ownerRef: "wallet" })).body;
  const shop = (await merchantA.post("/accounts").send({ ownerRef: "shop" })).body;
  const topUp = await admin
    .post(`/accounts/${wallet.id}/topup`)
    .send({ bankAccountId: bank.id, amount: 50000 });
  expect(topUp.status).toBe(201);

  // a captured payment with a partial refund
  const paid = (
    await merchantA
      .post("/payments")
      .send({ payerAccountId: wallet.id, merchantAccountId: shop.id, amount: 4000 })
  ).body;
  expect((await merchantA.post(`/payments/${paid.id}/authorize`).send({})).status).toBe(200);
  expect((await merchantA.post(`/payments/${paid.id}/capture`).send({})).status).toBe(200);
  expect(
    (await merchantA.post(`/payments/${paid.id}/refund`).send({ amount: 1000 })).status
  ).toBe(201);

  // a second payment that is still holding money in escrow
  const held = (
    await merchantA
      .post("/payments")
      .send({ payerAccountId: wallet.id, merchantAccountId: shop.id, amount: 2500 })
  ).body;
  expect((await merchantA.post(`/payments/${held.id}/authorize`).send({})).status).toBe(200);

  // a succeeded funding through the bank
  const funding = await merchantA.post("/fundings").send({ accountId: wallet.id, amount: 5000 });
  expect(funding.status).toBe(201);

  seed.walletId = wallet.id;
  seed.refundedPaymentId = paid.id;
  seed.fundingId = funding.body.id;
});

afterAll(async () => {
  await pool.end();
});

// Breaks something inside a transaction, runs the checks on it, then ALWAYS rolls back.
// The damage is never saved, so nothing else can ever see it.
async function withDamage(
  damage: (client: PoolClient) => Promise<void>
): Promise<IntegrityReport> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await damage(client);
    return await runIntegrityChecks(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

function check(report: IntegrityReport, name: string) {
  const found = report.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no check named ${name}`);
  return found;
}

describe("ledger integrity checks", () => {
  it("passes on healthy data: every rule holds, and only warnings are allowed", async () => {
    const report = await runIntegrityChecks();

    expect(report.checks).toHaveLength(9);
    // if this fails, Jest prints the failing checks with example rows
    expect(report.checks.filter((c) => c.status === "failed")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.summary.passed + report.summary.warnings).toBe(9);
  });

  it("detects a wallet balance that does not match its ledger entries", async () => {
    const report = await withDamage(async (c) => {
      await c.query("UPDATE accounts SET balance = balance + 1 WHERE id = $1", [seed.walletId]);
    });

    const balances = check(report, "balances_match_ledger");
    expect(balances.status).toBe("failed");
    expect(balances.samples.map((s) => s.account_id)).toContain(seed.walletId);
    expect(check(report, "system_sums_to_zero").status).toBe("failed");
    expect(report.ok).toBe(false);
  });

  it("detects a one-sided ledger entry, even when the balance has been adjusted to hide it", async () => {
    let transactionId = "";
    const report = await withDamage(async (c) => {
      const created = await c.query(
        "INSERT INTO ledger_transactions (type) VALUES ('tampered') RETURNING id"
      );
      transactionId = created.rows[0].id;
      await c.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
         VALUES ($1, $2, 'CREDIT', 100)`,
        [transactionId, seed.walletId]
      );
      // adjust the stored balance too, so the first check cannot notice
      await c.query("UPDATE accounts SET balance = balance + 100 WHERE id = $1", [seed.walletId]);
    });

    expect(check(report, "balances_match_ledger").status).toBe("ok");

    const unbalanced = check(report, "transactions_balance");
    expect(unbalanced.status).toBe("failed");
    expect(unbalanced.samples.map((s) => s.transaction_id)).toContain(transactionId);

    expect(check(report, "system_sums_to_zero").status).toBe("failed");
  });

  it("detects an escrow balance that differs from the authorized payments", async () => {
    const report = await withDamage(async (c) => {
      await c.query("UPDATE accounts SET balance = balance + 7 WHERE id = $1", [ESCROW_ACCOUNT_ID]);
    });

    const escrow = check(report, "escrow_matches_authorized_payments");
    expect(escrow.status).toBe("failed");
    const sample = escrow.samples[0];
    expect(Number(sample.escrow_balance) - Number(sample.authorized_payments_total)).toBe(7);
  });

  it("detects refunded amounts that do not match the refunds", async () => {
    const report = await withDamage(async (c) => {
      await c.query("UPDATE payments SET refunded_amount = refunded_amount + 1 WHERE id = $1", [
        seed.refundedPaymentId,
      ]);
    });

    const refunds = check(report, "refund_totals_match");
    expect(refunds.status).toBe("failed");
    expect(refunds.samples.map((s) => s.payment_id)).toContain(seed.refundedPaymentId);
  });

  it("detects a funding that does not match the ledger or the clearing account", async () => {
    const report = await withDamage(async (c) => {
      await c.query("UPDATE fundings SET amount = amount + 1 WHERE id = $1", [seed.fundingId]);
    });

    expect(check(report, "fundings_match_clearing_account").status).toBe("failed");
    const missing = check(report, "succeeded_fundings_have_ledger_entry");
    expect(missing.status).toBe("failed");
    expect(missing.samples.map((s) => s.funding_id)).toContain(seed.fundingId);
    // the clearing account itself was not touched
    expect(PROVIDER_CLEARING_ACCOUNT_ID).toBeDefined();
  });

  it("reports a stale pending funding as a warning, which does not fail the report", async () => {
    const before = check(await runIntegrityChecks(), "stale_pending_fundings").problems;

    const report = await withDamage(async (c) => {
      await c.query(
        `INSERT INTO fundings (account_id, requester_id, amount, status, request_hash, created_at)
         VALUES ($1, $2, 1000, 'pending', 'test', now() - interval '2 hours')`,
        [seed.walletId, merchantAId]
      );
    });

    const stale = check(report, "stale_pending_fundings");
    expect(stale.status).toBe("warning");
    expect(stale.problems).toBe(before + 1);
    expect(report.ok).toBe(true); // a warning never makes the report fail
  });
});