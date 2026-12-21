import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler";
import { createMerchantWithKey } from "../auth/apiKeys";

export const merchantsRouter = Router();

// Admin only (enforced in app.ts). The API key in the response is shown once and never again.
merchantsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const { name } = z.object({ name: z.string().min(1).max(100) }).parse(req.body);
    const created = await createMerchantWithKey(name, "merchant");
    res.status(201).json(created);
  })
);