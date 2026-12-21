import type { Request, Response } from "express";
import { z } from "zod";
import { getAuth } from "../../middleware/auth";
import {
  authorizePayment,
  capturePayment,
  createPayment,
  getPayment,
  refundPayment,
  voidPayment,
} from "./payments.service";

const idSchema = z.string().uuid();
const idempotencyKeySchema = z.string().min(1).max(255).optional();

const createBody = z.object({
  payerAccountId: z.string().uuid(),
  merchantAccountId: z.string().uuid(),
  amount: z.number(), // paise; the service checks integer and positive
});

const refundBody = z.object({ amount: z.number() });

const readKey = (req: Request) => idempotencyKeySchema.parse(req.header("idempotency-key"));

export async function createPaymentHandler(req: Request, res: Response) {
  const body = createBody.parse(req.body);
  const { payment, replayed } = await createPayment(getAuth(res), body, readKey(req));
  if (replayed) res.set("Idempotent-Replayed", "true");
  res.status(201).json(payment);
}

export async function getPaymentHandler(req: Request, res: Response) {
  res.json(await getPayment(getAuth(res), idSchema.parse(req.params.id)));
}

export async function authorizeHandler(req: Request, res: Response) {
  res.json(await authorizePayment(getAuth(res), idSchema.parse(req.params.id)));
}

export async function captureHandler(req: Request, res: Response) {
  res.json(await capturePayment(getAuth(res), idSchema.parse(req.params.id)));
}

export async function voidHandler(req: Request, res: Response) {
  res.json(await voidPayment(getAuth(res), idSchema.parse(req.params.id)));
}

export async function refundHandler(req: Request, res: Response) {
  const id = idSchema.parse(req.params.id);
  const body = refundBody.parse(req.body);
  const { refund, replayed } = await refundPayment(getAuth(res), id, body, readKey(req));
  if (replayed) res.set("Idempotent-Replayed", "true");
  res.status(201).json(refund);
}