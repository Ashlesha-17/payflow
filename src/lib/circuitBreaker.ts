import { AppError } from "../errors";

export type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

// Thrown instead of calling the upstream service while the breaker is open
export class CircuitOpenError extends AppError {
  constructor(public retryAfterMs: number) {
    super("The upstream service is temporarily disabled (circuit open)", 503, "CIRCUIT_OPEN");
  }
}

// The call took too long. The upstream may still have processed it: the outcome is unknown.
export class CallTimeoutError extends AppError {
  constructor(timeoutMs: number) {
    super(`The upstream call timed out after ${timeoutMs} ms`, 504, "UPSTREAM_TIMEOUT");
  }
}

export interface BreakerOptions {
  failureRateThreshold?: number; // 0..1: open when this share of recent calls failed
  minimumCalls?: number; // do not judge until at least this many calls are in the window
  windowSize?: number; // how many recent calls to remember
  openDurationMs?: number; // how long to stay open before trying again
  halfOpenMaxCalls?: number; // trial calls allowed in half-open; all must succeed to close
  callTimeoutMs?: number; // a call slower than this counts as a failure
  isFailure?: (err: unknown) => boolean; // which errors mean "upstream is unhealthy"
  now?: () => number; // replaceable clock, so tests do not have to wait
  onStateChange?: (from: BreakerState, to: BreakerState) => void;
}

export class CircuitBreaker {
  private state: BreakerState = "CLOSED";
  private outcomes: boolean[] = []; // recent results, true = failure
  private openedAt = 0;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;

  private readonly failureRateThreshold: number;
  private readonly minimumCalls: number;
  private readonly windowSize: number;
  private readonly openDurationMs: number;
  private readonly halfOpenMaxCalls: number;
  private readonly callTimeoutMs: number;
  private readonly isFailure: (err: unknown) => boolean;
  private readonly now: () => number;
  private readonly onStateChange?: (from: BreakerState, to: BreakerState) => void;

  constructor(options: BreakerOptions = {}) {
    this.failureRateThreshold = options.failureRateThreshold ?? 0.5;
    this.minimumCalls = options.minimumCalls ?? 5;
    this.windowSize = options.windowSize ?? 10;
    this.openDurationMs = options.openDurationMs ?? 10_000;
    this.halfOpenMaxCalls = options.halfOpenMaxCalls ?? 2;
    this.callTimeoutMs = options.callTimeoutMs ?? 2000;
    this.isFailure = options.isFailure ?? (() => true);
    this.now = options.now ?? Date.now;
    this.onStateChange = options.onStateChange;
  }

  getState(): BreakerState {
    this.promoteIfCooledDown();
    return this.state;
  }

  snapshot() {
    const state = this.getState();
    const failures = this.outcomes.filter(Boolean).length;
    return {
      state,
      windowCalls: this.outcomes.length,
      failureRate: this.outcomes.length ? failures / this.outcomes.length : 0,
      retryAfterMs: state === "OPEN" ? this.retryAfterMs() : 0,
    };
  }

  // Back to a fresh, closed breaker (used by tests and the demo reset)
  reset(): void {
    this.state = "CLOSED";
    this.outcomes = [];
    this.openedAt = 0;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
  }

  async execute<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.promoteIfCooledDown();

    if (this.state === "OPEN") throw new CircuitOpenError(this.retryAfterMs());

    const trial = this.state === "HALF_OPEN";
    if (trial) {
      // only a few trial calls may test the upstream at once
      if (this.halfOpenInFlight + this.halfOpenSuccesses >= this.halfOpenMaxCalls) {
        throw new CircuitOpenError(1000);
      }
      this.halfOpenInFlight++;
    }

    let result: T;
    try {
      result = await this.callWithTimeout(fn);
    } catch (err) {
      if (this.isFailure(err)) this.recordFailure(trial);
      else this.recordSuccess(trial); // the upstream answered, so it is healthy
      throw err;
    }
    this.recordSuccess(trial);
    return result;
  }

  private callWithTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CallTimeoutError(this.callTimeoutMs));
      }, this.callTimeoutMs);
    });

    // Promise.resolve().then(...) also turns a synchronous throw in fn into a rejection
    const call = Promise.resolve().then(() => fn(controller.signal));
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  }

  private recordSuccess(trial: boolean): void {
    if (trial) {
      this.halfOpenInFlight--;
      if (this.state !== "HALF_OPEN") return; // another trial already re-opened the breaker
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.halfOpenMaxCalls) this.transition("CLOSED");
      return;
    }
    if (this.state === "CLOSED") this.pushOutcome(false);
  }

  private recordFailure(trial: boolean): void {
    if (trial) {
      this.halfOpenInFlight--;
      if (this.state === "HALF_OPEN") this.transition("OPEN"); // one bad trial is enough
      return;
    }
    if (this.state !== "CLOSED") return; // a slow call that finished after the breaker moved on

    this.pushOutcome(true);
    const failures = this.outcomes.filter(Boolean).length;
    if (
      this.outcomes.length >= this.minimumCalls &&
      failures / this.outcomes.length >= this.failureRateThreshold
    ) {
      this.transition("OPEN");
    }
  }

  private pushOutcome(failed: boolean): void {
    this.outcomes.push(failed);
    if (this.outcomes.length > this.windowSize) this.outcomes.shift();
  }

  private promoteIfCooledDown(): void {
    if (this.state === "OPEN" && this.now() - this.openedAt >= this.openDurationMs) {
      this.transition("HALF_OPEN");
    }
  }

  private retryAfterMs(): number {
    return Math.max(0, this.openDurationMs - (this.now() - this.openedAt));
  }

  private transition(to: BreakerState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    if (to === "OPEN") this.openedAt = this.now();
    if (to === "HALF_OPEN") this.halfOpenSuccesses = 0;
    if (to === "CLOSED") this.outcomes = [];
    this.onStateChange?.(from, to);
  }
}