import { AssertionError } from 'node:assert';
import type { Cache } from '@marmeon/cache';
import type { Duration } from '@marmeon/core';
import type { ChildOutcome, CheckResult, JobClass, JobContext, JobResult } from './job.ts';
import { refuseWithoutResult } from './runner.ts';
import { runOnce } from './locks.ts';
import { delaySeconds } from './runner.ts';
import { JobTimeoutError } from './worker.ts';

/** What {@link fakeJobContext} takes; every field has a default (see {@link FakeJobContext}). */
export interface FakeJobContextOptions {
  readonly id?: string;
  readonly name?: string;
  readonly attempt?: number;
  readonly tries?: number;
  readonly queue?: string;
  readonly connection?: string;
}

const OPTION_KEYS: readonly string[] = ['id', 'name', 'attempt', 'tries', 'queue', 'connection'];

type ErrorClass = abstract new (...args: any[]) => Error;

/**
 * The context of a job for a test that calls `handle(payload, job)` on its own — see `docs/fakes.md#testing-a-job-on-its-own`.
 * It records what the job asked for: `released`, `failed` and `discarded` (the first request wins, as with a worker), and
 * asserts on it.
 *
 * Unless given, `id` is a fresh UUID, `name` is `test.job`, `attempt` and `tries` are 1, `queue` is `default` and `connection`
 * is `fake`. `signal` aborts when `timeOut()` is called. `once()` keeps its markers in the context, so it runs `fn` once per key
 * in one context.
 */
export class FakeJobContext implements JobContext {
  readonly id: string;
  readonly name: string;
  readonly attempt: number;
  readonly tries: number;
  readonly queue: string;
  readonly connection: string;
  /** Always `undefined`: a job tested on its own belongs to no batch. */
  readonly batch: JobContext['batch'] = undefined;
  readonly #abort = new AbortController();
  readonly #markers = new Set<string>();
  readonly #held = new Set<string>();
  #released: { readonly delaySeconds: number } | undefined;
  #failed: { readonly reason: string | Error } | undefined;
  #discarded: { readonly reason: string | undefined } | undefined;
  #requested = false;

  /** @internal Built by {@link fakeJobContext}. */
  constructor(options: FakeJobContextOptions = {}) {
    for (const key of Object.keys(options)) {
      if (!OPTION_KEYS.includes(key)) throw new TypeError(`Unknown option "${key}" for fakeJobContext() — it takes ${OPTION_KEYS.join(', ')}.`);
    }
    for (const key of ['attempt', 'tries'] as const) {
      const value = options[key];
      if (value !== undefined && !(Number.isInteger(value) && value >= 1)) throw new TypeError(`fakeJobContext(): ${key} must be a whole number from 1, not ${String(value)}.`);
    }
    this.id = options.id ?? crypto.randomUUID();
    this.name = options.name ?? 'test.job';
    this.attempt = options.attempt ?? 1;
    this.tries = options.tries ?? 1;
    this.queue = options.queue ?? 'default';
    this.connection = options.connection ?? 'fake';
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /** The release the job asked for, or undefined. */
  get released(): { readonly delaySeconds: number } | undefined {
    return this.#released;
  }

  /** The failure the job asked for, or undefined. */
  get failed(): { readonly reason: string | Error } | undefined {
    return this.#failed;
  }

  /** The discard the job asked for, or undefined. */
  get discarded(): { readonly reason: string | undefined } | undefined {
    return this.#discarded;
  }

  /** Aborts `signal` with a `JobTimeoutError`, as a worker does at the job's timeout. */
  timeOut(): void {
    this.#abort.abort(new JobTimeoutError(`${this.name} timed out`));
  }

  discard(reason?: string): void {
    if (this.#take()) this.#discarded = { reason };
  }

  release(delay?: Duration): void {
    // Validated before the request is taken, like the worker's context: a refused delay records nothing.
    const seconds = delaySeconds(delay);
    if (this.#take()) this.#released = { delaySeconds: seconds };
  }

  fail(reason: string | Error): void {
    if (this.#take()) this.#failed = { reason };
  }

  /** Always `[]`: a job tested on its own is no parent. */
  children(): Promise<readonly ChildOutcome[]> {
    return Promise.resolve([]);
  }

  /** Always `[]` for a class with a `static result`: a job tested on its own is no parent. A class without one is refused, as in a worker. */
  async childResults<J extends JobClass>(job: J & CheckResult<J>): Promise<JobResult<J>[]> {
    refuseWithoutResult(job);
    return [];
  }

  once(key: string, fn: () => unknown, options: { readonly for?: Duration } = {}): Promise<boolean> {
    // The real `once`, over markers kept in this context: the same key and `for` checks, the same marker-after-success rule.
    const store = {
      has: async (marker: string) => this.#markers.has(marker),
      put: async (marker: string) => void this.#markers.add(marker),
      // Held names, as the cache's lock: a second `once` on a key whose `fn` still runs is refused with a `JobOnceBusyError`.
      lock: (name: string) => ({
        get: async () => !this.#held.has(name) && !!this.#held.add(name),
        release: async () => void this.#held.delete(name),
      }),
    } as unknown as Cache;
    return runOnce(async () => store, key, fn, { ...(options.for === undefined ? {} : { for: options.for }), lockSeconds: 60 });
  }

  /** Passes when the job released itself — after `delay` (seconds or a duration) when given. An invalid `delay` throws what a dispatch with it throws (a `QueueError`, or a `TypeError` for NaN), not an `AssertionError`. */
  assertReleased(delay?: Duration): this {
    const released = this.#released;
    if (released === undefined) throw new AssertionError({ message: `Expected ${this.name} to be released, but it ${this.#did()}.` });
    if (delay !== undefined) {
      const expected = delaySeconds(delay);
      if (released.delaySeconds !== expected) {
        throw new AssertionError({ message: `Expected ${this.name} to be released after ${expected} s, but it was released after ${released.delaySeconds} s.`, actual: released.delaySeconds, expected });
      }
    }
    return this;
  }

  /** Passes when the job did not release itself. */
  assertNotReleased(): this {
    if (this.#released !== undefined) throw new AssertionError({ message: `Expected ${this.name} not to be released, but it ${this.#did()}.` });
    return this;
  }

  /**
   * Passes when the job failed itself — with a reason equal to the string, matching the pattern, or an error of that class
   * (`assertFailed(PaymentDeclined)`) when given. A reason that is an `Error` is compared by its message.
   */
  assertFailed(reason?: string | RegExp | ErrorClass): this {
    const failed = this.#failed;
    if (failed === undefined) throw new AssertionError({ message: `Expected ${this.name} to fail, but it ${this.#did()}.` });
    if (reason === undefined) return this;
    const text = failed.reason instanceof Error ? failed.reason.message : failed.reason;
    const ok =
      typeof reason === 'string' ? text === reason
      : reason instanceof RegExp ? new RegExp(reason.source, reason.flags.replace(/[gy]/g, '')).test(text)
      : typeof reason === 'function' ? failed.reason instanceof reason
      : badReason(reason);
    if (!ok) {
      const want = typeof reason === 'function' ? `an error of ${reason.name}` : typeof reason === 'string' ? `the reason ${JSON.stringify(reason)}` : `a reason matching ${String(reason)}`;
      throw new AssertionError({ message: `Expected ${this.name} to fail with ${want}, but it ${this.#did()}.` });
    }
    return this;
  }

  /** Passes when the job did not fail itself. */
  assertNotFailed(): this {
    if (this.#failed !== undefined) throw new AssertionError({ message: `Expected ${this.name} not to fail, but it ${this.#did()}.` });
    return this;
  }

  /** Passes when the job discarded itself. */
  assertDiscarded(): this {
    if (this.#discarded === undefined) throw new AssertionError({ message: `Expected ${this.name} to be discarded, but it ${this.#did()}.` });
    return this;
  }

  /** The first request wins, as in the worker; a later one changes nothing. */
  #take(): boolean {
    if (this.#requested) return false;
    this.#requested = true;
    return true;
  }

  #did(): string {
    if (this.#released) return `was released after ${this.#released.delaySeconds} s`;
    if (this.#failed) return `failed with ${this.#failed.reason instanceof Error ? `${this.#failed.reason.constructor.name}: ${this.#failed.reason.message}` : JSON.stringify(this.#failed.reason)}`;
    if (this.#discarded) return this.#discarded.reason === undefined ? 'was discarded' : `was discarded (${JSON.stringify(this.#discarded.reason)})`;
    return 'asked for nothing';
  }
}

function badReason(reason: unknown): never {
  throw new TypeError(`assertFailed() takes a string, a RegExp or an error class, not ${typeof reason}.`);
}

/** A {@link FakeJobContext} for `handle(payload, job)`: `const job = fakeJobContext(); await new MyJob().handle(payload, job); job.assertReleased(30);`. See `docs/fakes.md#testing-a-job-on-its-own`. */
export function fakeJobContext(options: FakeJobContextOptions = {}): FakeJobContext {
  return new FakeJobContext(options);
}
