import type { PoolClient } from "pg";
import { pool } from "../../db/pool";
import { PROVIDER_CLEARING_ACCOUNT_ID } from "../fundings/fundings.service";
import { ESCROW_ACCOUNT_ID } from "../payments/payments.service";

const SAMPLE_LIMIT = 10;

// Credits count as plus and debits as minus: the same rule the balances follow
const SIGNED = "CASE WHEN e.direction = 'CREDIT' THEN e.amount ELSE -e.amount END";

export interface IntegrityCheckResult {
  name: string;
  description: string;
  status: "ok" | "failed" | "warning";
  problems: number; // how many rows broke the rule
  samples: Record<string, unknown>[]; // up to 10 examples
}

export interface IntegrityReport {
  ok: boolean; // false if any check failed (warnings do not count)
  checkedAt: string;
  durationMs: number;
  summary: { passed: number; failed: number; warnings: number };
  checks: IntegrityCheckResult[];
}

interface CheckDefinition {
  name: string;
  description: string;
  severity: "failed" | "warning";
  sql: string; // returns the rows that BREAK the rule, so no rows means healthy
  params?: unknown[];
}

function definitions(): CheckDefinition[] {
  return [
    {
      name: "balances_match_ledger",
      description: "Every account balance equals its credits minus its debits",
      severity: "failed",
      sql: `
        SELECT a.id AS account_id, a.balance AS stored_balance,
               COALESCE(SUM(${SIGNED}), 0) AS ledger_balance,
               COUNT(*) OVER () AS total
          FROM accounts a
          LEFT JOIN ledger_entries e ON e.account_id = a.id
         GROUP BY a.id, a.balance
        HAVING a.balance <> COALESCE(SUM(${SIGNED}), 0)
         LIMIT ${SAMPLE_LIMIT}`,
    },
    {
      name: "transactions_balance",
      description: "Every ledger transaction has debits equal to credits",
      severity: "failed",
      sql: `
        SELECT t.id AS transaction_id, t.type,
               COALESCE(SUM(${SIGNED}), 0) AS imbalance,
               COUNT(e.id) AS entries,
               COUNT(*) OVER () AS total
          FROM ledger_transactions t
          LEFT JOIN ledger_entries e ON e.transaction_id = t.id
         GROUP BY t.id, t.type
        HAVING COUNT(e.id) < 2 OR COALESCE(SUM(${SIGNED}), 0) <> 0
         LIMIT ${SAMPLE_LIMIT}`,
    },
    {
      name: "system_sums_to_zero",
      description: "All account balances add up to zero",
      severity: "failed",
      sql: `
        SELECT SUM(balance) AS total_balance, 1 AS total
          FROM accounts
        HAVING SUM(balance) <> 0`,
    },
    {
      name: "no_negative_wallets",
      description: "No user wallet has a negative balance",
      severity: "failed",
      sql: `
        SELECT id AS account_id, balance, COUNT(*) OVER () AS total
          FROM accounts
         WHERE type = 'user' AND balance < 0
         LIMIT ${SAMPLE_LIMIT}`,
    },
    {
      name: "escrow_matches_authorized_payments",
      description: "The escrow account holds exactly the authorized payments",
      severity: "failed",
      sql: `
        SELECT a.balance AS escrow_balance,
               COALESCE(p.held, 0) AS authorized_payments_total, 1 AS total
          FROM accounts a
          LEFT JOIN (SELECT SUM(amount) AS held FROM payments WHERE status = 'authorized') p ON true
         WHERE a.id = $1 AND a.balance <> COALESCE(p.held, 0)`,
      params: [ESCROW_ACCOUNT_ID],
    },
    {
      name: "refund_totals_match",
      description: "Refunded amounts match the refunds and never exceed the payment",
      severity: "failed",
      sql: `
        SELECT p.id AS payment_id, p.refunded_amount, p.amount,
               COALESCE(SUM(r.amount), 0) AS refunds_total,
               COUNT(*) OVER () AS total
          FROM payments p
          LEFT JOIN refunds r ON r.payment_id = p.id
         GROUP BY p.id, p.refunded_amount, p.amount
        HAVING p.refunded_amount <> COALESCE(SUM(r.amount), 0)
            OR p.refunded_amount > p.amount
         LIMIT ${SAMPLE_LIMIT}`,
    },
    {
      name: "fundings_match_clearing_account",
      description: "The bank clearing account equals minus the succeeded fundings",
      severity: "failed",
      sql: `
        SELECT a.balance AS clearing_balance,
               COALESCE(f.credited, 0) AS succeeded_fundings_total, 1 AS total
          FROM accounts a
          LEFT JOIN (SELECT SUM(amount) AS credited FROM fundings WHERE status = 'succeeded') f ON true
         WHERE a.id = $1 AND a.balance <> -COALESCE(f.credited, 0)`,
      params: [PROVIDER_CLEARING_ACCOUNT_ID],
    },
    {
      name: "succeeded_fundings_have_ledger_entry",
      description: "Every succeeded funding has a matching credit in the ledger",
      severity: "failed",
      sql: `
        SELECT f.id AS funding_id, f.amount, COUNT(*) OVER () AS total
          FROM fundings f
          LEFT JOIN ledger_entries e
                 ON e.transaction_id = f.transaction_id
                AND e.account_id = f.account_id
                AND e.direction = 'CREDIT'
                AND e.amount = f.amount
         WHERE f.status = 'succeeded' AND e.id IS NULL
         LIMIT ${SAMPLE_LIMIT}`,
    },
    {
      name: "stale_pending_fundings",
      description: "Fundings still pending after an hour (reconciliation should settle them)",
      severity: "warning",
      sql: `
        SELECT id AS funding_id, amount, created_at, COUNT(*) OVER () AS total
          FROM fundings
         WHERE status = 'pending' AND created_at < now() - interval '1 hour'
         ORDER BY created_at
         LIMIT ${SAMPLE_LIMIT}`,
    },
  ];
}

async function runCheck(client: PoolClient, def: CheckDefinition): Promise<IntegrityCheckResult> {
  const { rows } = await client.query(def.sql, def.params ?? []);
  const problems = rows.length ? Number(rows[0].total) : 0;
  return {
    name: def.name,
    description: def.description,
    status: problems === 0 ? "ok" : def.severity,
    problems,
    samples: rows.map(({ total, ...rest }) => rest),
  };
}

// Runs every check against ONE snapshot of the database (REPEATABLE READ), so the
// numbers agree with each other even while payments are being made.
// Pass an existing client only in tests, to check data that has not been committed.
export async function runIntegrityChecks(existing?: PoolClient): Promise<IntegrityReport> {
  const started = Date.now();
  const client = existing ?? (await pool.connect());
  try {
    if (!existing) await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");

    const checks: IntegrityCheckResult[] = [];
    for (const def of definitions()) checks.push(await runCheck(client, def));

    const failed = checks.filter((c) => c.status === "failed").length;
    const warnings = checks.filter((c) => c.status === "warning").length;
    return {
      ok: failed === 0,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      summary: { passed: checks.length - failed - warnings, failed, warnings },
      checks,
    };
  } finally {
    if (!existing) {
      await client.query("ROLLBACK").catch(() => {}); // read-only: there is nothing to commit
      client.release();
    }
  }
}