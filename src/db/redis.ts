import Redis from "ioredis";
import { env } from "../config/env";

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true, // connect on first use, so code that never touches Redis stays quiet
  maxRetriesPerRequest: 1,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

// Failures show up as command errors, which the rate limiter handles. Without a
// listener, ioredis prints "Unhandled error event" on every failed reconnect.
redis.on("error", () => {});

export async function closeRedis(): Promise<void> {
  try {
    if (redis.status === "ready") await redis.quit();
    else redis.disconnect();
  } catch {
    redis.disconnect();
  }
}