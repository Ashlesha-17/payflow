import { createHash } from "crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool";
import {
  InsufficientFundsError,
  NotFoundError,
  RefundExceedsPaymentError,
  ValidationError,
} from "../../errors";
import { findAccount } from "../accounts/accounts.repo";
import { moveMoney } from "../accounts/accounts.service";
import type { AuthContext } from "../auth/apiKeys";
import { runIdempotent } from "../idempotency/idempotency";
import { emitEvent } from "../webhooks/events";
import {
  assertTransition,
  PaymentStatus,
  refundTargetStatus,
} from "./stateMachine";

// Holding account created by migration 004
export const ESCROW_ACCOUNT_ID = "00000000-0000-0000-0000-0000000000e5";

const COLUMNS =
  "id, merchant_id, payer_account_id, merchant_account_id, amount, refunded_amount, status, created_at";

export interface Payment {
  id: string;
  merchantId: string;
  payerAccountId: string;
  merchantAccountId: string;
  amount: number; // paise
  refundedAmount: number;
  status: PaymentStatus;
  createdAt: string;
}

export interface RefundResult {
  refundId: string;
  transactionId: string;
  paymentId: string;
  amount: number;
  status: PaymentStatus;
  refundedAmount: number;
}

function toPayment(row: any): Payment {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    payerAccountId: row.payer_account_id,
    merchantAccountId: row.merchant_account_id,
    amount: Number(row.amount),
    refundedAmount: Number(row.refunded_amount),
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const amountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER); // paise

const createSchema = z.object({
  payerAccountId: z.string().uuid(),
  merchantAccountId: z.string().uuid(),
  amount: amountSchema,
});

export type CreatePaymentInput = z.input<typeof createSchema>;

function validationMessage(error: z.ZodError): string {
  return error.issues.map((i) => i.message).join(", ");
}

// Locks the payment row so only one status change can run at a time.
// Merchants only see their own payments; others get 404.
async function lockPayment(client: PoolClient, auth: AuthContext, id: string): Promise<Payment> {
  const { rows } = await client.query(
    `SELECT ${COLUMNS} FROM payments WHERE id = $1 FOR UPDATE`,
    [id]
  );
  if (!rows[0]) throw new NotFoundError("Payment not found");
  const payment = toPayment(rows[0]);
  if (auth.role !== "admin" && payment.merchantId !== auth.merchantId) {
    throw new NotFoundError("Payment not found");
  }
  return payment;
}

// Changes the status, records the audit row, and queues the webhook event,
// all inside the caller's transaction.
async function setStatus(client: PoolClient, payment: Payment, to: PaymentStatus): Promise<Payment> {
  assertTransition(payment.status, to);
  const { rows } = await client.query(
    `UPDATE payments SET status = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
    [payment.id, to]
  );
  await client.query(
    `INSERT INTO payment_events (payment_id, from_status, to_status) VALUES ($1, $2, $3)`,
    [payment.id, payment.status, to]
  );
  const updated = toPayment(rows[0]);
  await emitEvent(client, updated.merchantId, `payment.${to}`, { payment: updated });
  return updated;
}

export async function createPayment(
  auth: AuthContext,
  input: CreatePaymentInput,
  idempotencyKey?: string
): Promise<{ payment: Payment; replayed: boolean }> {
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(validationMessage(parsed.error));
  const { payerAccountId, merchantAccountId, amount } = parsed.data;
  if (payerAccountId === merchantAccountId) {
    throw new ValidationError("Payer and merchant accounts must differ");
  }

  return withTransaction(async (client) => {
    const { result, replayed } = await runIdempotent(
      client,
      {
        scope: `${auth.merchantId}:payment_create`,
        key: idempotencyKey,
        requestHash: sha256([payerAccountId, merchantAccountId, amount]),
      },
      async () => {
        const payer = await findAccount(client, payerAccountId);
        const shop = await findAccount(client, merchantAccountId);
        if (!payer || !shop) throw new NotFoundError("Account not found");

        // Merchants may only use their own accounts (404 hides other merchants' ids)
        if (
          auth.role !== "admin" &&
          (payer.merchantId !== auth.merchantId || shop.merchantId !== auth.merchantId)
        ) {
          throw new NotFoundError("Account not found");
        }
        if (payer.type !== "user" || shop.type !== "user" || !shop.merchantId) {
          throw new ValidationError(
            "Payer and merchant accounts must be user accounts, and the merchant account must belong to a merchant"
          );
        }
        if (payer.currency !== shop.currency) throw new ValidationError("Currency mismatch");

        const { rows } = await client.query(
          `INSERT INTO payments (merchant_id, payer_account_id, merchant_account_id, amount, status)
           VALUES ($1, $2, $3, $4, 'created')
           RETURNING ${COLUMNS}`,
          [shop.merchantId, payerAccountId, merchantAccountId, amount]
        );
        const payment = toPayment(rows[0]);
        await client.query(
          `INSERT INTO payment_events (payment_id, from_status, to_status) VALUES ($1, NULL, 'created')`,
          [payment.id]
        );
        await emitEvent(client, payment.merchantId, "payment.created", { payment });
        return payment;
      }
    );
    return { payment: result, replayed };
  });
}

// Holds the funds: customer wallet -> escrow.
// If the customer cannot afford it, the payment is marked 'failed' (that change is
// committed) and the caller gets a 422.
export async function authorizePayment(auth: AuthContext, id: string): Promise<Payment> {
  const { payment, failed } = await withTransaction(async (client) => {
    const p = await lockPayment(client, auth, id);
    assertTransition(p.status, "authorized");
    try {
      await moveMoney(client, p.payerAccountId, ESCROW_ACCOUNT_ID, p.amount, "authorization");
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        return { payment: await setStatus(client, p, "failed"), failed: true };
      }
      throw err;
    }
    return { payment: await setStatus(client, p, "authorized"), failed: false };
  });

  if (failed) throw new InsufficientFundsError();
  return payment;
}

// Pays the merchant: escrow -> merchant wallet
export async function capturePayment(auth: AuthContext, id: string): Promise<Payment> {
  return withTransaction(async (client) => {
    const p = await lockPayment(client, auth, id);
    assertTransition(p.status, "captured");
    await moveMoney(client, ESCROW_ACCOUNT_ID, p.merchantAccountId, p.amount, "capture");
    return setStatus(client, p, "captured");
  });
}

// Releases the hold: escrow -> customer wallet
export async function voidPayment(auth: AuthContext, id: string): Promise<Payment> {
  return withTransaction(async (client) => {
    const p = await lockPayment(client, auth, id);
    assertTransition(p.status, "voided");
    await moveMoney(client, ESCROW_ACCOUNT_ID, p.payerAccountId, p.amount, "void");
    return setStatus(client, p, "voided");
  });
}

// Full or partial refund: merchant wallet -> customer wallet
export async function refundPayment(
  auth: AuthContext,
  id: string,
  input: { amount: number },
  idempotencyKey?: string
): Promise<{ refund: RefundResult; replayed: boolean }> {
  const parsed = z.object({ amount: amountSchema }).safeParse(input);
  if (!parsed.success) throw new ValidationError(validationMessage(parsed.error));
  const { amount } = parsed.data;

  return withTransaction(async (client) => {
    const p = await lockPayment(client, auth, id);

    const { result, replayed } = await runIdempotent(
      client,
      {
        scope: `${auth.merchantId}:refund:${id}`,
        key: idempotencyKey,
        requestHash: sha256([id, amount]),
      },
      async () => {
        assertTransition(p.status, "partially_refunded"); // only captured / partially refunded
        const newTotal = p.refundedAmount + amount;
        if (newTotal > p.amount) throw new RefundExceedsPaymentError();

        const { transactionId } = await moveMoney(
          client,
          p.merchantAccountId,
          p.payerAccountId,
          amount,
          "refund"
        );

        const refundRow = await client.query(
          `INSERT INTO refunds (payment_id, amount, transaction_id)
           VALUES ($1, $2, $3) RETURNING id`,
          [p.id, amount, transactionId]
        );
        await client.query(`UPDATE payments SET refunded_amount = $2 WHERE id = $1`, [
          p.id,
          newTotal,
        ]);
        const updated = await setStatus(client, p, refundTargetStatus(newTotal, p.amount));

        return {
          refundId: refundRow.rows[0].id as string,
          transactionId,
          paymentId: p.id,
          amount,
          status: updated.status,
          refundedAmount: updated.refundedAmount,
        };
      }
    );
    return { refund: result, replayed };
  });
}

export async function getPayment(auth: AuthContext, id: string) {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM payments WHERE id = $1`, [id]);
  if (!rows[0]) throw new NotFoundError("Payment not found");
  const payment = toPayment(rows[0]);
  if (auth.role !== "admin" && payment.merchantId !== auth.merchantId) {
    throw new NotFoundError("Payment not found");
  }

  const events = await pool.query(
    `SELECT from_status, to_status, created_at
       FROM payment_events WHERE payment_id = $1 ORDER BY id`,
    [id]
  );
  return {
    ...payment,
    events: events.rows.map((e) => ({
      fromStatus: e.from_status as PaymentStatus | null,
      toStatus: e.to_status as PaymentStatus,
      createdAt: new Date(e.created_at).toISOString(),
    })),
  };
}