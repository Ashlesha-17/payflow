import { InvalidStateError } from "../../errors";

export type PaymentStatus =
  | "created"
  | "authorized"
  | "captured"
  | "failed"
  | "voided"
  | "partially_refunded"
  | "refunded";

// The single source of truth for which status changes are legal.
const ALLOWED: Record<PaymentStatus, PaymentStatus[]> = {
  created: ["authorized", "failed"],
  authorized: ["captured", "voided"],
  captured: ["partially_refunded", "refunded"],
  partially_refunded: ["partially_refunded", "refunded"], // more partial refunds allowed
  failed: [],
  voided: [],
  refunded: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransition(from, to)) throw new InvalidStateError(from, to);
}

export function refundTargetStatus(
  refundedTotal: number,
  paymentAmount: number
): "partially_refunded" | "refunded" {
  return refundedTotal === paymentAmount ? "refunded" : "partially_refunded";
}