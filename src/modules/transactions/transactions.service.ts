import { pool } from "../../db/pool";
import { ValidationError } from "../../errors";

export interface HistoryItem {
  entryId: string;
  transactionId: string;
  type: string; // 'transfer', 'topup', ...
  direction: "DEBIT" | "CREDIT";
  amount: number; // signed paise: CREDIT is positive, DEBIT is negative
  counterpartyAccountId: string | null;
  createdAt: string;
}

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

// The cursor is just the last entry id, wrapped so clients treat it as opaque.
function encodeCursor(entryId: string): string {
  return Buffer.from(entryId).toString("base64url");
}

function decodeCursor(cursor: string): string {
  const entryId = Buffer.from(cursor, "base64url").toString("utf8");
  if (!/^\d{1,18}$/.test(entryId)) throw new ValidationError("Invalid cursor");
  return entryId;
}

export async function listHistory(
  accountId: string,
  limit: number,
  cursor?: string
): Promise<HistoryPage> {
  const params: unknown[] = [accountId, limit + 1]; // fetch one extra to know if there is a next page
  let cursorClause = "";
  if (cursor) {
    params.push(decodeCursor(cursor));
    cursorClause = "AND e.id < $3::bigint";
  }

  const { rows } = await pool.query(
    `SELECT e.id, e.transaction_id, e.direction, e.amount, e.created_at,
            t.type, o.account_id AS counterparty
       FROM ledger_entries e
       JOIN ledger_transactions t ON t.id = e.transaction_id
       LEFT JOIN ledger_entries o
              ON o.transaction_id = e.transaction_id AND o.account_id <> e.account_id
      WHERE e.account_id = $1 ${cursorClause}
      ORDER BY e.id DESC
      LIMIT $2`,
    params
  );

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  return {
    items: page.map((r) => ({
      entryId: String(r.id),
      transactionId: r.transaction_id,
      type: r.type,
      direction: r.direction,
      amount: r.direction === "CREDIT" ? Number(r.amount) : -Number(r.amount),
      counterpartyAccountId: r.counterparty ?? null,
      createdAt: new Date(r.created_at).toISOString(),
    })),
    nextCursor: hasMore ? encodeCursor(String(page[page.length - 1].id)) : null,
  };
}