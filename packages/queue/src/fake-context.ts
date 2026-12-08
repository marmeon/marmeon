import { AssertionError } from 'node:assert';
import type { Cache } from '@marmeon/cache';
import { inTransaction, type Duration } from '@marmeon/core';
import type { Batch, ChildOutcome, CheckResult, JobBatch, JobClass, JobContext, JobResult } from './job.ts';
import type { PendingJobs } from './queue.ts';
import { isEncryptedJob, refuseWithoutResult, toJson, validatePayload } from './runner.ts';
import { runOnce } from './locks.ts';
import { delaySeconds } from './runner.ts';
import { checkAddedConnection, checkAddedShape, toBatch } from './batches.ts';
import { QueueError } from './registry.ts';
import { checkResultSize, plainEnvelope, resultToJson, validateResult } from './results.ts';
import { JobTimeoutError } from './worker.ts';

/** What {@link fakeJobContext} takes; every field has a default (see {@link FakeJobContext}). */
export interface FakeJobContextOptions {
  readonly id?: string;
  readonly name?: string;
  readonly attempt?: number;
  readonly tries?: number;
  readonly queue?: string;
  readonly connection?: string;
  /**
   * The batch the job belongs to: `job.batch` reads it with `get()`, and `add()` records what it adds. Any field of a `Batch` but `processedJobs`, `progress`, `finished` and `cancelled`, which follow from the others and are refused.
   * Left out, the counters are 0 (`failedJobs` counts `failedJobIds`), `kind` is `batch` and `allowFailures` is false. A snapshot that contradicts itself is a `TypeError`: more pending jobs than `totalJobs`, more failed jobs than `pendingJobs`,
   * or `finishedAt` while `pendingJobs` is not `failedJobs`.
   */
  readonly batch?: Partial<Omit<Batch, 'id' | 'finished' | 'cancelled' | 'processedJobs' | 'progress'>> & { readonly id: string };
  /** What `children()` resolves with: a list of `{ id, job, status }`, each `status` `processed`, `failed` or `pending`; `[]` by default. */
  readonly children?: readonly ChildOutcome[];
  /** The results of the children as `[Job, value]` pairs (a list). `childResults(Job)` gives the values of `Job`, read as a worker reads a stored result: through JSON, checked against its `static result`. */
  readonly results?: readonly (readonly [job: JobClass, result: unknown])[];
}

const OPTION_KEYS: readonly string[] = ['id', 'name', 'attempt', 'tries', 'queue', 'connection', 'batch', 'children', 'results'];

/** A job `job.batch.add()` was asked to add. */
export interface AddedJob {
  readonly job: JobClass;
  readonly payload: unknown;
  /** The id `add()` resolved with. */
  readonly id: string;
}

type ErrorClass = abstract new (...args: any[]) => Error;

/**
 * The context of a job for a test that calls `handle(payload, job)` on its own — see `docs/fakes.md#testing-a-job-on-its-own`.
 * It records what the job asked for: `released`, `failed` and `discarded` (the first request wins, as with a worker), and
 * asserts on it.
 *
 * Unless given, `id` is a fresh UUID, `name` is `test.job`, `attempt` and `tries` are 1, `queue` is `default` and `connection`
 * is `fake`. `job.batch` is `undefined` unless the `batch` option gives one; `children()` and `childResults()` resolve `[]` unless `children` and `results` give some. With a batch,
 * `job.batch.add()` records what it adds in `added` and `assertAdded(Job, count?)` asserts on it. `signal` aborts when `timeOut()` is called. `once()` keeps its markers in the context, so it runs `fn` once per key
 * in one context.
 */
export class FakeJobContext implements JobContext {
  readonly id: string;
  readonly name: string;
  readonly attempt: number;
  readonly tries: number;
  readonly queue: string;
  readonly connection: string;
  /** The batch given as option, or `undefined`: without it a job tested on its own belongs to no batch. */
  readonly batch: JobContext['batch'];
  readonly #children: readonly ChildOutcome[];
  readonly #results: readonly (readonly [JobClass, unknown])[];
  readonly #added: AddedJob[] = [];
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
      if (!OPTION_KEYS.includes(key))
        throw new TypeError(`Unknown option "${key}" for fakeJobContext() — it takes ${OPTION_KEYS.join(', ')}.`);
    }

    for (const key of ['attempt', 'tries'] as const) {
      const value = options[key];

      if (value !== undefined && !(Number.isInteger(value) && value >= 1))
        throw new TypeError(`fakeJobContext(): ${key} must be a whole number from 1, not ${String(value)}.`);
    }

    this.id = options.id ?? crypto.randomUUID();
    this.name = options.name ?? 'test.job';
    this.attempt = options.attempt ?? 1;
    this.tries = options.tries ?? 1;
    this.queue = options.queue ?? 'default';
    this.connection = options.connection ?? 'fake';
    if (options.children !== undefined && !Array.isArray(options.children))
      throw new TypeError('fakeJobContext(): children is a list of outcomes: [{ id, job, status }].');
    if (options.results !== undefined && !Array.isArray(options.results))
      throw new TypeError('fakeJobContext(): results is a list of [Job, value] pairs.');
    for (const entry of options.children ?? []) {
      const keys = typeof entry === 'object' && entry !== null ? Object.keys(entry) : [];
      const outcome = entry as Partial<ChildOutcome>;

      if (
        keys.length !== 3 ||
        !['id', 'job', 'status'].every((key) => keys.includes(key)) ||
        typeof outcome.id !== 'string' ||
        typeof outcome.job !== 'string' ||
        !['processed', 'failed', 'pending'].includes(outcome.status as string)
      ) {
        throw new TypeError(
          'fakeJobContext(): each of children is { id, job, status } with text for id and job and a status of processed, failed or pending.',
        );
      }
    }

    for (const entry of options.results ?? []) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'function')
        throw new TypeError('fakeJobContext(): each of results is a job class and its value: [ResizeImageJob, { url }].');
    }

    this.#children = (options.children ?? []).map((child) => ({ ...child }));
    this.#results = [...(options.results ?? [])];
    this.batch = options.batch === undefined ? undefined : this.#batchOf(options.batch);
  }

  #batchOf(given: NonNullable<FakeJobContextOptions['batch']>): JobBatch {
    const snapshot = batchSnapshot(given);

    return {
      id: snapshot.id,
      get: async () => ({ ...snapshot, failedJobIds: [...snapshot.failedJobIds] }),
      cancelled: async () => snapshot.cancelled,
      add: async (jobs: PendingJobs<readonly JobClass[]>) => {
        // What the worker's `add()` refuses, before anything is recorded.
        if (inTransaction())
          throw new QueueError(
            'job.batch.add() queues its jobs at once, so it cannot run inside connections.transaction(): call it after connections.transaction() has returned.',
          );
        const list = checkAddedShape(jobs);

        checkAddedConnection(list, this.connection);
        for (const [job] of list) {
          if (typeof job !== 'function' || typeof job.job !== 'string')
            throw new QueueError(
              `Only job classes can be dispatched (a class with static job and static schema), not ${String(job)}.`,
            );
        }

        // What a worker will see: the JSON of each payload, checked against the schema as a dispatch checks it.
        for (const [job, payload] of list) await validatePayload(job, toJson(job, payload), 'dispatch');
        // Last, as in the worker, whose store says so after it prepared the jobs.
        if (snapshot.finished || snapshot.cancelled || snapshot.kind === 'flow')
          throw new QueueError(`The batch ${snapshot.id} takes no more jobs: it is finished, cancelled, a flow or gone.`);

        return list.map(([job, payload]) => {
          const id = crypto.randomUUID();

          this.#added.push({ job, payload, id });

          return id;
        });
      },
    };
  }

  /** The jobs `job.batch.add()` was asked to add, in order; `[]` when none or when the job has no batch. */
  get added(): readonly AddedJob[] {
    return [...this.#added];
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

  /** The `children` option, `[]` without one: a job tested on its own is no parent. */
  children(): Promise<readonly ChildOutcome[]> {
    return Promise.resolve(this.#children.map((child) => ({ ...child })));
  }

  /**
   * The values of the `results` option given for `job`, in order, each read as a worker reads a stored result — through JSON, checked against its `static result`: a `JobResultError` for a value that has no JSON or that the schema rejects.
   * `[]` without results; a class without `static result` is refused, as in a worker.
   */
  async childResults<J extends JobClass>(job: J & CheckResult<J>): Promise<JobResult<J>[]> {
    refuseWithoutResult(job);
    const values: unknown[] = [];

    for (const [ran, result] of this.#results) {
      if (ran !== job) continue;
      const json = resultToJson(job, result, isEncryptedJob(job));

      checkResultSize(job, json);
      // The envelope a worker stores; the ciphertext of an encrypted class is not measured here.
      if (!isEncryptedJob(job)) checkResultSize(job, plainEnvelope(json));
      values.push(await validateResult(job, JSON.parse(json)));
    }

    return values as JobResult<J>[];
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

    if (released === undefined)
      throw new AssertionError({ message: `Expected ${this.name} to be released, but it ${this.#did()}.` });
    if (delay !== undefined) {
      const expected = delaySeconds(delay);

      if (released.delaySeconds !== expected) {
        throw new AssertionError({
          message: `Expected ${this.name} to be released after ${expected} s, but it was released after ${released.delaySeconds} s.`,
          actual: released.delaySeconds,
          expected,
        });
      }
    }

    return this;
  }

  /** Passes when the job did not release itself. */
  assertNotReleased(): this {
    if (this.#released !== undefined)
      throw new AssertionError({ message: `Expected ${this.name} not to be released, but it ${this.#did()}.` });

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
      typeof reason === 'string'
        ? text === reason
        : reason instanceof RegExp
          ? new RegExp(reason.source, reason.flags.replace(/[gy]/g, '')).test(text)
          : typeof reason === 'function'
            ? failed.reason instanceof reason
            : badReason(reason);

    if (!ok) {
      const want =
        typeof reason === 'function'
          ? `an error of ${reason.name}`
          : typeof reason === 'string'
            ? `the reason ${JSON.stringify(reason)}`
            : `a reason matching ${String(reason)}`;

      throw new AssertionError({ message: `Expected ${this.name} to fail with ${want}, but it ${this.#did()}.` });
    }

    return this;
  }

  /** Passes when the job did not fail itself. */
  assertNotFailed(): this {
    if (this.#failed !== undefined)
      throw new AssertionError({ message: `Expected ${this.name} not to fail, but it ${this.#did()}.` });

    return this;
  }

  /** Passes when the job discarded itself. */
  assertDiscarded(): this {
    if (this.#discarded === undefined)
      throw new AssertionError({ message: `Expected ${this.name} to be discarded, but it ${this.#did()}.` });

    return this;
  }

  /** Passes when `job.batch.add()` was asked to add `job` — exactly `count` times when given. */
  assertAdded(job: JobClass, count?: number): this {
    const times = this.#added.filter((entry) => entry.job === job).length;

    if (count === undefined ? times > 0 : times === count) return this;
    const what =
      this.#added.length === 0
        ? 'nothing'
        : this.#added.map((entry) => `${entry.job.name} ${safeJson(entry.payload)}`).join('; ');
    const expected =
      count === undefined
        ? `to add ${job.name} (${job.job})`
        : `to add ${job.name} (${job.job}) ${count} ${count === 1 ? 'time' : 'times'}`;

    throw new AssertionError({
      message: `Expected ${this.name} ${expected}, but it ${count === undefined ? '' : `added it ${times} ${times === 1 ? 'time' : 'times'}; it `}added: ${what}.`,
      ...(count === undefined ? {} : { actual: times, expected: count }),
    });
  }

  /** The first request wins, as in the worker; a later one changes nothing. */
  #take(): boolean {
    if (this.#requested) return false;
    this.#requested = true;

    return true;
  }

  #did(): string {
    if (this.#released) return `was released after ${this.#released.delaySeconds} s`;
    if (this.#failed)
      return `failed with ${this.#failed.reason instanceof Error ? `${this.#failed.reason.constructor.name}: ${this.#failed.reason.message}` : JSON.stringify(this.#failed.reason)}`;
    if (this.#discarded)
      return this.#discarded.reason === undefined ? 'was discarded' : `was discarded (${JSON.stringify(this.#discarded.reason)})`;

    return 'asked for nothing';
  }
}

const BATCH_FIELDS = [
  'id',
  'name',
  'kind',
  'totalJobs',
  'pendingJobs',
  'failedJobs',
  'failedJobIds',
  'allowFailures',
  'createdAt',
  'cancelledAt',
  'finishedAt',
];
/** What a real batch derives, and what it derives it from. */
const DERIVED: Record<string, string> = {
  processedJobs: 'totalJobs and pendingJobs',
  progress: 'totalJobs and pendingJobs',
  finished: 'finishedAt',
  cancelled: 'cancelledAt',
};

/** The batch `job.batch.get()` reads: the fields given, the rest as `toBatch()` derives them from the counters. */
function batchSnapshot(given: unknown): Batch {
  const fail = (message: string): never => {
    throw new TypeError(`fakeJobContext(): batch ${message}`);
  };

  if (typeof given !== 'object' || given === null || Array.isArray(given))
    return fail("is an object with the batch's id: { id, … }.");
  const fields = given as Record<string, unknown>;

  for (const key of Object.keys(fields)) {
    if (key in DERIVED) fail(`takes no "${key}": it follows from ${DERIVED[key]}.`);
    if (!BATCH_FIELDS.includes(key)) fail(`has no field "${key}" — it takes ${BATCH_FIELDS.join(', ')}.`);
  }

  if (typeof fields.id !== 'string' || fields.id === '') fail('needs its id, a string: { id, … }.');
  const count = (key: string, fallback: number): number => {
    const value = fields[key] ?? fallback;

    return typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : fail(`${key} must be a whole number from 0, not ${String(value)}.`);
  };
  const time = (key: string): number | undefined => {
    const value = fields[key];

    return value === undefined || (typeof value === 'number' && Number.isFinite(value))
      ? (value as number | undefined)
      : fail(`${key} is a time in epoch ms, not ${String(value)}.`);
  };

  if (fields.name !== undefined && typeof fields.name !== 'string') fail('name is text.');
  if (fields.kind !== undefined && fields.kind !== 'batch' && fields.kind !== 'flow') fail('kind is "batch" or "flow".');
  if (fields.allowFailures !== undefined && typeof fields.allowFailures !== 'boolean') fail('allowFailures is true or false.');
  const failedJobIds = fields.failedJobIds ?? [];

  if (!Array.isArray(failedJobIds) || failedJobIds.some((id) => typeof id !== 'string')) fail('failedJobIds is a list of ids.');
  const cancelledAt = time('cancelledAt');
  const finishedAt = time('finishedAt');
  const totalJobs = count('totalJobs', 0);
  const pendingJobs = count('pendingJobs', 0);
  const failedJobs = count('failedJobs', (failedJobIds as string[]).length);

  if (pendingJobs > totalJobs) fail(`has more pending jobs (${pendingJobs}) than totalJobs (${totalJobs}).`);
  if (failedJobs > pendingJobs)
    fail(
      `has more failed jobs (${failedJobs}) than pendingJobs (${pendingJobs}): a failed job counts as pending until a retry succeeds.`,
    );
  if (finishedAt !== undefined && pendingJobs !== failedJobs)
    fail(
      `is finished (finishedAt) while pendingJobs (${pendingJobs}) is not failedJobs (${failedJobs}): a batch finishes only when the jobs left are the failed ones.`,
    );

  return toBatch({
    v: 1,
    id: fields.id as string,
    kind: (fields.kind as 'batch' | 'flow' | undefined) ?? 'batch',
    ...(fields.name === undefined ? {} : { name: fields.name as string }),
    totalJobs,
    pendingJobs,
    failedJobs,
    failedJobIds: failedJobIds as string[],
    allowFailures: (fields.allowFailures as boolean | undefined) ?? false,
    createdAt: count('createdAt', 0),
    ...(cancelledAt === undefined ? {} : { cancelledAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  });
}

/** JSON for a message: a payload JSON cannot hold (a BigInt, a cycle) shows as its type instead of throwing out of an assertion. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return `(${typeof value} that has no JSON)`;
  }
}

function badReason(reason: unknown): never {
  throw new TypeError(`assertFailed() takes a string, a RegExp or an error class, not ${typeof reason}.`);
}

/** A {@link FakeJobContext} for `handle(payload, job)`: `const job = fakeJobContext(); await new MyJob().handle(payload, job); job.assertReleased(30);`. See `docs/fakes.md#testing-a-job-on-its-own`. */
export function fakeJobContext(options: FakeJobContextOptions = {}): FakeJobContext {
  return new FakeJobContext(options);
}
