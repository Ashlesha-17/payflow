import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler";
import { reconcilePendingFundings } from "./fundings.reconcile";

const bodySchema = z.object({
  minAgeSeconds: z.number().min(0).max(86_400).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  fundingIds: z.array(z.string().uuid()).max(100).optional(),
});

// Admin only (enforced in app.ts)
export const reconciliationRouter = Router();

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