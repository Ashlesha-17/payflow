import { ProviderDeclinedError, ProviderUnavailableError } from "../src/modules/provider/errors";
import { FakeBank } from "../src/modules/provider/fakeBank";

function makeBank() {
  const bank = new FakeBank();
  bank.configure({ latencyMs: 5 });
  return bank;
}

describe("fake bank", () => {
  it("approves a charge and returns a provider reference", async () => {
    const bank = makeBank();
    const result = await bank.charge({ reference: "r1", amount: 1000 });
    expect(result.providerRef).toMatch(/^bank_/);
    expect(bank.lookup("r1")).toMatchObject({ status: "succeeded", amount: 1000 });
  });

  it("is idempotent per reference: the same reference is processed once", async () => {
    const bank = makeBank();
    const first = await bank.charge({ reference: "same", amount: 500 });
    const second = await bank.charge({ reference: "same", amount: 500 });
    expect(second.providerRef).toBe(first.providerRef);
    expect(bank.processedCount).toBe(1);
    expect(bank.callCount).toBe(2);
  });

  it("declines when declineRate is 1, and remembers the decision", async () => {
    const bank = makeBank();
    bank.configure({ declineRate: 1 });
    await expect(bank.charge({ reference: "d1", amount: 500 })).rejects.toBeInstanceOf(
      ProviderDeclinedError
    );
    expect(bank.lookup("d1")).toMatchObject({ status: "declined" });

    // even after the bank "calms down", the same reference stays declined
    bank.configure({ declineRate: 0 });
    await expect(bank.charge({ reference: "d1", amount: 500 })).rejects.toBeInstanceOf(
      ProviderDeclinedError
    );
  });

  it("fails with a server error and records nothing when errorRate is 1", async () => {
    const bank = makeBank();
    bank.configure({ errorRate: 1 });
    await expect(bank.charge({ reference: "e1", amount: 500 })).rejects.toBeInstanceOf(
      ProviderUnavailableError
    );
    expect(bank.lookup("e1")).toBeNull();
    expect(bank.processedCount).toBe(0);

    // nothing was processed, so retrying the same reference later works
    bank.configure({ errorRate: 0 });
    await expect(bank.charge({ reference: "e1", amount: 500 })).resolves.toBeDefined();
  });

  it("refuses immediately when the bank is down", async () => {
    const bank = new FakeBank();
    bank.configure({ down: true, latencyMs: 200 });
    const started = Date.now();
    await expect(bank.charge({ reference: "x", amount: 100 })).rejects.toBeInstanceOf(
      ProviderUnavailableError
    );
    expect(Date.now() - started).toBeLessThan(100); // it did not wait for the 200 ms delay
    expect(bank.processedCount).toBe(0);
  });

  it("can complete a charge after the caller has given up (outcome unknown)", async () => {
    const bank = new FakeBank();
    bank.configure({ latencyMs: 80 });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20); // the caller stops waiting after 20 ms

    await expect(
      bank.charge({ reference: "slow", amount: 700 }, controller.signal)
    ).rejects.toThrow("aborted");

    // ...but the bank did take the money
    expect(bank.lookup("slow")).toMatchObject({ status: "succeeded", amount: 700 });
  });
});