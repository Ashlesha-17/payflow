import { pool } from "../src/db/pool";
import { as, makeKey } from "./helpers";

let admin: ReturnType<typeof as>;
let merchantA: ReturnType<typeof as>;
let merchantB: ReturnType<typeof as>;

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  merchantA = as((await makeKey("merchant")).apiKey);
  merchantB = as((await makeKey("merchant")).apiKey);
});

afterAll(async () => {
  await pool.end();
});

async function setup() {
  const bank = (await admin.post("/accounts").send({ ownerRef: "bank", type: "system" })).body;
  const a = (await admin.post("/accounts").send({ ownerRef: "a" })).body;
  const b = (await admin.post("/accounts").send({ ownerRef: "b" })).body;
  await admin.post(`/accounts/${a.id}/topup`).send({ bankAccountId: bank.id, amount: 10000 });
  return { bank, a, b };
}

async function sendMany(fromId: string, toId: string, count: number, amount: number) {
  for (let i = 0; i < count; i++) {
    const res = await admin.post("/transfers").send({ fromId, toId, amount });
    expect(res.status).toBe(201);
  }
}

describe("transaction history", () => {
  it("walks all pages newest-first with no gaps or duplicates", async () => {
    const { a, b } = await setup();
    await sendMany(a.id, b.id, 5, 100); // a has 1 top-up + 5 transfers = 6 entries

    const seen: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string =
        `/accounts/${a.id}/transactions?limit=2` + (cursor ? `&cursor=${cursor}` : "");
      const res = await admin.get(url);
      expect(res.status).toBe(200);
      seen.push(...res.body.items);
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(6);
    expect(new Set(seen.map((i) => i.entryId)).size).toBe(6);

    for (let i = 1; i < seen.length; i++) {
      expect(BigInt(seen[i - 1].entryId) > BigInt(seen[i].entryId)).toBe(true);
    }

    // newest: an outgoing transfer to b; oldest: the top-up
    expect(seen[0]).toMatchObject({
      type: "transfer",
      direction: "DEBIT",
      amount: -100,
      counterpartyAccountId: b.id,
    });
    expect(seen[5]).toMatchObject({ type: "topup", direction: "CREDIT", amount: 10000 });

    // the signed amounts add up to the account balance
    const total = seen.reduce((sum, i) => sum + i.amount, 0);
    const balance = (await admin.get(`/accounts/${a.id}`)).body.balance;
    expect(total).toBe(balance);
    expect(total).toBe(9500);
  });

  it("stays stable when new transactions arrive between page requests", async () => {
    const { a, b } = await setup();
    await sendMany(a.id, b.id, 5, 100);

    const first = await admin.get(`/accounts/${a.id}/transactions?limit=2`);
    expect(first.body.items).toHaveLength(2);

    await sendMany(a.id, b.id, 1, 100); // a new entry lands after page 1 was served

    const second = await admin.get(
      `/accounts/${a.id}/transactions?limit=100&cursor=${first.body.nextCursor}`
    );
    const firstIds = new Set(first.body.items.map((i: any) => i.entryId));
    const newestSeen = BigInt(first.body.items[0].entryId);

    expect(second.body.items).toHaveLength(4); // 6 original entries - 2 already served
    expect(second.body.items.every((i: any) => !firstIds.has(i.entryId))).toBe(true);
    expect(second.body.items.every((i: any) => BigInt(i.entryId) < newestSeen)).toBe(true);
    expect(second.body.nextCursor).toBeNull();
  });

  it("enforces ownership: merchants see only their own account history", async () => {
    const mine = (await merchantA.post("/accounts").send({ ownerRef: "w" })).body;

    const own = await merchantA.get(`/accounts/${mine.id}/transactions`);
    expect(own.status).toBe(200);
    expect(own.body).toEqual({ items: [], nextCursor: null });

    expect((await merchantB.get(`/accounts/${mine.id}/transactions`)).status).toBe(404);
    expect((await admin.get(`/accounts/${mine.id}/transactions`)).status).toBe(200);
  });

  it("rejects an invalid cursor and out-of-range limits with 400", async () => {
    const { a } = await setup();
    const base = `/accounts/${a.id}/transactions`;
    expect((await admin.get(`${base}?cursor=not-a-cursor`)).status).toBe(400);
    expect((await admin.get(`${base}?limit=0`)).status).toBe(400);
    expect((await admin.get(`${base}?limit=101`)).status).toBe(400);
    expect((await admin.get(`${base}?limit=abc`)).status).toBe(400);
  });
});