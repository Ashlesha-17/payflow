import {
  BreakerOptions,
  CallTimeoutError,
  CircuitBreaker,
  CircuitOpenError,
} from "../src/lib/circuitBreaker";

const ok = async () => "ok";
const fail = async () => {
  throw new Error("boom");
};

function make(overrides: BreakerOptions = {}) {
  let t = 0;
  const transitions: string[] = [];
  const breaker = new CircuitBreaker({
    failureRateThreshold: 0.5,
    minimumCalls: 4,
    windowSize: 10,
    openDurationMs: 1000,
    halfOpenMaxCalls: 2,
    callTimeoutMs: 100,
    now: () => t,
    onStateChange: (from, to) => transitions.push(`${from}->${to}`),
    ...overrides,
  });
  return {
    breaker,
    transitions,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const swallow = (p: Promise<unknown>) => p.catch(() => {});

// 4 calls with 2 failures = 50% failures, which is enough to open this breaker
async function openIt(breaker: CircuitBreaker) {
  await breaker.execute(ok);
  await breaker.execute(ok);
  await swallow(breaker.execute(fail));
  await swallow(breaker.execute(fail));
}

function deferred<T = string>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("circuit breaker", () => {
  it("stays closed while calls succeed", async () => {
    const { breaker, transitions } = make();
    for (let i = 0; i < 10; i++) expect(await breaker.execute(ok)).toBe("ok");
    expect(breaker.getState()).toBe("CLOSED");
    expect(transitions).toEqual([]);
  });

  it("does not judge the upstream before the minimum number of calls", async () => {
    const { breaker } = make();
    for (let i = 0; i < 3; i++) await swallow(breaker.execute(fail));
    expect(breaker.getState()).toBe("CLOSED"); // 100% failures, but only 3 calls so far
  });

  it("opens when the failure rate reaches the threshold", async () => {
    const { breaker, transitions } = make();
    await openIt(breaker);
    expect(breaker.getState()).toBe("OPEN");
    expect(transitions).toEqual(["CLOSED->OPEN"]);
  });

  it("fails fast without calling the upstream while open", async () => {
    const { breaker, advance } = make();
    await openIt(breaker);
    advance(400);

    const fn = jest.fn(ok);
    const err = await breaker.execute(fn).catch((e) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(err.retryAfterMs).toBe(600); // 1000 ms cool-down minus the 400 ms that passed
    expect(err.statusCode).toBe(503);
    expect(fn).not.toHaveBeenCalled();
  });

  it("moves to half-open after the cool-down and closes after enough successful trials", async () => {
    const { breaker, transitions, advance } = make();
    await openIt(breaker);

    advance(1000);
    expect(breaker.getState()).toBe("HALF_OPEN");

    await breaker.execute(ok);
    expect(breaker.getState()).toBe("HALF_OPEN"); // needs 2 successful trials
    await breaker.execute(ok);
    expect(breaker.getState()).toBe("CLOSED");

    expect(transitions).toEqual(["CLOSED->OPEN", "OPEN->HALF_OPEN", "HALF_OPEN->CLOSED"]);
  });

  it("re-opens on a failed trial call and restarts the cool-down", async () => {
    const { breaker, advance } = make();
    await openIt(breaker);
    advance(1000);

    await swallow(breaker.execute(fail)); // trial fails
    expect(breaker.getState()).toBe("OPEN");

    advance(500);
    const err = await breaker.execute(ok).catch((e) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(err.retryAfterMs).toBe(500); // the cool-down started again from zero

    advance(500);
    expect(breaker.getState()).toBe("HALF_OPEN");
  });

  it("limits the number of trial calls running at once in half-open", async () => {
    const { breaker, advance } = make();
    await openIt(breaker);
    advance(1000);

    const gate1 = deferred();
    const gate2 = deferred();
    const trial1 = breaker.execute(() => gate1.promise);
    const trial2 = breaker.execute(() => gate2.promise);

    // both trial slots are busy, so a third call is turned away
    await expect(breaker.execute(ok)).rejects.toBeInstanceOf(CircuitOpenError);

    gate1.resolve("a");
    gate2.resolve("b");
    await Promise.all([trial1, trial2]);
    expect(breaker.getState()).toBe("CLOSED");
  });

  it("treats a slow call as a failure and aborts it", async () => {
    const { breaker } = make({ callTimeoutMs: 20 });
    let seenSignal: AbortSignal | undefined;

    const slow = (signal: AbortSignal) => {
      seenSignal = signal;
      return new Promise<string>((resolve) => setTimeout(() => resolve("late"), 100));
    };

    await expect(breaker.execute(slow)).rejects.toBeInstanceOf(CallTimeoutError);
    expect(seenSignal?.aborted).toBe(true);
    expect(breaker.snapshot()).toMatchObject({ windowCalls: 1, failureRate: 1 });
  });

  it("does not count errors that isFailure says are not upstream failures", async () => {
    const { breaker } = make({ isFailure: (err) => !(err instanceof RangeError) });
    const declined = async () => {
      throw new RangeError("declined by the bank");
    };

    for (let i = 0; i < 8; i++) {
      await expect(breaker.execute(declined)).rejects.toBeInstanceOf(RangeError);
    }
    expect(breaker.getState()).toBe("CLOSED");
    expect(breaker.snapshot().failureRate).toBe(0);
  });

  it("only looks at the most recent calls (rolling window)", async () => {
    const { breaker } = make({ windowSize: 4 });
    await swallow(breaker.execute(fail));
    await breaker.execute(ok);
    await breaker.execute(ok);
    await breaker.execute(ok); // window: fail, ok, ok, ok = 25%
    expect(breaker.getState()).toBe("CLOSED");

    await swallow(breaker.execute(fail)); // the old failure rolls out: ok, ok, ok, fail = 25%
    expect(breaker.getState()).toBe("CLOSED");

    await swallow(breaker.execute(fail)); // ok, ok, fail, fail = 50%
    expect(breaker.getState()).toBe("OPEN");
  });
});