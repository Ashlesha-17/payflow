import { Response, Router } from "express";
import { z } from "zod";
import { getAuth } from "../../middleware/auth";
import { asyncHandler } from "../../middleware/errorHandler";
import { fundAccount, Funding, getFunding } from "./fundings.service";

const bodySchema = z.object({
  accountId: z.string().uuid(),
  amount: z.number(), // paise; the service checks it is a positive whole number
});
const idSchema = z.string().uuid();
const keySchema = z.string().min(1).max(255).optional();

// 201 succeeded, 202 pending (outcome unknown), 422 declined, 503 bank unavailable
function sendFunding(res: Response, funding: Funding): void {
  if (funding.status === "succeeded") {
    res.status(201).json(funding);
    return;
  }
  if (funding.status === "pending") {
    res.status(202).json(funding);
    return;
  }
  const status = funding.failureCode === "PROVIDER_DECLINED" ? 422 : 503;
  res.status(status).json({
    error: { code: funding.failureCode, message: funding.failureReason },
    funding,
  });
}

export const fundingsRouter = Router();

fundingsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = bodySchema.parse(req.body);
    const key = keySchema.parse(req.header("idempotency-key"));
    const { funding, replayed } = await fundAccount(getAuth(res), body, key);
    if (replayed) res.set("Idempotent-Replayed", "true");
    sendFunding(res, funding);
  })
);

fundingsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    res.json(await getFunding(getAuth(res), idSchema.parse(req.params.id)));
  })
);