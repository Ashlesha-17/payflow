import { CircuitBreaker } from "../../lib/circuitBreaker";
import { ProviderDeclinedError, ProviderUnavailableError } from "./errors";
import { BankRecord, fakeBank } from "./fakeBank";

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

// "What did the bank really do with this reference?"
// It goes through the same breaker, so a sick bank is not hammered with lookups either.
export function lookupBankCharge(reference: string): Promise<BankRecord | null> {
  return bankBreaker.execute(async () => {
    if (fakeBank.getChaos().down) throw new ProviderUnavailableError("The bank is down");
    return fakeBank.lookup(reference);
  });
}