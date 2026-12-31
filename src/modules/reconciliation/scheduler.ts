import { CycleResult, runReconciliationCycle } from "./reconcileJob";

export interface SchedulerOptions {
  intervalMs: number;
  run?: () => Promise<CycleResult | void>; // replaceable in tests
  onError?: (err: unknown) => void;
}

let status = { enabled: false, intervalSeconds: 0 };
export const getSchedulerStatus = () => ({ ...status });

// Waits for one run to finish before scheduling the next, so runs never overlap.
export function startReconciliationScheduler(opts: SchedulerOptions): () => void {
  const run = opts.run ?? (() => runReconciliationCycle());
  const onError = opts.onError ?? ((err) => console.error("[reconcile] scheduler error:", err));
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const schedule = () => {
    timer = setTimeout(tick, opts.intervalMs);
    timer.unref(); // the timer alone never keeps the process alive
  };

  const tick = async () => {
    try {
      await run();
    } catch (err) {
      onError(err); // one failed run never stops the schedule
    }
    if (!stopped) schedule();
  };

  status = { enabled: true, intervalSeconds: opts.intervalMs / 1000 };
  schedule();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    status = { enabled: false, intervalSeconds: 0 };
  };
}

// RECONCILE_INTERVAL_SECONDS: default 300 (5 minutes), 0 switches it off
export function startSchedulerFromEnv(): () => void {
  const seconds = Number(process.env.RECONCILE_INTERVAL_SECONDS ?? 300);
  if (!(seconds > 0)) {
    console.log("[reconcile] scheduler is off");
    return () => {};
  }
  console.log(`[reconcile] scheduler runs every ${seconds}s`);
  return startReconciliationScheduler({ intervalMs: seconds * 1000 });
}