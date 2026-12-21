import type { PoolClient } from "pg";

export type AccountType = "user" | "system";
export type Direction = "DEBIT" | "CREDIT";

export interface Account {
  id: string;
  ownerRef: string;
  type: AccountType;
  currency: string;
  balance: number; // paise
  merchantId: string | null;
}

const COLUMNS = "id, owner_ref, type, currency, balance, merchant_id";

function toAccount(row: any): Account {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    type: row.type,
    currency: row.currency,
    balance: Number(row.balance), // pg returns BIGINT as string
    merchantId: row.merchant_id ?? null,
  };
}

export async function insertAccount(
  client: PoolClient,
  ownerRef: string,
  type: AccountType,
  merchantId: string | null = null,
  currency = "INR"
): Promise<Account> {
  const { rows } = await client.query(
    `INSERT INTO accounts (owner_ref, type, currency, merchant_id)
     VALUES ($1, $2, $3, $4)
     RETURNING ${COLUMNS}`,
    [ownerRef, type, currency, merchantId]
  );
  return toAccount(rows[0]);
}

export async function findAccount(
  client: PoolClient,
  id: string
): Promise<Account | null> {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM accounts WHERE id = $1`,
    [id]
  );
  return rows[0] ? toAccount(rows[0]) : null;
}

// Locks rows in ascending id order. Every transfer locks in the same order,
// so two opposite transfers (A->B and B->A) can never deadlock.
export async function lockAccounts(
  client: PoolClient,
  ids: string[]
): Promise<Account[]> {
  const { rows } = await client.query(
    `SELECT ${COLUMNS}
       FROM accounts
      WHERE id = ANY($1::uuid[])
      ORDER BY id
        FOR UPDATE`,
    [ids]
  );
  return rows.map(toAccount);
}

export async function applyBalanceChange(
  client: PoolClient,
  id: string,
  delta: number
): Promise<void> {
  await client.query(
    `UPDATE accounts SET balance = balance + $2 WHERE id = $1`,
    [id, delta]
  );
}

export async function insertLedgerTransaction(
  client: PoolClient,
  type: string
): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO ledger_transactions (type) VALUES ($1) RETURNING id`,
    [type]
  );
  return rows[0].id;
}

export async function insertEntry(
  client: PoolClient,
  transactionId: string,
  accountId: string,
  direction: Direction,
  amount: number
): Promise<void> {
  await client.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount)
     VALUES ($1, $2, $3, $4)`,
    [transactionId, accountId, direction, amount]
  );
}