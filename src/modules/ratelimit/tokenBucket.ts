import { redis } from "../../db/redis";

// Runs atomically inside Redis. KEYS[1] = bucket key
// ARGV: capacity, refill tokens per second, cost
// Returns { allowed (1/0), whole tokens remaining, retryAfterMs }
const LUA = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(capacity, tokens + elapsed * refill)

local allowed = 0
local retryAfterMs = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retryAfterMs = math.ceil((cost - tokens) / refill * 1000)
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
-- idle buckets expire once they would be full again, so Redis does not fill up
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refill * 1000) + 1000)

return { allowed, math.floor(tokens), retryAfterMs }
`;

interface TakeTokenCommand {
  takeToken(
    key: string,
    capacity: number,
    refillPerSec: number,
    cost: number
  ): Promise<[number, number, number]>;
}

redis.defineCommand("takeToken", { numberOfKeys: 1, lua: LUA });
const bucket = redis as unknown as TakeTokenCommand;

export interface TakeResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

// Never wait long on Redis: a slow limiter must not slow down the whole API
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("rate limiter timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function takeTokens(
  key: string,
  capacity: number,
  refillPerSec: number,
  cost = 1
): Promise<TakeResult> {
  const [allowed, remaining, retryAfterMs] = await withTimeout(
    bucket.takeToken(key, capacity, refillPerSec, cost),
    250
  );
  return { allowed: allowed === 1, remaining, retryAfterMs };
}