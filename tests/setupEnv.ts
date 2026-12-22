// The rate limiter is off in tests unless a test file switches it on
process.env.RATE_LIMIT_ENABLED = "false";

// A short bank timeout and breaker cool-down keep the circuit breaker tests fast
process.env.BANK_TIMEOUT_MS = "300";
process.env.BANK_BREAKER_OPEN_MS = "300";

export {};