import { pool } from "../../db/pool";
import { reconcilePendingFundings } from "./fundings.reconcile";
import { HousekeepingResult, runHousekeeping } from "./housekeeping";
import { runIntegrityChecks } from "./ledger.integrity";

// Any number works, as long as every server uses the same one
export const RECONCILE_LOCK_KEY = 7283001;

export interface CycleOptions {
  minAgeSeconds?: number;
  limit?: number;
  fundingIds?: string[]; // narrows the work to specific fundings (used by tests)
}

export interface JobRun {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean; // true only if every step finished and no integrity check failed
  fundings: { checked: number; credited: number; failed: number; leftPending: number } | null;
  integrity: { ok: boolean; failed: number; warnings: number; failedChecks: string[] } | null;
  housekeeping: HousekeepingResult | null;
  errors: string[];
}

export type CycleResult = { ran: false; reason: string } | { ran: true; run: JobRun };

// The result of the latest run in this process (it is lost on restart)
let lastRun: JobRun | null = null;
export const getLastRun = (): JobRun | null => lastRun;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function execute(opts: CycleOptions): Promise<JobRun> {
  const started = Date.now();
  const errors: string[] = [];
  let fundings: JobRun["fundings"] = null;
  let integrity: JobRun["integrity"] = null;
  let housekeeping: JobRun["housekeeping"] = null;

  // Step 1: settle fundings the bank has answered for
  try {
    const report = await reconcilePendingFundings({
      minAgeSeconds: opts.minAgeSeconds,
      limit: opts.limit,
      ids: opts.fundingIds,
    });
    fundings = {
      checked: report.checked,
      credited: report.credited,
      failed: report.failed,
      leftPending: report.leftPending,
    };
  } catch (err) {
    errors.push(`reconcile fundings: ${messageOf(err)}`);
  }

  // Step 2: audit the books, even if step 1 failed
  try {
    const report = await runIntegrityChecks();
    integrity = {
      ok: report.ok,
      failed: report.summary.failed,
      warnings: report.summary.warnings,
      failedChecks: report.checks.filter((c) => c.status === "failed").map((c) => c.name),
    };
  } catch (err) {
    errors.push(`integrity checks: ${messageOf(err)}`);
  }

  // Step 3: delete old idempotency keys and webhook events
  try {
    housekeeping = await runHousekeeping();
  } catch (err) {
    errors.push(`housekeeping: ${messageOf(err)}`);
  }

  return {
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    ok: errors.length === 0 && integrity !== null && integrity.ok,
    fundings,
    integrity,
    housekeeping,
    errors,
  };
}

function logRun(run: JobRun): void {
  if (process.env.NODE_ENV === "test") return;
  if (!run.ok) {
    console.error(
      "[reconcile] PROBLEM:",
      JSON.stringify({ errors: run.errors, failedChecks: run.integrity?.failedChecks ?? [] })
    );
    return;
  }
  if (run.fundings && run.fundings.checked > 0) {
    const f = run.fundings;
    console.log(
      `[reconcile] checked ${f.checked} pending fundings: ${f.credited} credited, ` +
        `${f.failed} failed, ${f.leftPending} still pending`
    );
  }
  const h = run.housekeeping;
  if (h && (h.idempotencyKeysDeleted > 0 || h.webhookEventsDeleted > 0)) {
    console.log(
      `[reconcile] housekeeping deleted ${h.idempotencyKeysDeleted} idempotency keys ` +
        `and ${h.webhookEventsDeleted} webhook events`
    );
  }
}

// Runs one full cycle, unless another server (or an earlier call) is already running one.
export async function runReconciliationCycle(opts: CycleOptions = {}): Promise<CycleResult> {
  // The advisory lock belongs to this database connection, so we keep the same
  // connection until we unlock. If the process dies, Postgres drops the lock itself.
  const lockClient = await pool.connect();
  let destroyConnection = false;
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [
      RECONCILE_LOCK_KEY,
    ]);
    if (!rows[0].locked) {
      return { ran: false, reason: "Another reconciliation run is already in progress" };
    }

    try {
      const run = await execute(opts);
      lastRun = run;
      logRun(run);
      return { ran: true, run };
    } finally {
      try {
        await lockClient.query("SELECT pg_advisory_unlock($1)", [RECONCILE_LOCK_KEY]);
      } catch {
        destroyConnection = true; // never return a connection that might still hold the lock
      }
    }
  } finally {
    lockClient.release(destroyConnection);
  }
}