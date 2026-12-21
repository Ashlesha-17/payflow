import type { Request, Response } from "express";
import { z } from "zod";
import { ForbiddenError, NotFoundError } from "../../errors";
import { getAuth } from "../../middleware/auth";
import type { AuthContext } from "../auth/apiKeys";
import type { Account } from "./accounts.repo";
import {
  createAccount,
  getAccount,
  topUp,
  transfer,
} from "./accounts.service";

const idSchema = z.string().uuid();
const idempotencyKeySchema = z.string().min(1).max(255).optional();

const createAccountBody = z.object({
  ownerRef: z.string().min(1).max(100),
  type: z.enum(["user", "system"]).default("user"),
  merchantId: z.string().uuid().optional(), // admins only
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

function readIdempotencyKey(req: Request): string | undefined {
  return idempotencyKeySchema.parse(req.header("idempotency-key"));
}

// Merchants only see their own accounts. We answer 404, not 403, so a merchant
// cannot discover which account IDs exist.
function assertCanAccess(auth: AuthContext, account: Account) {
  if (auth.role === "admin") return;
  if (account.merchantId !== auth.merchantId) {
    throw new NotFoundError("Account not found");
  }
}

function sendResult(res: Response, result: { transactionId: string; replayed: boolean }) {
  if (result.replayed) res.set("Idempotent-Replayed", "true");
  res.status(201).json({ transactionId: result.transactionId });
}

export async function createAccountHandler(req: Request, res: Response) {
  const auth = getAuth(res);
  const body = createAccountBody.parse(req.body);

  if (auth.role === "admin") {
    const merchantId = body.type === "system" ? null : body.merchantId ?? null;
    const account = await createAccount(body.ownerRef, body.type, merchantId);
    return res.status(201).json(account);
  }

  if (body.type === "system") throw new ForbiddenError();
  const account = await createAccount(body.ownerRef, "user", auth.merchantId);
  res.status(201).json(account);
}

export async function getAccountHandler(req: Request, res: Response) {
  const auth = getAuth(res);
  const account = await getAccount(idSchema.parse(req.params.id));
  assertCanAccess(auth, account);
  res.json(account);
}

// Admin only (enforced in the router)
export async function topUpHandler(req: Request, res: Response) {
  const auth = getAuth(res);
  const accountId = idSchema.parse(req.params.id);
  const { bankAccountId, amount } = topUpBody.parse(req.body);
  const result = await topUp(bankAccountId, accountId, amount, {
    idempotencyKey: readIdempotencyKey(req),
    merchantId: auth.merchantId,
  });
  sendResult(res, result);
}

export async function transferHandler(req: Request, res: Response) {
  const auth = getAuth(res);
  const { fromId, toId, amount } = transferBody.parse(req.body);

  if (auth.role !== "admin") {
    assertCanAccess(auth, await getAccount(fromId));
    assertCanAccess(auth, await getAccount(toId));
  }

  const result = await transfer(
    { fromId, toId, amount },
    { idempotencyKey: readIdempotencyKey(req), merchantId: auth.merchantId }
  );
  sendResult(res, result);
}