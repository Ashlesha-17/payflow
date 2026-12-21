import { createHash } from "crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool";
import {
  InsufficientFundsError,
  NotFoundError,
  ValidationError,
} from "../../errors";
import { runIdempotent } from "../idempotency/idempotency";
import {
  Account,
  AccountType,
  applyBalanceChange,
  findAccount,
  insertAccount,
  insertEntry,
  insertLedgerTransaction,
  lockAccounts,
} from "./accounts.repo";

const transferSchema = z.object({
  fromId: z.string().uuid(),
  toId: z.string().uuid(),
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), // paise
  type: z.string().min(1).default("transfer"),
});

export type TransferInput = z.input<typeof transferSchema>;

export interface TransferOptions {
  idempotencyKey?: string;
  merchantId?: string; // keeps idempotency keys separate per merchant
}

export interface TransferResult {
  transactionId: string;
  replayed: boolean;
}

export async function createAccount(
  ownerRef: string,
  type: AccountType = "user",
  merchantId: string | null = null
): Promise<Account> {
  return withTransaction((client) => insertAccount(client, ownerRef, type, merchantId));
}

export async function getAccount(id: string): Promise<Account> {
  const client = await pool.connect();
  try {
    const account = await findAccount(client, id);
    if (!account) throw new NotFoundError("Account not found");
    return account;
  } finally {
    client.release();
  }
}

// The actual money movement. Runs inside the caller's DB transaction.
// Convention: balance = sum(CREDIT) - sum(DEBIT) for every account, so all
// balances across the system always sum to zero.
export async function moveMoney(
  client: PoolClient,
  fromId: string,
  toId: string,
  amount: number,
  type: string
): Promise<{ transactionId: string }> {
  const locked = await lockAccounts(client, [fromId, toId]);
  const from = locked.find((a) => a.id === fromId);
  const to = locked.find((a) => a.id === toId);

  if (!from || !to) throw new NotFoundError("Account not found");
  if (from.currency !== to.currency) {
    throw new ValidationError("Currency mismatch");
  }
  // System accounts (e.g. the bank) are allowed to go negative.
  if (from.type === "user" && from.balance < amount) {
    throw new InsufficientFundsError();
  }

  const transactionId = await insertLedgerTransaction(client, type);
  await insertEntry(client, transactionId, fromId, "DEBIT", amount);
  await insertEntry(client, transactionId, toId, "CREDIT", amount);
  await applyBalanceChange(client, fromId, -amount);
  await applyBalanceChange(client, toId, amount);

  return { transactionId };
}

export async function transfer(
  input: TransferInput,
  opts: TransferOptions = {}
): Promise<TransferResult> {
  const parsed = transferSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => i.message).join(", "));
  }
  const { fromId, toId, amount, type } = parsed.data;
  if (fromId === toId) throw new ValidationError("Cannot transfer to the same account");

  const requestHash = createHash("sha256")
    .update(JSON.stringify([fromId, toId, amount, type]))
    .digest("hex");

  return withTransaction(async (client) => {
    const { result, replayed } = await runIdempotent(
      client,
      {
        scope: `${opts.merchantId ?? "public"}:${type}`,
        key: opts.idempotencyKey,
        requestHash,
      },
      () => moveMoney(client, fromId, toId, amount, type)
    );
    return { transactionId: result.transactionId, replayed };
  });
}

// Top-up = a transfer from a system (bank) account into the user's wallet.
export function topUp(
  bankAccountId: string,
  userAccountId: string,
  amount: number,
  opts: TransferOptions = {}
) {
  return transfer(
    { fromId: bankAccountId, toId: userAccountId, amount, type: "topup" },
    opts
  );
}