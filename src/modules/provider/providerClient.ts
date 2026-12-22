import { CircuitBreaker } from "../../lib/circuitBreaker";
import { ProviderDeclinedError } from "./errors";
import { fakeBank } from "./fakeBank";

// All calls to the bank go through this one breaker.
// BANK_* variables are dev/test overrides (tests use short values).
export const bankBreaker = new CircuitBreaker({
  failureRateThreshold: 0.5,
  minimumCalls: 5,
  windowSize: 10,
  openDurationMs: Number(process.env.BANK_BREAKER_OPEN_MS ?? 10_000),
  halfOpenMaxCalls: 2,
  callTimeoutMs: Number(process.env.BANK_TIMEOUT_MS ?? 2000),
  // A decline is the bank answering normally. Only errors and timeouts mean "unhealthy".
  isFailure: (err) => !(err instanceof ProviderDeclinedError),
  onStateChange: (from, to) => {
    if (process.env.NODE_ENV !== "test") console.log(`[bank breaker] ${from} -> ${to}`);
  },
});

export function chargeBank(reference: string, amount: number) {
  return bankBreaker.execute((signal) => fakeBank.charge({ reference, amount }, signal));
}