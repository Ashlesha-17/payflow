import { randomUUID } from "crypto";
import express from "express";
import request from "supertest";
import { app } from "../src/app";
import { pool } from "../src/db/pool";
import { rateLimit } from "../src/middleware/rateLimit";
import { takeTokens } from "../src/modules/ratelimit/tokenBucket";
import { as, makeKey } from "./helpers";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(() => {
  process.env.RATE_LIMIT_ENABLED = "true";
});

afterAll(async () => {
  process.env.RATE_LIMIT_ENABLED = "false";
  await pool.end();
});

describe("token bucket (Redis)", () => {
  it("allows a burst up to capacity, then rejects with a retry time", async () => {
    const key = `test:${randomUUID()}`;
    const remaining: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await takeTokens(key, 5, 1);
      expect(r.allowed).toBe(true);
      remaining.push(r.remaining);
    }
    expect(remaining).toEqual([4, 3, 2, 1, 0]);

    const denied = await takeTokens(key, 5, 1);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it("refills over time", async () => {
    const key = `test:${randomUUID()}`;
    await takeTokens(key, 2, 10);
    await takeTokens(key, 2, 10);
    expect((await takeTokens(key, 2, 10)).allowed).toBe(false);

    await sleep(300); // 10 tokens/s, so about 3 tokens, capped at capacity 2
    const r = await takeTokens(key, 2, 10);
    expect(r.allowed).toBe(true);
    expect(r.remaining).toBe(1);
  });

  it("never holds more than its capacity after sitting idle", async () => {
    const key = `test:${randomUUID()}`;
    expect((await takeTokens(key, 3, 20)).remaining).toBe(2);
    await sleep(150); // would refill 3 tokens, but the cap is 3
    const burst = await takeTokens(key, 3, 20, 3);
    expect(burst.allowed).toBe(true);
    expect(burst.remaining).toBe(0);
    expect((await takeTokens(key, 3, 20)).allowed).toBe(false);
  });

  it("charges more tokens for a more expensive request", async () => {
    const key = `test:${randomUUID()}`;
    expect((await takeTokens(key, 10, 1, 4)).remaining).toBe(6);
    expect((await takeTokens(key, 10, 1, 4)).remaining).toBe(2);
    const denied = await takeTokens(key, 10, 1, 4);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });

  it("is atomic: 100 parallel requests get exactly 20 tokens", async () => {
    const key = `test:${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 100 }, () => takeTokens(key, 20, 0.001))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it("keeps a separate bucket per key", async () => {
    const a = `test:${randomUUID()}`;
    const b = `test:${randomUUID()}`;
    expect((await takeTokens(a, 1, 0.001)).allowed).toBe(true);
    expect((await takeTokens(a, 1, 0.001)).allowed).toBe(false);
    expect((await takeTokens(b, 1, 0.001)).allowed).toBe(true);
  });
});

// A tiny Express app, so the limiter can be tested with small numbers
function miniApp(overrides: Partial<Parameters<typeof rateLimit>[0]> = {}) {
  const mini = express();
  mini.use((req, res, next) => {
    res.locals.auth = { keyId: req.header("x-test-key") };
    next();
  });
  mini.use(
    rateLimit({
      name: `test-${randomUUID()}`,
      capacity: 3,
      refillPerSec: 0.5,
      key: (_req, res) => res.locals.auth.keyId,
      ...overrides,
    })
  );
  mini.get("/ping", (_req, res) => {
    res.json({ ok: true });
  });
  return mini;
}

describe("rate limit middleware", () => {
  it("returns 429 with Retry-After once the bucket is empty", async () => {
    const mini = miniApp();
    for (const expected of ["2", "1", "0"]) {
      const res = await request(mini).get("/ping").set("x-test-key", "k1");
      expect(res.status).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBe("3");
      expect(res.headers["x-ratelimit-remaining"]).toBe(expected);
    }

    const blocked = await request(mini).get("/ping").set("x-test-key", "k1");
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(2);
  });

  it("limits each API key separately", async () => {
    const mini = miniApp();
    for (let i = 0; i < 3; i++) await request(mini).get("/ping").set("x-test-key", "noisy");
    expect((await request(mini).get("/ping").set("x-test-key", "noisy")).status).toBe(429);
    expect((await request(mini).get("/ping").set("x-test-key", "quiet")).status).toBe(200);
  });

  it("charges the cost function's weight per request", async () => {
    const mini = miniApp({ refillPerSec: 0.001, cost: () => 2 });
    const first = await request(mini).get("/ping").set("x-test-key", "k");
    expect(first.status).toBe(200);
    expect(first.headers["x-ratelimit-remaining"]).toBe("1");
    expect((await request(mini).get("/ping").set("x-test-key", "k")).status).toBe(429);
  });

  it("fails open when the limiter backend is down", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const mini = miniApp({
      take: async () => {
        throw new Error("redis down");
      },
    });
    const res = await request(mini).get("/ping").set("x-test-key", "k");
    expect(res.status).toBe(200);
    spy.mockRestore();
  });
});

describe("rate limiting in the real API", () => {
  it("adds rate limit headers to authenticated responses only", async () => {
    const api = as((await makeKey("admin")).apiKey);
    const res = await api.get(`/accounts/${randomUUID()}`);
    expect(res.status).toBe(404);
    expect(Number(res.headers["x-ratelimit-limit"])).toBeGreaterThan(0);
    expect(res.headers["x-ratelimit-remaining"]).toBeDefined();

    // no API key: rejected before the limiter runs
    const anonymous = await request(app).get(`/accounts/${randomUUID()}`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers["x-ratelimit-limit"]).toBeUndefined();
  });
});