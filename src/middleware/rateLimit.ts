import type { Request, RequestHandler, Response } from "express";
import { takeTokens, TakeResult } from "../modules/ratelimit/tokenBucket";

export interface RateLimitOptions {
  name: string; // part of the Redis key, so different limiters do not share buckets
  capacity: number;
  refillPerSec: number;
  key: (req: Request, res: Response) => string | undefined; // who is being limited
  cost?: (req: Request) => number;
  take?: (
    key: string,
    capacity: number,
    refillPerSec: number,
    cost: number
  ) => Promise<TakeResult>; // replaceable in tests
}

let lastLog = 0;
function logLimiterFailure(err: unknown) {
  const now = Date.now();
  if (now - lastLog > 30_000) {
    lastLog = now;
    console.error("rate limiter unavailable, allowing requests:", (err as Error).message);
  }
}

export function rateLimit(opts: RateLimitOptions): RequestHandler {
  const take = opts.take ?? takeTokens;

  return async (req, res, next) => {
    if (process.env.RATE_LIMIT_ENABLED === "false") return next();

    const who = opts.key(req, res);
    if (!who) return next();

    let result: TakeResult;
    try {
      result = await take(
        `rl:${opts.name}:${who}`,
        opts.capacity,
        opts.refillPerSec,
        opts.cost ? opts.cost(req) : 1
      );
    } catch (err) {
      // Fail open: if Redis is down, payments keep working. Postgres still keeps
      // the money correct; only the flood protection is temporarily off.
      logLimiterFailure(err);
      return next();
    }

    res.setHeader("X-RateLimit-Limit", String(opts.capacity));
    res.setHeader("X-RateLimit-Remaining", String(result.remaining));

    if (!result.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests. Slow down and retry later.",
          retryAfterSeconds,
        },
      });
    }
    next();
  };
}