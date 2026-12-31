import { pool } from "../src/db/pool";
import { fakeBank } from "../src/modules/provider/fakeBank";
import { bankBreaker } from "../src/modules/provider/providerClient";
import * as fundingsReconcile from "../src/modules/reconciliation/fundings.reconcile";
import * as integrity from "../src/modules/reconciliation/ledger.integrity";
import {
  getLastRun,
  RECONCILE_LOCK_KEY,
  runReconciliationCycle,
} from "../src/modules/reconciliation/reconcileJob";
import { as, makeKey } from "./helpers";

type Api = ReturnType<typeof as>;

let admin: Api;
let merchantA: Api;
let walletId: string;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  merchantA = as((await makeKey("merchant")).apiKey);
  walletId = (await merchantA.post("/accounts").send({ ownerRef: "wallet" })).body.id;
});

beforeEach(() => {
  fakeBank.reset();
  bankBreaker.reset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await pool.end();
});

const balanceOf = async (id: string) =>
  (await admin.get(`/accounts/${id}`)).body.balance as number;

const emptyFundingReport = { checked: 0, credited: 0, failed: 0, leftPending: 0, items: [] };

function fakeIntegrityReport(failedCheck?: string): integrity.IntegrityReport {
  return {
    ok: !failedCheck,
    checkedAt: new Date().toISOString(),
    durationMs: 1,
    summary: { passed: failedCheck ? 0 : 1, failed: failedCheck ? 1 : 0, warnings: 0 },
    checks: [
      {
        name: failedCheck ?? "everything_fine",
        description: "fake",
        status: failedCheck ? "failed" : "ok",
        problems: failedCheck ? 1 : 0,
        samples: [],
      },
    ],
  };
}

describe("reconciliation job", () => {
  it("settles a pending funding, audits the ledger and remembers the run", async () => {
    // a timeout: the bank takes the money, but the wallet is not credited
    fakeBank.configure({ latencyMs: 800 }); // the test timeout is 300 ms
    const funding = await merchantA.post("/fundings").send({ accountId: walletId, amount: 6000 });
    expect(funding.status).toBe(202);
    fakeBank.configure({ latencyMs: 20 });
    expect(await balanceOf(walletId)).toBe(0);

    const result = await runReconciliationCycle({
      minAgeSeconds: 0,
      fundingIds: [funding.body.id],
    });

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.run.ok).toBe(true);
    expect(result.run.errors).toEqual([]);
    expect(result.run.fundings).toMatchObject({ checked: 1, credited: 1, failed: 0, leftPending: 0 });
    expect(result.run.integrity).toMatchObject({ ok: true, failed: 0, failedChecks: [] });

    expect(await balanceOf(walletId)).toBe(6000);
    expect(getLastRun()).toEqual(result.run);
  });

  it("marks the run as not ok when an integrity check fails, without crashing", async () => {
    jest
      .spyOn(integrity, "runIntegrityChecks")
      .mockResolvedValue(fakeIntegrityReport("balances_match_ledger"));

    const result = await runReconciliationCycle({ fundingIds: [] });

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.run.ok).toBe(false);
    expect(result.run.integrity?.failedChecks).toEqual(["balances_match_ledger"]);
    expect(result.run.errors).toEqual([]);
  });

  it("still runs the integrity checks when settling fundings throws", async () => {
    jest
      .spyOn(fundingsReconcile, "reconcilePendingFundings")
      .mockRejectedValue(new Error("bank exploded"));

    const result = await runReconciliationCycle({ fundingIds: [] });

    expect(result.ran).toBe(true);
    if (!result.ran) return;
    expect(result.run.ok).toBe(false);
    expect(result.run.fundings).toBeNull();
    expect(result.run.integrity).not.toBeNull(); // the audit still happened
    expect(result.run.errors[0]).toMatch(/bank exploded/);
  });

  it("skips the run while another connection holds the lock, and runs again after", async () => {
    const other = await pool.connect();
    await other.query("SELECT pg_advisory_lock($1)", [RECONCILE_LOCK_KEY]);
    try {
      const skipped = await runReconciliationCycle({ fundingIds: [] });
      expect(skipped).toEqual({
        ran: false,
        reason: expect.stringMatching(/already in progress/),
      });
    } finally {
      await other.query("SELECT pg_advisory_unlock($1)", [RECONCILE_LOCK_KEY]);
      other.release();
    }

    const after = await runReconciliationCycle({ fundingIds: [] });
    expect(after.ran).toBe(true);
  });

  it("lets only one of two overlapping cycles run, and releases the lock afterwards", async () => {
    jest.spyOn(fundingsReconcile, "reconcilePendingFundings").mockImplementation(async () => {
      await sleep(200); // keeps the first cycle busy while the second one tries
      return emptyFundingReport;
    });

    const [first, second] = await Promise.all([
      runReconciliationCycle({ fundingIds: [] }),
      runReconciliationCycle({ fundingIds: [] }),
    ]);

    expect([first.ran, second.ran].sort()).toEqual([false, true]);

    jest.restoreAllMocks();
    const third = await runReconciliationCycle({ fundingIds: [] });
    expect(third.ran).toBe(true);
  });
});