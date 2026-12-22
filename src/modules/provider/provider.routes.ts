import { Router } from "express";
import { z } from "zod";
import { NotFoundError } from "../../errors";
import { fakeBank } from "./fakeBank";
import { bankBreaker } from "./providerClient";

const chaosBody = z.object({
  latencyMs: z.number().int().min(0).max(10_000).optional(),
  declineRate: z.number().min(0).max(1).optional(),
  errorRate: z.number().min(0).max(1).optional(),
  down: z.boolean().optional(),
});

const status = () => ({
  chaos: fakeBank.getChaos(),
  breaker: bankBreaker.snapshot(),
  bank: { calls: fakeBank.callCount, processed: fakeBank.processedCount },
});

// Admin-only demo tools (mounted in app.ts, and not in production)
export const providerRouter = Router();

providerRouter.get("/", (_req, res) => {
  res.json(status());
});

providerRouter.post("/chaos", (req, res) => {
  fakeBank.configure(chaosBody.parse(req.body));
  res.json(status());
});

providerRouter.post("/reset", (_req, res) => {
  fakeBank.reset();
  bankBreaker.reset();
  res.json(status());
});

// What the bank really did with a reference (a funding id)
providerRouter.get("/charges/:reference", (req, res) => {
  const record = fakeBank.lookup(req.params.reference);
  if (!record) throw new NotFoundError("The bank has no record of this reference");
  res.json(record);
});