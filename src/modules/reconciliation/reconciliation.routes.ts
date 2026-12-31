import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler";
import { reconcilePendingFundings } from "./fundings.reconcile";
import { runIntegrityChecks } from "./ledger.integrity";
import { getLastRun, runReconciliationCycle } from "./reconcileJob";
import { getSchedulerStatus } from "./scheduler";

const bodySchema = z.object({
  minAgeSeconds: z.number().min(0).max(86_400).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  fundingIds: z.array(z.string().uuid()).max(100).optional(),
});

// Admin only (enforced in app.ts)
export const reconciliationRouter = Router();

// Settle pending fundings by asking the bank what really happened
reconciliationRouter.post(
  "/fundings",
  asyncHandler(async (req, res) => {
    const body = bodySchema.parse(req.body ?? {});
    res.json(
      await reconcilePendingFundings({
        minAgeSeconds: body.minAgeSeconds,
        limit: body.limit,
        ids: body.fundingIds,
      })
    );
  })
);

// Audit the books (read-only)
reconciliationRouter.get(
  "/integrity",
  asyncHandler(async (_req, res) => {
    res.json(await runIntegrityChecks());
  })
);

// Is the scheduler on, and how did the last run in this process go?
reconciliationRouter.get("/status", (_req, res) => {
  res.json({ scheduler: getSchedulerStatus(), lastRun: getLastRun() });
});

// Run one full cycle now (settle fundings, then audit)
reconciliationRouter.post(
  "/run",
  asyncHandler(async (_req, res) => {
    res.json(await runReconciliationCycle());
  })
);