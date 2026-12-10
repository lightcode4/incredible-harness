import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentRunResult } from "../agent/types.ts";

export interface TestCaseResult {
  suite: string;
  name: string;
  status: "pass" | "fail" | "skip";
  durationMs: number;
  error?: string;
}

export interface TestRunSummary {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  durationMs: number;
  results: TestCaseResult[];
}

interface RegisteredTest {
  suite: string;
  name: string;
  fn: () => Promise<void> | void;
  skip: boolean;
  /** Per-test timeout override in ms (falls back to the runner-wide limit). */
  timeoutMs?: number;
  beforeEach: Array<() => Promise<void> | void>;
  afterEach: Array<() => Promise<void> | void>;
}

/**
 * Lightweight, zero-dependency software testing harness with suites, lifecycle hooks,
 * fixtures, spies, and expressive assertions.
 */
export class TestHarness {
  private readonly tests: RegisteredTest[] = [];
  /**
   * Per-test wall-clock limit. A test that exceeds it fails (by name) instead of
   * hanging the whole run forever — critical in CI, where a single leaked child
   * process or socket would otherwise block the runner until the job cap.
   * Override with TEST_TIMEOUT_MS (e.g. 0 to disable).
   */
  private readonly timeoutMs: number = (() => {
    const raw = process.env.TEST_TIMEOUT_MS;
    if (raw === undefined) return 120_000;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 120_000;
  })();
  private currentSuite = "default";
  private suiteBeforeEach: Array<() => Promise<void> | void> = [];
  private suiteAfterEach: Array<() => Promise<void> | void> = [];

  describe = (name: string, fn: () => void): void => {
    const prevSuite = this.currentSuite;
    const prevBefore = this.suiteBeforeEach;
    const prevAfter = this.suiteAfterEach;

    this.currentSuite = prevSuite === "default" ? name : `${prevSuite} > ${name}`;
    this.suiteBeforeEach = [...prevBefore];
    this.suiteAfterEach = [...prevAfter];

    try {
      fn();
    } finally {
      this.currentSuite = prevSuite;
      this.suiteBeforeEach = prevBefore;
      this.suiteAfterEach = prevAfter;
    }
  };

  beforeEach = (fn: () => Promise<void> | void): void => {
    this.suiteBeforeEach.push(fn);
  };

  afterEach = (fn: () => Promise<void> | void): void => {
    this.suiteAfterEach.push(fn);
  };

  test = (name: string, fn: () => Promise<void> | void, timeoutMs?: number): void => {
    this.tests.push({
      suite: this.currentSuite,
      name,
      fn,
      skip: false,
      timeoutMs,
      beforeEach: [...this.suiteBeforeEach],
      afterEach: [...this.suiteAfterEach],
    });
  };

  skip = (name: string, fn: () => Promise<void> | void): void => {
    this.tests.push({
      suite: this.currentSuite,
      name,
      fn,
      skip: true,
      timeoutMs: undefined,
      beforeEach: [],
      afterEach: [],
    });
  };

  async run(options?: { filter?: string; quiet?: boolean }): Promise<TestRunSummary> {
    const startedAt = Date.now();
    const results: TestCaseResult[] = [];
    let passed = 0;
    let failed = 0;
    let skipped = 0;

    for (const t of this.tests) {
      const fullName = `${t.suite} > ${t.name}`;
      if (options?.filter && !fullName.toLowerCase().includes(options.filter.toLowerCase())) {
        continue;
      }

      if (t.skip) {
        skipped++;
        results.push({ suite: t.suite, name: t.name, status: "skip", durationMs: 0 });
        if (!options?.quiet) console.log(`  [SKIP] ${fullName}`);
        continue;
      }

      const tStart = Date.now();
      try {
        for (const hook of t.beforeEach) await hook();
        try {
          const limit = t.timeoutMs ?? this.timeoutMs;
          await runWithTimeout(t.fn, limit);
        } finally {
          for (const hook of [...t.afterEach].reverse()) await hook();
        }
        passed++;
        const durationMs = Date.now() - tStart;
        results.push({ suite: t.suite, name: t.name, status: "pass", durationMs });
        if (!options?.quiet) console.log(`  [PASS] ${fullName} (${durationMs}ms)`);
      } catch (err) {
        failed++;
        const durationMs = Date.now() - tStart;
        const message = err instanceof Error ? err.stack ?? err.message : String(err);
        results.push({
          suite: t.suite,
          name: t.name,
          status: "fail",
          durationMs,
          error: message,
        });
        if (!options?.quiet) {
          console.error(`  [FAIL] ${fullName} (${durationMs}ms)\n         ${message}`);
        }
      }
    }

    const summary: TestRunSummary = {
      passed,
      failed,
      skipped,
      total: passed + failed + skipped,
      durationMs: Date.now() - startedAt,
      results,
    };

    if (!options?.quiet) {
      console.log(
        `\nTests: ${passed} passed, ${failed} failed, ${skipped} skipped (${summary.total} total) in ${summary.durationMs}ms`,
      );
    }

    return summary;
  }
}

export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

/**
 * Runs a test function under a wall-clock limit. On timeout the returned promise
 * rejects so the harness records a normal failure; the (possibly hung) test
 * promise is abandoned rather than awaited. `ms <= 0` disables the limit.
 */
function runWithTimeout(fn: () => Promise<void> | void, ms: number): Promise<void> {
  if (!ms || ms <= 0) return Promise.resolve().then(fn);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new AssertionError(
          `Test timed out after ${ms}ms (possible hang — leaked child process, socket, or server; set TEST_TIMEOUT_MS to adjust)`,
        ),
      );
    }, ms);
    // Don't let the timer itself keep the event loop alive.
    (timer as { unref?: () => void }).unref?.();
    Promise.resolve()
      .then(fn)
      .then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

function makeMatchers<T>(actual: T, negated: boolean) {
  const check = (cond: boolean, msg: string): void => {
    const pass = negated ? !cond : cond;
    if (!pass) {
      throw new AssertionError(negated ? `Expected NOT: ${msg}` : msg);
    }
  };

  return {
    toBe(expected: T) {
      check(
        Object.is(actual, expected),
        `Expected ${JSON.stringify(actual)} to be ${JSON.stringify(expected)}`,
      );
    },
    toEqual(expected: unknown) {
      check(
        isDeepStrictEqual(actual, expected),
        `Expected ${JSON.stringify(actual)} to deep-equal ${JSON.stringify(expected)}`,
      );
    },
    toBeTruthy() {
      check(Boolean(actual), `Expected ${JSON.stringify(actual)} to be truthy`);
    },
    toBeFalsy() {
      check(!actual, `Expected ${JSON.stringify(actual)} to be falsy`);
    },
    toContain(item: unknown) {
      const ok =
        typeof actual === "string"
          ? actual.includes(String(item))
          : Array.isArray(actual)
            ? actual.includes(item)
            : false;
      check(ok, `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(item)}`);
    },
    toMatch(pattern: RegExp | string) {
      const regex = typeof pattern === "string" ? new RegExp(pattern) : pattern;
      check(
        typeof actual === "string" && regex.test(actual),
        `Expected ${JSON.stringify(actual)} to match ${regex}`,
      );
    },
    toHaveLength(expected: number) {
      const len = (actual as { length?: number })?.length;
      check(len === expected, `Expected length ${expected}, got ${len}`);
    },
    toBeGreaterThan(expected: number) {
      check(
        typeof actual === "number" && actual > expected,
        `Expected ${actual} > ${expected}`,
      );
    },
    toBeLessThan(expected: number) {
      check(
        typeof actual === "number" && actual < expected,
        `Expected ${actual} < ${expected}`,
      );
    },
    toThrow(expectedMsg?: string | RegExp) {
      if (typeof actual !== "function") {
        throw new AssertionError("Expected a function for toThrow()");
      }
      let threw = false;
      let errText = "";
      try {
        (actual as () => unknown)();
      } catch (err) {
        threw = true;
        errText = err instanceof Error ? err.message : String(err);
      }
      if (!expectedMsg) {
        check(threw, "Expected function to throw");
        return;
      }
      const matches =
        typeof expectedMsg === "string"
          ? errText.includes(expectedMsg)
          : expectedMsg.test(errText);
      check(threw && matches, `Expected throw matching ${expectedMsg}, got "${errText}"`);
    },
    async toReject(expectedMsg?: string | RegExp) {
      let rejected = false;
      let errText = "";
      try {
        await (actual as Promise<unknown>);
      } catch (err) {
        rejected = true;
        errText = err instanceof Error ? err.message : String(err);
      }
      if (!expectedMsg) {
        check(rejected, "Expected promise to reject");
        return;
      }
      const matches =
        typeof expectedMsg === "string"
          ? errText.includes(expectedMsg)
          : expectedMsg.test(errText);
      check(rejected && matches, `Expected rejection matching ${expectedMsg}, got "${errText}"`);
    },
  };
}

export function expect<T>(actual: T) {
  return {
    ...makeMatchers(actual, false),
    not: makeMatchers(actual, true),
  };
}

export interface Spy<TArgs extends unknown[] = unknown[], TReturn = unknown> {
  (...args: TArgs): TReturn;
  calls: TArgs[];
  results: TReturn[];
  mockReturnValue(value: TReturn): Spy<TArgs, TReturn>;
  mockImplementation(impl: (...args: TArgs) => TReturn): Spy<TArgs, TReturn>;
  reset(): void;
}

/** Create a lightweight spy/mock function for unit tests. */
export function createSpy<TArgs extends unknown[] = unknown[], TReturn = unknown>(
  initialImpl?: (...args: TArgs) => TReturn,
): Spy<TArgs, TReturn> {
  let impl: (...args: TArgs) => TReturn =
    initialImpl ?? ((() => undefined) as (...args: TArgs) => TReturn);

  const spy = ((...args: TArgs): TReturn => {
    spy.calls.push(args);
    const res = impl(...args);
    spy.results.push(res);
    return res;
  }) as Spy<TArgs, TReturn>;

  spy.calls = [];
  spy.results = [];
  spy.mockReturnValue = (val: TReturn) => {
    impl = () => val;
    return spy;
  };
  spy.mockImplementation = (nextImpl) => {
    impl = nextImpl;
    return spy;
  };
  spy.reset = () => {
    spy.calls = [];
    spy.results = [];
  };
  return spy;
}

/**
 * Fixture helper that creates an isolated temporary workspace directory,
 * seeds optional files, runs `fn(dir)`, and cleans up automatically.
 */
export async function withTempWorkspace<T>(
  files: Record<string, string>,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "harness-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, relPath);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    return await fn(dir);
  } finally {
    // Best-effort teardown. maxRetries/retryDelay let Node retry
    // EBUSY/EPERM/ENOTEMPTY — on Windows a child process or file watcher spawned
    // by the test can keep the temp dir locked briefly after the body returns.
    // Cleanup runs only after the test's assertions have already passed, so a
    // still-locked temp dir must not turn a green test red: swallow the error
    // (the OS reclaims the temp dir later) rather than failing teardown.
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch(() => {});
  }
}

/** Helper assertion for verifying agent tool-use trajectories in tests. */
export function expectToolCalled(
  result: AgentRunResult,
  toolName: string,
  minCalls = 1,
): void {
  const count = result.toolRecords.filter((r) => r.call.name === toolName).length;
  if (count < minCalls) {
    throw new AssertionError(
      `Expected tool "${toolName}" to be called >= ${minCalls} time(s), got ${count}`,
    );
  }
}
