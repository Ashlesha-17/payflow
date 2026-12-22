import {
  Funding,
  listPendingFundings,
  Outcome,
  settle,
} from "../fundings/fundings.service";
import { BankRecord } from "../provider/fakeBank";
import { lookupBankCharge } from "../provider/providerClient";

// Longer than the bank timeout, so a request that is still in flight is never judged
export const DEFAULT_MIN_AGE_SECONDS = 60;

export interface FundingReconcileItem {
  fundingId: string;
  amount: number;
  action: "credited" | "failed" | "left_pending";
  reason: string;
}

export interface FundingReconcileReport {
  checked: number;
  credited: number;
  failed: number;
  leftPending: number;
  items: FundingReconcileItem[];
}

export async function reconcilePendingFundings(
  opts: { minAgeSeconds?: number; limit?: number; ids?: string[] } = {}
): Promise<FundingReconcileReport> {
  const pending = await listPendingFundings({
    minAgeSeconds: opts.minAgeSeconds ?? DEFAULT_MIN_AGE_SECONDS,
    limit: opts.limit ?? 100,
    ids: opts.ids,
  });

  const report: FundingReconcileReport = {
    checked: pending.length,
    credited: 0,
    failed: 0,
    leftPending: 0,
    items: [],
  };

  for (const funding of pending) {
    const item = await reconcileOne(funding);
    report.items.push(item);
    if (item.action === "credited") report.credited++;
    else if (item.action === "failed") report.failed++;
    else report.leftPending++;
  }
  return report;
}

async function reconcileOne(funding: Funding): Promise<FundingReconcileItem> {
  const base = { fundingId: funding.id, amount: funding.amount };

  // 1. Ask the bank what really happened
  let record: BankRecord | null;
  try {
    record = await lookupBankCharge(funding.id);
  } catch (err) {
    return {
      ...base,
      action: "left_pending",
      reason: `Could not reach the bank: ${(err as Error).message}`,
    };
  }

  // 2. Turn the bank's answer into an outcome
  let outcome: Outcome;
  let reason: string;
  if (record?.status === "succeeded") {
    outcome = { kind: "succeeded", providerRef: record.providerRef };
    reason = "The bank confirms it took the money";
  } else if (record?.status === "declined") {
    outcome = {
      kind: "failed",
      code: "PROVIDER_DECLINED",
      reason: "The bank declined the transaction (confirmed by reconciliation)",
    };
    reason = "The bank confirms it declined the charge";
  } else {
    outcome = {
      kind: "failed",
      code: "NO_BANK_RECORD",
      reason: "The bank has no record of this request",
    };
    reason = "The bank has no record of this request, so it was never charged";
  }

  // 3. Settle it with the same locked, only-once step the normal flow uses
  try {
    const settled = await settle(funding, outcome);
    if (settled.status === "succeeded") return { ...base, action: "credited", reason };
    if (settled.status === "failed") return { ...base, action: "failed", reason };
    return { ...base, action: "left_pending", reason: "Still pending after settling" };
  } catch (err) {
    return { ...base, action: "left_pending", reason: `Settling failed: ${(err as Error).message}` };
  }
}