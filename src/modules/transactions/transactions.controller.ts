import type { Request, Response } from "express";
import { z } from "zod";
import { NotFoundError } from "../../errors";
import { getAuth } from "../../middleware/auth";
import { getAccount } from "../accounts/accounts.service";
import { listHistory } from "./transactions.service";

const idSchema = z.string().uuid();
const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(64).optional(),
});

export async function listTransactionsHandler(req: Request, res: Response) {
  const auth = getAuth(res);
  const accountId = idSchema.parse(req.params.id);
  const { limit, cursor } = querySchema.parse(req.query);

  // Same rule as GET /accounts/:id: merchants only see their own accounts,
  // and we answer 404 so IDs of other merchants' accounts are not revealed.
  const account = await getAccount(accountId);
  if (auth.role !== "admin" && account.merchantId !== auth.merchantId) {
    throw new NotFoundError("Account not found");
  }

  res.json(await listHistory(accountId, limit, cursor));
}