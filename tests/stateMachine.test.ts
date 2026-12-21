import { InvalidStateError } from "../src/errors";
import {
  assertTransition,
  canTransition,
  PaymentStatus,
  refundTargetStatus,
} from "../src/modules/payments/stateMachine";

describe("payment state machine", () => {
  it("allows the happy path and repeated partial refunds", () => {
    const path: PaymentStatus[] = ["created", "authorized", "captured", "partially_refunded", "refunded"];
    for (let i = 1; i < path.length; i++) {
      expect(canTransition(path[i - 1], path[i])).toBe(true);
    }
    expect(canTransition("partially_refunded", "partially_refunded")).toBe(true);
    expect(canTransition("created", "failed")).toBe(true);
    expect(canTransition("authorized", "voided")).toBe(true);
  });

  it("rejects skipped steps and any move out of a terminal state", () => {
    expect(canTransition("created", "captured")).toBe(false);
    expect(canTransition("authorized", "refunded")).toBe(false);
    expect(canTransition("captured", "voided")).toBe(false);
    for (const terminal of ["failed", "voided", "refunded"] as PaymentStatus[]) {
      for (const to of ["created", "authorized", "captured", "voided", "refunded"] as PaymentStatus[]) {
        expect(canTransition(terminal, to)).toBe(false);
      }
    }
  });

  it("assertTransition throws InvalidStateError with a 409", () => {
    expect(() => assertTransition("created", "captured")).toThrow(InvalidStateError);
    try {
      assertTransition("voided", "captured");
    } catch (e: any) {
      expect(e.statusCode).toBe(409);
      expect(e.code).toBe("INVALID_STATE");
    }
  });

  it("picks refunded only when the full amount is refunded", () => {
    expect(refundTargetStatus(1000, 3000)).toBe("partially_refunded");
    expect(refundTargetStatus(3000, 3000)).toBe("refunded");
  });
});