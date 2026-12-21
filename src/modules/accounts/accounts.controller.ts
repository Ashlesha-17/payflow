import type { Request, Response } from "express";
import { z } from "zod";
import {
  createAccount,
  getAccount,
  topUp,
  transfer,
} from "./accounts.service";

const idSchema = z.string().uuid();

const createAccountBody = z.object({
  ownerRef: z.string().min(1).max(100),
  // NOTE: "system" accounts will be restricted once auth exists (phase 2)
  type: z.enum(["user", "system"]).default("user"),
});

const topUpBody = z.object({
  bankAccountId: z.string().uuid(),
  amount: z.number(), // paise; the service checks integer and positive
});

const transferBody = z.object({
  fromId: z.string().uuid(),
  toId: z.string().uuid(),
  amount: z.number(), // paise
});

export async function createAccountHandler(req: Request, res: Response) {
  const { ownerRef, type } = createAccountBody.parse(req.body);
  const account = await createAccount(ownerRef, type);
  res.status(201).json(account);
}

export async function getAccountHandler(req: Request, res: Response) {
  const id = idSchema.parse(req.params.id);
  const account = await getAccount(id);
  res.json(account);
}

export async function topUpHandler(req: Request, res: Response) {
  const accountId = idSchema.parse(req.params.id);
  const { bankAccountId, amount } = topUpBody.parse(req.body);
  const result = await topUp(bankAccountId, accountId, amount);
  res.status(201).json(result);
}

export async function transferHandler(req: Request, res: Response) {
  const { fromId, toId, amount } = transferBody.parse(req.body);
  const result = await transfer({ fromId, toId, amount });
  res.status(201).json(result);
}