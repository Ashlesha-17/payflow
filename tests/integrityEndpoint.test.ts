import request from "supertest";
import { app } from "../src/app";
import { pool } from "../src/db/pool";
import { as, makeKey } from "./helpers";

let admin: ReturnType<typeof as>;
let merchant: ReturnType<typeof as>;

beforeAll(async () => {
  admin = as((await makeKey("admin")).apiKey);
  merchant = as((await makeKey("merchant")).apiKey);
});

afterAll(async () => {
  await pool.end();
});

describe("GET /reconciliation/integrity", () => {
  it("returns the full report to an admin", async () => {
    const res = await admin.get("/reconciliation/integrity");

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.summary.failed).toBe(0);
    expect(res.body.checks).toHaveLength(9);
    expect(res.body.checks.map((c: { name: string }) => c.name)).toEqual(
      expect.arrayContaining([
        "balances_match_ledger",
        "transactions_balance",
        "system_sums_to_zero",
        "escrow_matches_authorized_payments",
      ])
    );
    expect(typeof res.body.durationMs).toBe("number");
    expect(Number.isNaN(Date.parse(res.body.checkedAt))).toBe(false);
  });

  it("is available to admins only", async () => {
    expect((await merchant.get("/reconciliation/integrity")).status).toBe(403);
    expect((await request(app).get("/reconciliation/integrity")).status).toBe(401);
  });
});