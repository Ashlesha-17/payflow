import { pool } from "../src/db/pool";
import {
  createAccount,
  getAccount,
  topUp,
  transfer,
} from "../src/modules/accounts/accounts.service";
import { InsufficientFundsError } from "../src/errors";

afterAll(async () => {
  await pool.end();
});

// balance must always equal sum(CREDIT) - sum(DEBIT) from the ledger
async function ledgerBalance(accountId: string): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END), 0) AS bal
       FROM ledger_entries WHERE account_id = $1`,
    [accountId]
  );
  return Number(rows[0].bal);
}

async function setup(initialPaise: number) {
  const bank = await createAccount("bank", "system");
  const a = await createAccount("user-a");
  const b = await createAccount("user-b");
  if (initialPaise > 0) await topUp(bank.id, a.id, initialPaise);
  return { bank, a, b };
}

describe("transfer", () => {
  it("moves money and writes balanced ledger entries", async () => {
    const { a, b } = await setup(10000);
    await transfer({ fromId: a.id, toId: b.id, amount: 2500 });

    expect((await getAccount(a.id)).balance).toBe(7500);
    expect((await getAccount(b.id)).balance).toBe(2500);
    expect(await ledgerBalance(a.id)).toBe(7500);
    expect(await ledgerBalance(b.id)).toBe(2500);
  });

  it("rejects insufficient funds and leaves balances unchanged", async () => {
    const { a, b } = await setup(1000);
    await expect(
      transfer({ fromId: a.id, toId: b.id, amount: 5000 })
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    expect((await getAccount(a.id)).balance).toBe(1000);
    expect((await getAccount(b.id)).balance).toBe(0);
  });

  it("never double-spends under 100 parallel transfers", async () => {
    const { a, b } = await setup(10000); // 10,000 paise
    // 100 transfers x 200 paise = 20,000 requested, only 10,000 available
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        transfer({ fromId: a.id, toId: b.id, amount: 200 })
      )
    );

    const ok = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.filter((r) => r.status === "rejected");

    expect(ok).toBe(50); // exactly 10,000 / 200
    expect(failed).toHaveLength(50);
    failed.forEach((r) =>
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientFundsError)
    );

    expect((await getAccount(a.id)).balance).toBe(0);
    expect((await getAccount(b.id)).balance).toBe(10000);
    expect(await ledgerBalance(a.id)).toBe(0);
    expect(await ledgerBalance(b.id)).toBe(10000);
  });

  it("does not deadlock on opposite-direction parallel transfers", async () => {
    const { a, b } = await setup(10000);
    await topUp((await createAccount("bank2", "system")).id, b.id, 10000);

    const jobs = [];
    for (let i = 0; i < 50; i++) {
      jobs.push(transfer({ fromId: a.id, toId: b.id, amount: 100 }));
      jobs.push(transfer({ fromId: b.id, toId: a.id, amount: 100 }));
    }
    const results = await Promise.allSettled(jobs);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    // 50 each way cancels out, total money is unchanged
    expect((await getAccount(a.id)).balance).toBe(10000);
    expect((await getAccount(b.id)).balance).toBe(10000);
  });
});