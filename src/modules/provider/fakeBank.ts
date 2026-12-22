import { randomUUID } from "crypto";
import { ProviderDeclinedError, ProviderUnavailableError } from "./errors";

export interface ChaosConfig {
  latencyMs: number; // how long every call takes to answer
  declineRate: number; // 0..1: share of new charges the bank refuses
  errorRate: number; // 0..1: share of calls that fail with a server error
  down: boolean; // true: refuses every call immediately
}

const DEFAULT_CHAOS: ChaosConfig = { latencyMs: 20, declineRate: 0, errorRate: 0, down: false };

export type BankRecord =
  | { status: "succeeded"; providerRef: string; amount: number }
  | { status: "declined"; amount: number };

export class FakeBank {
  private chaos: ChaosConfig = { ...DEFAULT_CHAOS };
  private records = new Map<string, BankRecord>(); // what the bank has processed, by reference
  callCount = 0; // every call that reached the bank, including failed ones

  configure(partial: Partial<ChaosConfig>): ChaosConfig {
    const defined = Object.fromEntries(
      Object.entries(partial).filter(([, value]) => value !== undefined)
    );
    this.chaos = { ...this.chaos, ...defined };
    return this.getChaos();
  }

  getChaos(): ChaosConfig {
    return { ...this.chaos };
  }

  reset(): void {
    this.chaos = { ...DEFAULT_CHAOS };
    this.records.clear();
    this.callCount = 0;
  }

  // Number of distinct charges the bank actually processed
  get processedCount(): number {
    return this.records.size;
  }

  // "What really happened to this reference?" Used later to settle unknown outcomes.
  lookup(reference: string): BankRecord | null {
    return this.records.get(reference) ?? null;
  }

  async charge(
    request: { reference: string; amount: number },
    signal?: AbortSignal
  ): Promise<{ providerRef: string }> {
    this.callCount++;
    const { latencyMs, declineRate, errorRate, down } = this.chaos;

    if (down) throw new ProviderUnavailableError("The bank is down");

    let record = this.records.get(request.reference);
    if (!record) {
      const roll = Math.random();

      if (roll < errorRate) {
        // a server error: the request was NOT processed, so nothing is remembered
        await this.sleep(latencyMs, signal);
        throw new ProviderUnavailableError("The bank returned an internal error");
      }

      record =
        roll < errorRate + declineRate
          ? { status: "declined", amount: request.amount }
          : {
              status: "succeeded",
              providerRef: `bank_${randomUUID().slice(0, 12)}`,
              amount: request.amount,
            };
      // The bank has processed the request the moment it arrives. If the caller
      // stops waiting (timeout), the charge has still happened.
      this.records.set(request.reference, record);
    }

    await this.sleep(latencyMs, signal);

    if (record.status === "declined") {
      throw new ProviderDeclinedError("The bank declined the transaction");
    }
    return { providerRef: record.providerRef };
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("request aborted"));

      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("request aborted"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// One shared bank for the whole app
export const fakeBank = new FakeBank();