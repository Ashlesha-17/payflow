import { z } from "zod";
import { pool, withTransaction } from "../../db/pool";
import {
  InsufficientFundsError,
  NotFoundError,
  ValidationError,
} from "../../errors";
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

export async function createAccount(
  ownerRef: string,
  type: AccountType = "user"
): Promise<Account> {
  return withTransaction((client) => insertAccount(client, ownerRef, type));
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

// Convention: balance = sum(CREDIT) - sum(DEBIT) for every account.
// A transfer debits the sender and credits the receiver, so all balances
// across the system always sum to zero.
export async function transfer(input: TransferInput): Promise<{ transactionId: string }> {
  const parsed = transferSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues.map((i) => i.message).join(", "));
  }
  const { fromId, toId, amount, type } = parsed.data;
  if (fromId === toId) throw new ValidationError("Cannot transfer to the same account");

  return withTransaction(async (client) => {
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
  });
}

// Top-up = a transfer from a system (bank) account into the user's wallet.
export function topUp(bankAccountId: string, userAccountId: string, amount: number) {
  return transfer({ fromId: bankAccountId, toId: userAccountId, amount, type: "topup" });
}