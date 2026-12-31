import request from "supertest";
import { app } from "../src/app";
import { pool } from "../src/db/pool";
import { startReconciliationScheduler } from "../src/modules/reconciliation/scheduler";
import { as, makeKey } from "./helpers";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterAll(async () => {
  await pool.end();
});

describe("reconciliation scheduler", () => {
  it("runs repeatedly, and stops when told to", async () => {
    let calls = 0;
    const stop = startReconciliationScheduler({
      intervalMs: 20,
      run: async () => {
        calls++;
      },
    });

    await sleep(200);
    stop();
    expect(calls).toBeGreaterThanOrEqual(3);

    const atStop = calls;
    await sleep(100);
    expect(calls).toBe(atStop); // nothing runs after stop
  });

  it("never starts a run while the previous one is still going", async () => {
    let running = 0;
    let maxRunning = 0;
    let calls = 0;
    const stop = startReconciliationScheduler({
      intervalMs: 10,
      run: async () => {
        running++;
        calls++;
        maxRunning = Math.max(maxRunning, running);
        await sleep(60); // much longer than the interval
        running--;
      },
    });

    await sleep(300);
    stop();
    await sleep(80);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(maxRunning).toBe(1);
  });

  it("keeps running after a failed run", async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const stop = startReconciliationScheduler({
      intervalMs: 20,
      onError: (err) => errors.push(err),
      run: async () => {
        calls++;
        if (calls === 1) throw new Error("first run fails");
      },
    });

    await sleep(200);
    stop();
    expect(errors).toHaveLength(1);
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});

describe("reconciliation status endpoints", () => {
  it("shows the scheduler and last run to admins only", async () => {
    const admin = as((await makeKey("admin")).apiKey);
    const merchant = as((await makeKey("merchant")).apiKey);

    const res = await admin.get("/reconciliation/status");
    expect(res.status).toBe(200);
    expect(res.body.scheduler).toMatchObject({ enabled: false });
    expect(res.body).toHaveProperty("lastRun");

    expect((await merchant.get("/reconciliation/status")).status).toBe(403);
    expect((await merchant.post("/reconciliation/run").send({})).status).toBe(403);
    expect((await request(app).get("/reconciliation/status")).status).toBe(401);
  });
});