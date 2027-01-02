import { types } from 'node:util';
import type { Cache } from '@marmeon/cache';
import {
  durationToSeconds,
  outsideTransaction,
  Redactor,
  type Clock,
  type Duration,
  type ErrorReports,
  type Logger,
} from '@marmeon/core';
import {
  describeError,
  errorOf,
  guardedLog,
  isThrown,
  messageOf,
  showInstead,
  shownFor,
  standsFor,
  thrownName,
  withCode,
  withoutCode,
} from '@marmeon/core/internal';
import { retryDelayOf } from './backoff.ts';
import { isCompositionId } from './composition.ts';
import { addToBatch, compositionReads, type CompositionSource } from './composition-access.ts';
import { DatabaseFailedJobStore, noStoreReason } from './drivers/database.ts';
import { MemoryFailedJobStore } from './drivers/memory.ts';
import { JobResultError } from './results.ts';
import { batchGateOf, FlowFailedError, flowGateOf, readState } from './batches.ts';
import {
  BatchRefusedError,
  type BatchSettlement,
  type FailedJob,
  type FailedJobStore,
  type JobRecord,
  type QueueDriver,
  type ReservedJob,
  type Settlement,
  type StoredBatchState,
} from './driver.ts';
import { JobFailed, JobProcessed, JobProcessing, JobQueued, JobReleased, type JobEvents } from './events.ts';
import { ClaimKeeper, heartbeatInterval } from './heartbeat.ts';
import { AttemptLocks, JobOnceBusyError, ONCE_BUSY_DELAY, releaseUnique } from './locks.ts';
import { MAX_DELAY_SECONDS, MAX_JOB_NAME_LENGTH, QueueError, QueueSetupError, retryForOf, timeoutOf } from './registry.ts';
import {
  CLOCK_SKEW_MS,
  envelopeOf,
  FOREIGN_LIMIT_SECONDS,
  nextInChain,
  parseRecord,
  isEncryptedJob,
  handedError,
  isRefusal,
  schemaMismatch,
  type JobRunner,
  type Prepared,
  type RecordIdentity,
  type Attempted,
  type Requested,
} from './runner.ts';
import { bounded, longTimeout, pause, sleep } from './timers.ts';

/** A job did not stop within its timeout plus the grace period, or ignored `job.signal` after its claim was lost: Node cannot cancel it, so its worker must end. */
export class JobStuckError extends Error {
  override name = 'JobStuckError';
}

/** The job's `timeout` is over — the reason `job.signal` carries. */
export class JobTimeoutError extends Error {
  override name = 'JobTimeoutError';
}

/** The error of an attempt that its timeout ended. Where `cause` is shown reduced, the framework keeps this one's own text. @internal */
export function timeoutError(message: string, cause: unknown): JobTimeoutError {
  const error = new JobTimeoutError(message, { cause });

  showLike(error, cause, (shown) => {
    const stand = new JobTimeoutError(message, { cause: shown });

    standsFor(stand, error);

    return stand;
  });

  return error;
}

/**
 * The reason `job.signal` carries when the worker can no longer vouch for the job's claim: no renewal confirmed it in time, or the driver
 * reports that it is no longer held (another worker may hold the job). See `docs/queues.md#timeouts-and-retryafterseconds`.
 */
export class JobClaimLostError extends Error {
  override name = 'JobClaimLostError';
}

/** The reason `job.signal` carries when the worker stops and the attempt is interrupted: a `JobTimeoutError` for an app, and one that `throttleExceptions()` can tell from the job's own timeout. */
class WorkerStoppingError extends JobTimeoutError {}

export interface WorkOptions {
  /**
   * Which queues, and how. Missing, empty or `['*']`: **every queue, fairly** — the driver's `reserveAny` (the database:
   * the oldest due job of all queues, or with priorities the head of each queue that became due first; Redis: the queues in turn). A list is a **strict** priority: a job of the first is taken
   * before any of the second (`['mail', 'default']`). `*` in a list stands for every queue the list does not name, taken fairly
   * at its place: `['mail', '*']` takes `mail` first, then the rest.
   */
  readonly queues?: readonly string[];
  /** How long to wait when no job is available (seconds or a duration, default 1). */
  readonly sleep?: Duration;
  /**
   * How many jobs run at once in this process (whole number ≥ 1, default 1). Claims stay one at a time and in the order of `queues`:
   * each time a slot is free, the first queue with a job is taken from again — so a lower queue runs next to a higher one that was empty
   * at the claim. A value that is no whole number ≥ 1 is a `QueueError`. See `docs/queues.md#running-jobs-at-once`.
   */
  readonly concurrency?: number;
  /** Stop after this many jobs (each processed attempt counts). With `concurrency`, the running ones count at claim time: no more attempts are started than this. */
  readonly maxJobs?: number;
  /** Stop after this long (seconds or a duration; the running jobs finish first). */
  readonly maxTime?: Duration;
  /**
   * Wait in the driver's `wait` for a push in an idle round instead of sleeping `sleep` (seconds or a duration > 0, else a `QueueError`), at most this
   * long, never past `maxTime`; off by default. A driver without `wait` is a `QueueError`. See `docs/queues.md#waiting-for-a-push`.
   */
  readonly block?: Duration;
  /**
   * Stop when no job is available and none is running (a running one may hand a successor on). A queue that a limit keeps out because its window is used up
   * is not empty: the worker waits for the window. One that is out because the cache failed ends the run with the cache's error (`docs/queues.md#limiting-a-queue`).
   * A paused queue counts as empty (`docs/queues.md#pausing-a-queue`).
   */
  readonly stopWhenEmpty?: boolean;
  /**
   * End the worker after its running jobs when the cache value `queue:restart` (written by `marmeon queue:restart`) changes. Off by default;
   * `marmeon queue:work` sets it, and it needs a worker made by `QueueConnections.worker`. The reason is `'restart'`.
   * See `docs/queues.md#restarting-workers`.
   */
  readonly stopOnRestart?: boolean;
  /**
   * End the worker after its running jobs once the process's resident memory reaches this many megabytes (a number > 0, else a `QueueError`),
   * checked before every claim and in every idle round. The reason is `'memory'`; a supervisor starts a fresh process. None by default.
   * See `docs/queues.md#restarting-workers`.
   */
  readonly memory?: number;
  /**
   * How long a running job may still take after a stop was asked for (SIGTERM; seconds or a duration) — then it is released and the worker
   * stops — and the grace period after a job's timeout before the worker gives up on it (default 10).
   */
  readonly stopTimeout?: Duration;
  /** Aborted: no new claim; each running job gets `stopTimeout` to finish. */
  readonly signal?: AbortSignal;
  /**
   * How long between two looks (seconds or a duration), while idle, at the queues this worker does not take (default 60; `false`: never). Jobs ready
   * on one of them at two looks in a row — and none of them running — are logged once as a warning: a worker started with
   * `--queue=default` would otherwise leave the mails of the auth module waiting without a word. Only for a list without `*` —
   * a worker on every queue has nothing to look for.
   */
  readonly watchOtherQueues?: Duration | false;
  /**
   * A job ignored its timeout and the grace period: the worker cannot go on (the job keeps running). `queue:work` logs
   * and exits the process — the supervisor restarts it, the job returns `retryAfterSeconds` after its last renewal (after the claim without renewals). With `concurrency` above 1 it is called
   * once the other running jobs have finished or been given back — or at the deadline shortly before the stuck job's claim runs out, if
   * that comes first. A job still running at that deadline is not given back: it returns `retryAfterSeconds` after its last renewal and counts that attempt,
   * so a job with a single try fails on its next run. Also called for a job that ignored `job.signal` after its claim was lost. Called once, with the first stuck job. Default: throw {@link JobStuckError}.
   */
  readonly onStuck?: (job: ReservedJob, error: JobStuckError) => void;
}

/** What one run of the worker did. */
export interface WorkResult {
  /** Attempts that ran to an outcome (processed, released, failed, discarded) or were dropped after a lost claim. */
  readonly processed: number;
  readonly failed: number;
  readonly released: number;
  /** Why it stopped. */
  readonly reason: 'empty' | 'max-jobs' | 'max-time' | 'restart' | 'memory' | 'stopped' | 'interrupted';
}

export interface WorkerDependencies {
  readonly driver: QueueDriver;
  /** The connection's name, as failed jobs and job contexts report it. */
  readonly connection: string;
  /** The queue connection a batch lives on, when it is not this worker's `connection`: the fake's worker runs on a name of its own, while its batches keep the connection they were dispatched on. A job class added to the batch may name only this one. */
  readonly batchConnection?: (batchId: string) => string | undefined;
  readonly runner: JobRunner;
  readonly failed: FailedJobStore;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Seconds a claim holds on this connection. */
  readonly retryAfterSeconds?: number;
  /**
   * Renew the claim of a running job every `retryAfterSeconds / 3` (`driver.extend`), so a job may run longer than `retryAfterSeconds`. Only with a driver
   * that has `extend` and a `retryAfterSeconds`; default off here — `QueueConnections.worker()` turns it on. See `docs/queues.md#timeouts-and-retryafterseconds`.
   */
  readonly heartbeat?: boolean;
  /** @internal `false`: the worker never reads the paused queues from the cache (the test queue's `work()`, which has no `queue:pause` to follow). Default `true`. */
  readonly pausable?: boolean;
  /** Job events (`JobProcessing`, `JobProcessed`, `JobReleased`, `JobFailed`, `JobQueued` for the next of a chain) — the app's `EventDispatcher`. */
  readonly events?: JobEvents;
  /** What masks a failure's text in the failed jobs and the log — the app's, with the names its packages add (default: the core's list). */
  readonly redactor?: Redactor;
  /**
   * Where a job that failed for good is reported to (its `source` is `job`). Without it the failure is only logged. A job queued by an
   * error reporter is logged and not reported, whatever this is.
   */
  readonly errors?: ErrorReports;
  /**
   * @internal The queue limits of this connection (`QueueConnections.limit()`), checked and resolved when `run()` begins — a rejection stops the run before its first
   * claim — with the cache their counters live in. `undefined` (or no entry): no limit.
   */
  readonly limits?: () => Promise<{ readonly queues: ReadonlyMap<string, QueueLimit>; readonly cache: Cache } | undefined>;
}

/** @internal How many jobs of a queue may start in one window: the numbers of a `Limit` of `@marmeon/cache`, checked. */
export interface QueueLimit {
  readonly maxAttempts: number;
  readonly decaySeconds: number;
}

/** What a final failure needs to call the job's `failed()`: the ready job, and how long a stop request may be waited for. */
interface FinalContext {
  readonly prepared: Extract<Prepared, { kind: 'ready' }>;
  readonly grace: number;
  readonly signal: AbortSignal | undefined;
  /** When a stop was asked for (`performance.now()`), if it was. */
  readonly stoppedAt: () => number | undefined;
}

/** One job's claim while it runs: the keeper that renews it (none without heartbeat), and what aborts when it is lost. */
interface Claim {
  readonly keeper: ClaimKeeper | undefined;
  readonly lost: AbortController;
  /** The framework's locks of the attempt, renewed with the claim (none without renewals). */
  readonly locks: AttemptLocks | undefined;
  /** The claim gave itself up before the attempt started — said so already. */
  expired: boolean;
  /** What bounds the time before the attempt starts: `rearm` moves its end, `clear` ends it. */
  bound: { rearm(ms: number): void; clear(): void } | undefined;
}

/** `payload`, the text of a record, without its chain. */
function withoutChain(payload: string): string {
  const { chain: _chain, ...rest } = JSON.parse(payload) as Record<string, unknown>;

  return JSON.stringify(rest);
}

/** `payload`, the text of a record of a batch member, with how the job ended for its batch (`outcome`): what `queue:retry` and the gate of a cancelled batch read. */
function withOutcome(payload: string, outcome: NonNullable<JobRecord['outcome']>): string {
  return JSON.stringify({ ...(JSON.parse(payload) as Record<string, unknown>), outcome });
}

/** How long a held job waits before it is claimed again: a quarter of the time it has been claimable, from 15 seconds to 5 minutes. */
function holdDelaySeconds(ageSeconds: number): number {
  return Math.min(300, Math.max(15, Math.floor(ageSeconds / 4)));
}

type Outcome = 'processed' | 'released' | 'failed' | 'interrupted' | 'returned' | 'lost';

/** What `process()` takes: `interrupt` gives the running attempt back now, before its `stopTimeout` is over. */
type ProcessOptions = Pick<WorkOptions, 'stopTimeout' | 'signal' | 'onStuck'> & {
  readonly interrupt?: AbortSignal;
  /** When the claim was asked for and when it runs out (`performance.now()` scale) — the loop's; without it the claim is not checked. */
  readonly claim?: {
    readonly askedAt: number;
    readonly end: number;
    /** The claim was renewed and now runs out at `end` (same scale). */ readonly renewed?: (end: number) => void;
  };
};

const DEFAULT_STOP_TIMEOUT = 10;

/** The spans of {@link WorkOptions} in seconds. */
interface WorkSpans {
  readonly sleep: number;
  readonly maxTime: number | undefined;
  /** How long an idle round waits for a push, in seconds; `undefined`: it sleeps. */
  readonly block: number | undefined;
  readonly stopTimeout: number;
  readonly watchOtherQueues: number | false;
  readonly concurrency: number;
  /** Bytes of resident memory that end the worker. */
  readonly memoryBytes: number | undefined;
}

/** The cache key of a connection's paused queues (`marmeon queue:pause`): a sorted list of queue names, without an expiry. */
export const PAUSED_KEY = (connection: string): string => `queue:paused:${connection}`;
/** The lock that serialises changes of {@link PAUSED_KEY}. */
export const PAUSE_LOCK = (connection: string): string => `queue:pause-lock:${connection}`;

/**
 * The most queues that can be paused at once. A worker on every queue names each of them to the driver (`reserveAny(except)`), one SQL parameter
 * per name, and a statement with thousands of parameters fails on SQLite and Postgres.
 */
export const MAX_PAUSED = 1000;

/** The queue names a {@link PAUSED_KEY} value holds; none for a missing value, `undefined` for one that is no list of at most {@link MAX_PAUSED} non-empty names. */
export function parsePaused(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_PAUSED || value.some((queue) => typeof queue !== 'string' || queue === ''))
    return undefined;

  return [...new Set(value as string[])].sort();
}

/** The cache key `marmeon queue:restart` writes. */
export const RESTART_KEY = 'queue:restart';
/** How often a worker looks at each key it watches (the restart signal, the paused queues) at most, and how long a read may take before it is given up on (milliseconds). */
const RESTART_READ_EVERY_MS = 1000;
const RESTART_READ_TIMEOUT_MS = 5000;
/** How far past its `seconds` a driver's `wait` may run before the worker gives up on it (milliseconds). */
const WAIT_OVERRUN_MS = 1000;
/** How many reads that were given up on may still be pending before no new one starts. */
const RESTART_READS_LEFT_PENDING = 3;
/** How far ahead of this machine's clock a time in `queue:restart` still counts as a signal rather than a writer whose clock runs ahead (milliseconds). */
const RESTART_AHEAD_MS = 1000;

/** The prefix of a queue limit's counter in the cache; `docs/releases.md#stored-and-wire-formats` freezes it. */
export const QUEUE_LIMIT_KEY = 'queue:limit:';
/** How often a worker looks at the counter of a queue limit before claiming, at most, per queue (milliseconds). */
const LIMIT_LOOK_EVERY_MS = 1000;
/** How long a read or a count of a queue limit may take before it counts as failed (milliseconds): the claim it guards waits meanwhile and holds no renewal yet. */
const LIMIT_CACHE_TIMEOUT_MS = 5000;
/** What `untilHalt` answers when the loop was halted first. */
const HALTED = Symbol('halted');
/** How many looks at a limit's counter that were given up on may still hang, per queue, before no new one starts. */
const LIMIT_READS_LEFT_PENDING = 3;

/**
 * `work`, or a rejection when it has not settled after `ms`. A late answer is dropped. `hung` hears of a call that ran into the timeout (`timedOut`) and of
 * its end, if it ever comes (`ended`): what keeps a count of the calls that still hang.
 */
function within<T>(work: () => Promise<T>, ms: number, hung?: { timedOut(): void; ended(): void }): Promise<T> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = longTimeout(
      () => {
        late = true;
        hung?.timedOut();
        reject(new Error(`no answer within ${ms / 1000} s.`));
      },
      ms,
      { unref: true },
    );
    const end = (): void => {
      timer.clear();
      if (late) hung?.ended();
    };

    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          end();
          resolve(value);
        },
        (error: unknown) => {
          end();
          reject(error);
        },
      );
  });
}

function span(value: Duration, name: string, minimum: 'zero' | 'positive'): number {
  let seconds: number;

  try {
    seconds = durationToSeconds(value);
  } catch {
    seconds = Number.NaN;
  }

  if (!Number.isFinite(seconds) || (minimum === 'zero' ? seconds < 0 : seconds <= 0)) {
    throw new QueueError(
      `${name} must be seconds ${minimum === 'zero' ? '≥' : '>'} 0 (or a duration), not ${JSON.stringify(value)}.`,
    );
  }

  return seconds;
}

function stopTimeoutOf(options: Pick<WorkOptions, 'stopTimeout'>): number {
  return options.stopTimeout === undefined ? DEFAULT_STOP_TIMEOUT : span(options.stopTimeout, 'stopTimeout', 'zero');
}

function concurrencyOf(options: Pick<WorkOptions, 'concurrency'>): number {
  const { concurrency = 1 } = options;

  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new QueueError(`concurrency must be a whole number ≥ 1, not ${String(concurrency)}.`);

  return concurrency;
}

function memoryOf(options: Pick<WorkOptions, 'memory'>): number | undefined {
  const { memory } = options;

  if (memory === undefined) return undefined;
  if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0)
    throw new QueueError(
      `memory must be a number of megabytes > 0, not ${typeof memory === 'string' ? JSON.stringify(memory) : String(memory)}.`,
    );

  return memory * 1024 * 1024;
}

function workSpans(options: WorkOptions): WorkSpans {
  return {
    memoryBytes: memoryOf(options),
    concurrency: concurrencyOf(options),
    sleep: options.sleep === undefined ? 1 : span(options.sleep, 'sleep', 'zero'),
    maxTime: options.maxTime === undefined ? undefined : span(options.maxTime, 'maxTime', 'zero'),
    block: options.block === undefined ? undefined : span(options.block, 'block', 'positive'),
    stopTimeout: stopTimeoutOf(options),
    watchOtherQueues:
      options.watchOtherQueues === undefined
        ? 60
        : options.watchOtherQueues === false
          ? false
          : span(options.watchOtherQueues, 'watchOtherQueues', 'positive'),
  };
}

/**
 * Takes jobs off a queue and runs them, one at a time (or `concurrency` at once): each attempt in its own container scope, with its log context,
 * `job.signal` aborting at the job's timeout. Errors release the job with its backoff (or the `retryDelay` of its class) until its tries are used up, then
 * it is recorded in the failed jobs. A job whose payload cannot run (no job record, a schema it no longer matches, an
 * unreadable ciphertext, no record version) fails at once — retrying cannot fix it. A job this worker cannot read — a newer
 * record version, a job it does not know, a payload its schema rejects (a rolling deploy: the worker is older or newer than the
 * code that queued it) — goes back with its attempt given back and a growing pause, for six hours, then it fails.
 *
 * Delivery is at-least-once: the job leaves the queue only after `handle()` finished — a worker that dies in between
 * leaves it claimed, and it runs again once `retryAfterSeconds` is over.
 */
export class Worker {
  readonly #deps: WorkerDependencies;
  readonly #redactor: Redactor;
  /** Jobs this process warned about holding — one line each, not one per pause. */
  readonly #warned = new Set<string>();
  /** Jobs this process gave back because their claim waited too long — one line each, kept apart from `#warned` (the "Holding" lines). */
  readonly #warnedWaiting = new Set<string>();
  /** Jobs whose stored backoff this process cut to the longest wait — one line each. */
  readonly #warnedCapped = new Set<string>();
  /** Jobs this process warned about, whose results the driver cannot keep — one line each. */
  readonly #warnedNoStore = new Set<string>();
  /** A `run()` ended with a {@link JobStuckError}: the attempt is still running in this process. */
  #stuck = false;

  /** @internal `QueueConnections.worker()` builds it. */
  constructor(dependencies: WorkerDependencies) {
    this.#deps = dependencies;
    this.#redactor = dependencies.redactor ?? new Redactor();
  }

  /**
   * Works until a stop condition. It may settle before every attempt it started has ended: after a {@link JobStuckError} it waits for
   * the other running jobs only until just before the stuck job's claim runs out, and a worker whose `run()` ended that way refuses
   * to run again — the stuck attempt is still running in this process, which must end.
   */
  async run(options: WorkOptions): Promise<WorkResult> {
    const spans = workSpans(options);

    if (spans.block !== undefined && typeof this.#deps.driver.wait !== 'function')
      throw new QueueError('block needs a queue driver that can wait for a push, such as redis: this driver has no wait().');
    if (this.#stuck)
      throw new QueueError(
        'This worker ended with a JobStuckError: the attempt that got stuck is still running in this process, so the process must end. Start the worker in a new process instead of calling run() again.',
      );
    // Queue limits are resolved before the first claim: a missing cache or a limit that cannot work stops the run here.
    const limits = await this.#deps.limits?.();

    // A boundary: claims, acks and jobs never run inside a transaction of whoever started the worker.
    return outsideTransaction(() => this.#loop(options, spans, limits && limits.queues.size > 0 ? limits : undefined));
  }

  /** How close to the end of a claim the worker acts (and how long a claim must have waited to be given back): `retryAfterSeconds / 20`, at least a second. `undefined` without a `retryAfterSeconds`. */
  #margin(): number | undefined {
    const { retryAfterSeconds } = this.#deps;

    return retryAfterSeconds === undefined ? undefined : Math.max(1000, retryAfterSeconds * 50);
  }

  async #loop(
    options: WorkOptions,
    spans: WorkSpans,
    limits: { readonly queues: ReadonlyMap<string, QueueLimit>; readonly cache: Cache } | undefined,
  ): Promise<WorkResult> {
    const started = performance.now();
    const counts = { processed: 0, failed: 0, released: 0 };
    const result = (reason: WorkResult['reason']): WorkResult => ({ ...counts, reason });
    // Aborted when a slot ends with an error: the other jobs get `stopTimeout` and are given back, like at a stop request.
    const drain = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, drain.signal]) : drain.signal;
    // Aborted a little before a stuck job's claim runs out: whatever still runs is given back now, not at the end of its `stopTimeout`.
    const giveBack = new AbortController();
    // Aborted once, for good, by a stuck slot, a failure, a failing claim or a stop request: every wait of the loop ends with it, wherever the loop is.
    const halt = new AbortController();
    const cleanup = new AbortController();

    if (options.signal?.aborted) halt.abort();
    else options.signal?.addEventListener('abort', () => halt.abort(), { once: true, signal: cleanup.signal });
    // The attempts running now. Claims stay one at a time: only this loop claims, and it claims in the order of `queues` each time a slot is free.
    // `claimEnd` is when the claim of the slot's job runs out (`performance.now()` scale), counted from before the claim was asked for — the
    // driver stamps it later, so this is never too late, and no clock of another machine is involved. The loop reads it, so a renewal of claims can move it.
    interface Slot {
      claimEnd: number;
      done: Promise<void>;
    }
    const slots = new Set<Slot>();
    // One per generation: aborted, and replaced, whenever a slot ends or a claim fails. What the loop waits on instead of polling or racing every slot.
    let slotEnded = new AbortController();
    const wake = () => {
      const ended = slotEnded;

      slotEnded = new AbortController();
      ended.abort();
    };
    /** Resolves when one of `promises` settles, one of `signals` aborts or the loop is halted — and leaves no reaction behind on a signal that stays pending. */
    const waitFor = (promises: Promise<unknown>[], signals: AbortSignal[] = []): Promise<void> => {
      const all = [halt.signal, ...signals];

      if (all.some((signal) => signal.aborted)) return Promise.resolve();

      return new Promise((resolve) => {
        const off = new AbortController();
        const done = () => {
          off.abort();
          resolve();
        };

        for (const signal of all) signal.addEventListener('abort', done, { once: true, signal: off.signal });
        for (const promise of promises) promise.then(done, done);
      });
    };
    let interrupted = false;
    let failure: { readonly job: ReservedJob | undefined; readonly error: unknown } | undefined;
    // A stuck job is kept apart from other failures: whatever failed first, `onStuck` runs once, with the first stuck job.
    let stuck: { readonly job: ReservedJob; readonly error: JobStuckError } | undefined;
    let stuckReported = false;
    // When the earliest claim of a stuck job runs out, and the timers that act on it.
    let stuckEnd = Number.POSITIVE_INFINITY;
    const deadline = Promise.withResolvers<void>();
    let deadlineTimer: { clear(): void } | undefined;
    let giveBackTimer: { clear(): void } | undefined;
    // Why the worker is ending without a stop request: from then on it claims no more and lets the running jobs end normally, like `maxTime`.
    let ending: 'restart' | 'memory' | undefined;
    // Aborted when `ending` is set: the idle nap ends at once, so the notice does not wait for `--sleep`.
    const endingSet = new AbortController();
    /** The first reason stays: whether this one won. */
    const setEnding = (reason: 'restart' | 'memory'): boolean => {
      if (ending !== undefined) return false;
      ending = reason;
      endingSet.abort();

      return true;
    };
    // The value of `queue:restart` the worker compares with; `undefined` until a read has worked.
    let restartBase: { readonly value: unknown } | undefined;
    let cacheWarned = false;
    /**
     * A key of the cache the loop looks at: at most one read in flight (never waited for by a claim, except the first of the paused queues) and
     * one per {@link RESTART_READ_EVERY_MS}. `active` ends for good when the app has no cache. `watch` resolves once its read answered or was given up on.
     */
    const reader = (
      key: string,
      active: boolean,
      noCache: (error: unknown) => boolean,
      seen: (value: unknown) => void,
      failed: (error: unknown) => void,
    ) => {
      const state = {
        active,
        reading: undefined as Promise<void> | undefined,
        lastRead: undefined as number | undefined,
        givenUp: 0,
      };
      const watch = (): Promise<void> | undefined => {
        // Reads given up on and still pending are counted: a cache that never answers is not asked again and again.
        if (!state.active || state.reading || state.givenUp >= RESTART_READS_LEFT_PENDING) return undefined;
        const now = performance.now();

        if (state.lastRead !== undefined && now - state.lastRead < RESTART_READ_EVERY_MS) return undefined;
        state.lastRead = now;
        let settled = false;
        let late = false;
        const attempt = (async () => {
          try {
            const value = await (await this.#deps.runner.cache()).get(key);

            settled = true;
            // An answer after its bound changes nothing: the read was given up on.
            if (!late) seen(value);
          } catch (error) {
            settled = true;
            if (!late) {
              if (noCache(error)) state.active = false;
              failed(error);
            }
          }
        })();
        const mine: Promise<void> = attempt.finally(() => {
          if (late) state.givenUp--;
          if (state.reading === mine) state.reading = undefined;
        });

        state.reading = mine;

        // A pending read must not keep the process up after the worker stopped (`unref`).
        return bounded(attempt, RESTART_READ_TIMEOUT_MS, true).then(() => {
          if (settled) return;
          late = true;
          state.givenUp++;
          // Given up on: the next read may start (after its pause), and this one's answer, if it ever comes, is ignored.
          if (state.reading === mine) state.reading = undefined;
          failed(new Error(`no answer within ${RESTART_READ_TIMEOUT_MS / 1000} s.`));
        });
      };

      return { state, watch };
    };
    const restartFailed = (error: unknown): void => {
      if (error instanceof QueueSetupError) {
        // No cache package or provider: nothing to watch, and `queue:restart` refuses loudly in such an app.
        guardedLog(() => this.#deps.logger.debug(`${RESTART_KEY} is not watched: ${this.#message(error)}`));

        return;
      }

      if (cacheWarned) return;
      cacheWarned = true;
      guardedLog(() =>
        this.#deps.logger.warn(
          `Could not read ${RESTART_KEY} from the cache: ${this.#message(error)} The worker goes on; marmeon queue:restart will not reach it while the cache cannot be read.`,
        ),
      );
    };
    const restartSeen = (value: unknown): void => {
      let won = false;

      if (!restartBase) {
        // No base yet (the start read is still out, or failed): a time between this process's start and now is a signal written while it booted or
        // while the cache was down. A time further ahead is a writer's clock that runs ahead: it only becomes the base, or every worker would end at once.
        const now = Date.now();

        if (typeof value === 'number' && value >= performance.timeOrigin && value <= now + RESTART_AHEAD_MS)
          won = setEnding('restart');
        else {
          restartBase = { value };
          if (typeof value === 'number' && value > now + RESTART_AHEAD_MS) {
            guardedLog(() =>
              this.#deps.logger.warn(
                `${RESTART_KEY} was written by a clock that is ahead of this machine's by about ${Math.round((value - now) / 1000)} s: the worker takes it as its base. Keep the clocks of your servers synchronised.`,
              ),
            );
          }
        }
      } else if (value !== restartBase.value) won = setEnding('restart');
      if (won)
        guardedLog(() =>
          this.#deps.logger.info(
            `${RESTART_KEY} was asked for: the worker claims no more jobs and ends once the running ones are done.`,
          ),
        );
    };
    // The queues paused now, as the last read found them: unchanged by a read that fails (a cache that hangs does not stop every queue, nor lift a pause), empty until one worked.
    let paused: ReadonlySet<string> = new Set();
    // Aborted, and replaced, whenever the paused queues change: a nap or a wait for a push ends, so a resumed queue is claimed without waiting out `--sleep`.
    let pauseChanged = new AbortController();
    let pauseWarned = false;
    let pauseInvalid = false;
    const claims = this.#claims(options.queues);
    const others = this.#others(options, spans.watchOtherQueues, () => paused);
    const pausedKey = PAUSED_KEY(this.#deps.connection);
    // No cache package, no provider, or a runner built without a cache: nothing to watch, and a worker in such an app has nothing paused.
    const pauseNoCache = (error: unknown): boolean => error instanceof QueueSetupError;
    const pauseSeen = (value: unknown): void => {
      const list = parsePaused(value);

      if (list === undefined && !pauseInvalid) {
        guardedLog(() =>
          this.#deps.logger.warn(
            `The cache holds no list of at most ${MAX_PAUSED} queue names at ${pausedKey}: no queue counts as paused until it does. Fix it with marmeon queue:pause or queue:resume.`,
          ),
        );
      }

      pauseInvalid = list === undefined;
      const next = new Set(list ?? []);

      if (next.size === paused.size && [...next].every((queue) => paused.has(queue))) return;
      paused = next;
      const ended = pauseChanged;

      pauseChanged = new AbortController();
      ended.abort();
      guardedLog(() =>
        this.#deps.logger.info(
          next.size === 0
            ? `No queue of ${this.#deps.connection} is paused.`
            : `Paused queues of ${this.#deps.connection}: ${[...next]
                .sort()
                .map((queue) => JSON.stringify(queue))
                .join(', ')}.`,
        ),
      );
    };
    const pauseFailed = (error: unknown): void => {
      if (pauseNoCache(error)) {
        guardedLog(() => this.#deps.logger.debug(`${pausedKey} is not watched: ${this.#message(error)}`));

        return;
      }

      if (pauseWarned) return;
      pauseWarned = true;
      guardedLog(() =>
        this.#deps.logger.warn(
          `Could not read ${pausedKey} from the cache: ${this.#message(error)} The worker goes on with the queues it last knew as paused${paused.size === 0 ? ' (none)' : ''}; queue:pause and queue:resume will not reach it while the cache cannot be read.`,
        ),
      );
    };
    const restartReader = reader(
      RESTART_KEY,
      options.stopOnRestart === true,
      (error) => error instanceof QueueSetupError,
      restartSeen,
      restartFailed,
    );
    const pauseReader = reader(pausedKey, this.#deps.pausable !== false, pauseNoCache, pauseSeen, pauseFailed);
    // Whether a nap or a wait is cut into pieces of one read interval, so the cache is looked at while it lasts.
    const observing = (): boolean => restartReader.state.active || pauseReader.state.active;
    /** The memory limit, and the signal's reading kept going — both synchronous: a claim never waits for the cache. */
    const lookForEnd = (): void => {
      if (ending !== undefined) return;
      if (spans.memoryBytes !== undefined) {
        const rss = process.memoryUsage.rss();

        if (rss >= spans.memoryBytes) {
          setEnding('memory');
          guardedLog(() =>
            this.#deps.logger.warn(
              `The worker uses ${Math.round(rss / 1024 / 1024)} MB (limit ${options.memory} MB): it claims no more jobs and ends once the running ones are done.`,
            ),
          );

          return;
        }
      }

      restartReader.watch();
      pauseReader.watch();
    };
    // The queues a limit keeps this worker from, each until a time (`performance.now()` scale). `full`: the window is used up, so the queue may hold jobs
    // that start when it ends; otherwise a read or a count failed and the worker only keeps away to be careful.
    const shut = new Map<string, { until: number; full: boolean }>();
    // Per limited queue: the look (or the closing of a window) in flight that the worker never waits for in a claim, when the last look began, and
    // how many looks it gave up on that still hang.
    const states = new Map<string, { pending: Promise<void> | undefined; last: number | undefined; stuck: number }>();
    const stateOf = (queue: string) => {
      let state = states.get(queue);

      if (!state) states.set(queue, (state = { pending: undefined, last: undefined, stuck: 0 }));

      return state;
    };
    /** The queues no claim goes to now: a window that is shut, a queue whose look or count is still out — it is not claimed from before the answer —, and one whose calls hang. */
    const excluded = (): Set<string> => {
      const now = performance.now();
      const out = new Set<string>();

      for (const [queue, { until }] of shut) {
        if (until > now) out.add(queue);
        else shut.delete(queue);
      }

      // A cache that leaves its calls hanging is no cache to count on: the queue stays out until one of them ends, however long that takes.
      for (const [queue, state] of states) if (state.pending || state.stuck >= LIMIT_READS_LEFT_PENDING) out.add(queue);

      return out;
    };
    /** What a claim and a wait for a push leave out: the queues a limit keeps out ({@link excluded}) and the paused ones. */
    const leftOut = (): Set<string> => {
      const out = excluded();

      for (const queue of paused) out.add(queue);

      return out;
    };
    /** Keeps a queue out for `seconds` more. A shut is never shortened and stays `full` once it was: whatever answers later can only make the worker more careful (fail closed). */
    const shutFor = (queue: string, seconds: number, full: boolean): void => {
      const now = performance.now();
      const old = shut.get(queue);
      const live = old !== undefined && old.until > now ? old : undefined;

      shut.set(queue, { until: Math.max(live?.until ?? 0, now + seconds * 1000), full: full || (live?.full ?? false) });
    };
    const listed = options.queues ?? [];
    // A worker on every queue, or with a `*` in its list, always has another queue to take from.
    const takesAny = listed.length === 0 || listed.includes('*');
    // A paused queue is no part of the limit's decisions: it is neither looked at nor waited for, so a `stopWhenEmpty` worker calls it empty, as it does without a limit.
    const inScope = (queue: string): boolean => !paused.has(queue) && (takesAny || listed.includes(queue));
    /** The looks in flight on queues of this worker. */
    const pendingInScope = (): Promise<void>[] =>
      [...states].flatMap(([queue, state]) => (state.pending && inScope(queue) ? [state.pending] : []));
    /** When the first window ends that keeps a queue of this worker out (`fullOnly`: only a used-up one), or `undefined`. */
    const firstWindowEnd = (fullOnly: boolean): number | undefined => {
      const now = performance.now();
      let end: number | undefined;

      for (const [queue, { until, full }] of shut)
        if (until > now && inScope(queue) && (full || !fullOnly)) end = Math.min(end ?? Number.POSITIVE_INFINITY, until);

      return end;
    };
    /**
     * Every queue the worker may take and that is not paused is out by a limit (a list without `*`): what it waits for, when the first window ends, and whether one
     * is used up. Otherwise `undefined` — also when every queue is paused: the claim then finds nothing, as it does without a limit.
     */
    const blocked = ():
      | { readonly pending: Promise<void>[]; readonly end: number | undefined; readonly full: boolean }
      | undefined => {
      if (takesAny) return undefined;
      const open = listed.filter((queue) => !paused.has(queue));
      const out = excluded();

      if (open.length === 0 || !open.every((queue) => out.has(queue))) return undefined;
      const now = performance.now();
      let end: number | undefined;
      let full = false;

      for (const queue of open) {
        const closed = shut.get(queue);

        if (!closed || closed.until <= now) continue;
        end = Math.min(end ?? Number.POSITIVE_INFINITY, closed.until);
        full ||= closed.full;
      }

      return { pending: open.flatMap((queue) => states.get(queue)?.pending ?? []), end, full };
    };
    /** A queue of this worker that is out only because the cache failed (an error, or calls that hang), not because its window is used up: its error. */
    const failedOut = (): Error | undefined => {
      const now = performance.now();

      for (const [queue, error] of lastFailure) {
        if (!inScope(queue)) continue;
        const closed = shut.get(queue);

        if ((closed && closed.until > now && !closed.full) || (states.get(queue)?.stuck ?? 0) >= LIMIT_READS_LEFT_PENDING)
          return error;
      }

      return undefined;
    };
    // The span a failed count or read keeps a queue out, and a returned claim away: never below a second, so `--sleep=0` does not spin on a broken cache.
    const failedSeconds = Math.max(1, spans.sleep);
    let limitWarned = false;
    // The last cache failure per queue, as the error `run()` rejects with when a `stopWhenEmpty` worker can no longer tell whether the queue holds jobs.
    const lastFailure = new Map<string, Error>();
    const limitFailed = (queue: string, error: unknown, doing: string): void => {
      lastFailure.set(
        queue,
        new Error(`Could not ${doing} the limit counter of the ${queue} queue in the cache: ${this.#message(error)}`, {
          cause: error,
        }),
      );
      shutFor(queue, failedSeconds, false);
      if (limitWarned) return;
      limitWarned = true;
      guardedLog(() =>
        this.#deps.logger.warn(
          `Could not ${doing} the limit counter of the ${queue} queue in the cache: ${this.#message(error)} The worker takes no job from that queue while the cache fails (a job it already claimed goes back, attempt not used), and tries again every ${failedSeconds}s; after ${LIMIT_READS_LEFT_PENDING} calls that still hang it leaves the queue alone until one of them ends (logged once per run).`,
          { queue },
        ),
      );
    };
    /** `work`, or {@link HALTED} as soon as the loop is halted (a stop request, a failure); `work` is left to end on its own. */
    const untilHalt = <T>(work: Promise<T>): Promise<T | typeof HALTED> => {
      if (halt.signal.aborted) {
        work.catch(() => {});

        return Promise.resolve(HALTED);
      }

      return new Promise((resolve, reject) => {
        const off = new AbortController();

        halt.signal.addEventListener('abort', () => resolve(HALTED), { once: true, signal: off.signal });
        work.then(
          (value) => (off.abort(), resolve(value)),
          (error: unknown) => (off.abort(), reject(error)),
        );
      });
    };
    const counterOf = (queue: string, limit: QueueLimit): string =>
      QUEUE_LIMIT_KEY + JSON.stringify([this.#deps.connection, queue, limit.decaySeconds]);
    /**
     * Seconds left of a counter's window, within `1…decaySeconds`: one second when the cache answers without a time (the window has just ended), the whole window when
     * it cannot be asked.
     */
    const windowLeft = async (key: string, decaySeconds: number): Promise<number> => {
      try {
        const ttl = await within(() => limits!.cache.ttlSeconds(key), LIMIT_CACHE_TIMEOUT_MS);

        return typeof ttl === 'number' && Number.isFinite(ttl) ? Math.min(decaySeconds, Math.max(1, ttl)) : 1;
      } catch {
        return decaySeconds;
      }
    };
    /**
     * The shortcut, in the background: a queue whose counter already is at its maximum is not claimed from. One read per queue at most, bounded; a late answer is
     * dropped. The count after the claim (`gate`) stays the decision — a look can only keep a queue out longer, never let one in.
     */
    const startLooks = (): void => {
      if (!limits) return;
      const now = performance.now();

      for (const [queue, limit] of limits.queues) {
        if (!inScope(queue)) continue;
        const state = stateOf(queue);
        const closed = shut.get(queue);

        if (state.pending || state.stuck >= LIMIT_READS_LEFT_PENDING || (closed && closed.until > now)) continue;
        if (state.last !== undefined && now - state.last < LIMIT_LOOK_EVERY_MS) continue;
        state.last = now;
        const key = counterOf(queue, limit);
        let settled = false;
        let late = false;
        const attempt = (async () => {
          try {
            const count = await limits.cache.get<unknown>(key);

            if (late) return;
            if (typeof count === 'number' && count >= limit.maxAttempts)
              shutFor(queue, await windowLeft(key, limit.decaySeconds), true);
          } catch (error) {
            if (!late) limitFailed(queue, error, 'read');
          } finally {
            settled = true;
          }
        })();

        state.pending = bounded(attempt, LIMIT_CACHE_TIMEOUT_MS, true).then(() => {
          if (!settled) {
            late = true;
            state.stuck++;
            void attempt.then(() => void state.stuck--);
            limitFailed(queue, new Error(`no answer within ${LIMIT_CACHE_TIMEOUT_MS / 1000} s.`), 'read');
          }

          state.pending = undefined;
        });
      }
    };
    /**
     * Counts the start of a claimed job against its queue's limit. `false`: the job went back, attempt not used, before anything of it ran — no
     * keeper, no locks, no event. Only the first `maxAttempts` counts of a window pass, whatever the number of workers: the cache's increment is atomic.
     */
    const gate = async (job: ReservedJob, limit: QueueLimit): Promise<boolean> => {
      const { queue } = job;
      const key = counterOf(queue, limit);
      let count: number;

      try {
        const hung = stateOf(queue);
        const answer: unknown = await untilHalt(
          within(() => limits!.cache.increment(key, 1, limit.decaySeconds), LIMIT_CACHE_TIMEOUT_MS, {
            timedOut: () => void hung.stuck++,
            ended: () => void hung.stuck--,
          }),
        );

        // A stop request does not wait for a cache that hangs: the claim goes back at once, and the answer, if it ever comes, is dropped.
        if (answer === HALTED) {
          await this.#giveBack(job, 'the worker was stopping');

          return false;
        }

        // Fails closed: anything but a count of 1 or more after adding one (a custom store's `undefined`, `NaN`, a text, a 0 of a dropped write) is no start.
        if (typeof answer !== 'number' || !Number.isSafeInteger(answer) || answer < 1)
          throw new Error(
            `the cache answered the counter with ${typeof answer === 'number' ? 'a number that is no count of 1 or more' : `a ${typeof answer}`}.`,
          );
        count = answer;
      } catch (error) {
        limitFailed(queue, error, 'count against');
        await this.#giveBack(
          job,
          `the limit of the ${queue} queue could not be counted`,
          Math.min(MAX_DELAY_SECONDS, failedSeconds),
        );

        return false;
      }

      if (count > limit.maxAttempts) {
        const asked = await untilHalt(windowLeft(key, limit.decaySeconds));

        // A stop request does not wait for the time left: the claim goes back for a second, and nothing is shut — the worker takes no more claims anyway.
        if (asked === HALTED) {
          await this.#giveBack(job, `the limit of the ${queue} queue is used up and the worker was stopping`, 1);

          return false;
        }

        const left = asked;

        shutFor(queue, left, true);
        // The queue is out now, so this is the one line of the window.
        guardedLog(() =>
          this.#deps.logger.debug(
            `The ${queue} queue has started ${limit.maxAttempts} jobs in this window: the worker takes no job from it for ${left}s.`,
            { queue },
          ),
        );
        await this.#giveBack(job, `the limit of the ${queue} queue is used up`, left);

        return false;
      }

      if (count === limit.maxAttempts) {
        // The last start of the window starts now; the queue stays out until the cache has said how long the window lasts, then until its end.
        const state = stateOf(queue);
        const closing = windowLeft(key, limit.decaySeconds).then((left) => shutFor(queue, left, true));
        const tracked: Promise<void> = Promise.all([state.pending, closing]).then(() => {
          if (state.pending === tracked) state.pending = undefined;
        });

        state.pending = tracked;
      }

      return true;
    };
    const retry = this.#deps.retryAfterSeconds;
    const margin = this.#margin() ?? 0;
    const armStuck = (slot: Slot): void => {
      stuckEnd = Math.min(stuckEnd, slot.claimEnd);
      // Siblings get their `stopTimeout`, or less when the stuck job's claim would run out before they are given back.
      giveBackTimer?.clear();
      giveBackTimer = longTimeout(
        () => giveBack.abort(),
        Math.min(spans.stopTimeout * 1000, stuckEnd - 2 * margin - performance.now()),
      );
      // `onStuck` ends the process: it must run before the stuck job's claim can be taken by another worker, whatever the others still do.
      if (retry === undefined) return;
      deadlineTimer?.clear();
      deadlineTimer = longTimeout(deadline.resolve, stuckEnd - margin - performance.now());
    };
    const start = (job: ReservedJob, askedAt: number): void => {
      // `onStuck` is not passed: it ends the process, and the jobs next to this one would die with their attempts still counted.
      const slot: Slot = {
        claimEnd: retry === undefined ? Number.POSITIVE_INFINITY : askedAt + retry * 1000,
        done: Promise.resolve(),
      };

      slot.done = this.process(job, {
        ...(options.stopTimeout === undefined ? {} : { stopTimeout: options.stopTimeout }),
        signal,
        interrupt: giveBack.signal,
        // `Math.max` is a guard: renewals start one after the other, so their ends only rise.
        ...(retry === undefined
          ? {}
          : { claim: { askedAt, end: slot.claimEnd, renewed: (end: number) => (slot.claimEnd = Math.max(slot.claimEnd, end)) } }),
      }).then(
        (outcome) => {
          slots.delete(slot);
          if (outcome === 'interrupted') interrupted = true;
          else if (outcome !== 'returned') {
            counts.processed++;
            if (outcome === 'failed') counts.failed++;
            if (outcome === 'released') counts.released++;
          }

          wake();
        },
        (error: unknown) => {
          slots.delete(slot);
          if (error instanceof JobStuckError) {
            this.#stuck = true;
            stuck ??= { job, error };
            armStuck(slot);
          } else failure ??= { job, error };
          drain.abort();
          halt.abort();
          wake();
        },
      );
      slots.add(slot);
    };
    // The claim in flight, and whether it found no job. It is not abandoned when the loop stops: a job it returns late is given back, not run.
    let inflight: Promise<void> | undefined;
    let idle = false;
    let pausedHandedOut = false;
    // Set when a driver handed out a paused queue's job although `except` named it: the loop naps before its next claim.
    let pausedNap = false;
    // The looks that kept a queue out of the last claim that found nothing: once they have answered, that queue is claimed from before the worker sleeps.
    let recheck: Promise<void>[] = [];
    // The pause generation when the claim began: a change answered while the claim is out has aborted it, so the idle round after it does not wait for the next one.
    let claimGeneration = pauseChanged.signal;
    const claim = (): void => {
      const askedAt = performance.now();

      claimGeneration = pauseChanged.signal;
      const outBy = limits ? pendingInScope() : [];

      inflight = claims
        .next(leftOut())
        .then(
          async (job) => {
            idle = job === undefined;
            if (!job) {
              recheck = outBy;

              return;
            }

            const stopping = (): boolean => failure !== undefined || stuck !== undefined || options.signal?.aborted === true;
            // The pause is checked at the claim too: a driver whose `reserveAny` ignores `except`, or a pause that arrived while the claim was out, hands out a paused queue's job.
            // Checked before the limit's count, so a paused job uses no slot of the window, and again after it, which may have waited for the cache while the pause arrived:
            // a job caught there has used a slot, as a job given back at a stop has.
            const pausedBack = async (): Promise<void> => {
              if (!pausedHandedOut) {
                pausedHandedOut = true;
                guardedLog(() =>
                  this.#deps.logger.warn(
                    `The queue driver returned a job of the paused ${job.queue} queue (reserveAny ignored its \`except\`, or the pause arrived while the claim was out): the job went back with its attempt given back, and no job of a paused queue starts (logged once per run).`,
                    { queue: job.queue },
                  ),
                );
              }

              // One second, whatever `--sleep` says: a resume reaches the job within about that, and 0 would be claimed again at once by a driver that ignores `except`.
              await this.#giveBack(job, `the ${job.queue} queue is paused`, 1);
              // The driver ignored `except` when the paused queues did not change meanwhile: the next claim would hand out the next such job at once, so the loop naps first.
              if (claimGeneration === pauseChanged.signal) pausedNap = true;
            };

            if (!stopping() && paused.has(job.queue)) return pausedBack();
            const limit = limits?.queues.get(job.queue);

            // The count comes after the claim and before anything of the job: a job that starts has been counted, a stop that came meanwhile gives it back.
            if (!stopping() && limit && !(await gate(job, limit))) return;
            if (stopping()) await this.#giveBack(job, 'the worker was stopping');
            else if (paused.has(job.queue)) await pausedBack();
            else start(job, askedAt);
          },
          (error: unknown) => {
            failure ??= { job: undefined, error };
            drain.abort();
            halt.abort();
            wake();
          },
        )
        .finally(() => {
          inflight = undefined;
        });
    };
    /**
     * The end of a run: what it rejects with, and `onStuck` — once, whichever of the two ways to the end gets here first. With `onStuck` ending
     * the process, the other jobs have finished or are back in the queue with their attempts given back, unless the deadline came first.
     */
    const finish = (): WorkResult => {
      if (stuck) {
        if (failure && stuck.error.cause === undefined) stuck.error.cause = failure.error;
        if (!stuckReported) {
          stuckReported = true;
          options.onStuck?.(stuck.job, stuck.error);
        }

        throw stuck.error;
      }

      if (failure) throw failure.error;

      return result(interrupted ? 'interrupted' : 'stopped');
    };

    let blockWarned = false;
    let queuesWarned = false;
    /** An idle round that waits for a push: `true` when the driver's `wait` ran to its end or was cut short, `false` when it failed (the caller naps). */
    const blockForPush = async (generation: AbortSignal): Promise<boolean> => {
      const left = spans.maxTime === undefined ? Number.POSITIVE_INFINITY : spans.maxTime - (performance.now() - started) / 1000;
      const blockSeconds = Math.min(spans.block!, left);

      // Nothing left of `maxTime`: the loop ends the run at its next turn.
      if (blockSeconds <= 0) return true;
      // A queue kept out by a limit comes back when its shut ends, and nothing wakes the wait then: it lasts until the first of those ends at most. Never below 50 ms, so a
      // shut that is about to end makes a short wait and no busy loop.
      const shutEnd = firstWindowEnd(false);
      const seconds =
        shutEnd === undefined ? blockSeconds : Math.min(blockSeconds, Math.max(0.05, (shutEnd - performance.now()) / 1000));
      const named = options.queues ?? [];
      const every = named.length === 0 || named.includes('*');
      // A stop request, a failure, a freed slot or a restart ends the wait at once, as it ends a nap.
      // Aborted only when the wait overran its time by more than a second: the driver is told to let go of what it holds. Never after a regular end.
      const overran = new AbortController();
      const changes = claimGeneration;
      const ends = AbortSignal.any([halt.signal, generation, endingSet.signal, overran.signal, changes]);
      let failed = false;
      const warnOnce = (what: string): void => {
        failed = true;
        if (blockWarned) return;
        blockWarned = true;
        guardedLog(() =>
          this.#deps.logger.warn(
            `The queue driver ${what} This round sleeps ${spans.sleep}s instead; the next idle round waits again (logged once per run).`,
          ),
        );
      };
      // Only the queues neither a limit keeps out nor a pause: a push to one of them could not be claimed anyway, and a paused queue's marker would end
      // every wait at once. With none in the way a worker on every queue waits on every queue, new ones included; with one in the way it waits on the
      // queues the driver lists, less those.
      const out = leftOut();
      let open: readonly string[] | undefined;

      if (!every || out.size > 0) {
        let names: readonly string[] = named;

        if (every) {
          // The listing is bounded and ends with the wait: a stop request, a freed slot or a restart does not wait for a driver that hangs. A late answer is dropped.
          const listing = within(() => this.#deps.driver.queues(), LIMIT_CACHE_TIMEOUT_MS).then(
            (found) => ({ found }),
            (error: unknown) => ({ error }),
          );

          await waitFor([listing], [generation, endingSet.signal]);
          if (generation.aborted || endingSet.signal.aborted || halt.signal.aborted) return true;
          const listed = await listing;

          if ('error' in listed) {
            if (!queuesWarned) {
              queuesWarned = true;
              guardedLog(() =>
                this.#deps.logger.warn(
                  `Could not list the queues of the queue driver to wait on the ones that no limit keeps out and that are not paused: ${this.#message(listed.error)} The worker sleeps ${Math.max(1, spans.sleep)}s instead and tries again in the next idle round (logged once per run).`,
                ),
              );
            }

            await napFor(Math.max(1, spans.sleep) * 1000, generation, changes);

            return true;
          }

          names = listed.found;
        }

        open = names.filter((queue) => !out.has(queue));
        // Nothing left to wait on: sleep at most as long as `block` would have waited — a queue that is new under `*` must not wait for a window, and a resume ends it.
        if (open.length === 0) {
          await napFor(seconds * 1000, generation, changes);

          return true;
        }
      }

      const waiting = Promise.resolve()
        .then(() => this.#deps.driver.wait!(open, { seconds, signal: ends }))
        .catch((error: unknown) => {
          // A driver that rejects because it was told to end is no failure.
          if (!ends.aborted) warnOnce(`could not wait for a push: ${this.#message(error)}`);
        });
      // The worker bounds the wait itself: one that hangs past its time (a long poll on a half-open socket) would hold the worker, `maxTime` and all, for good.
      const until = performance.now() + seconds * 1000 + WAIT_OVERRUN_MS;
      let over = false;

      void waiting.then(() => void (over = true));
      // The look at the cache and at the memory goes on while the wait blocks, about once a second.
      const looking = observing() || spans.memoryBytes !== undefined;

      while (!over) {
        const piece = new AbortController();
        const remaining = until - performance.now();

        await waitFor(
          [waiting, pause(looking ? Math.min(remaining, RESTART_READ_EVERY_MS) : remaining, piece.signal)],
          [generation, endingSet.signal, changes],
        );
        piece.abort();
        if (over || generation.aborted || changes.aborted || endingSet.signal.aborted || halt.signal.aborted) break;
        if (performance.now() >= until) {
          overran.abort();
          warnOnce(`did not end its wait within its time (${seconds}s and a second more).`);
          break;
        }

        lookForEnd();
      }

      // Not awaited when the loop left early: the wait already holds `ends`, and a driver that ignores it must not keep a stop request waiting.
      return !failed;
    };

    /**
     * Sleeps `ms` in pieces of one read interval, so the look at the cache goes on; a freed slot, a restart or a stop ends it, and `changes` (a pause generation)
     * when the paused queues change. A nap that follows no claim must pass the current generation, not the last claim's: an aborted one would make it spin.
     */
    const napFor = async (ms: number, generation: AbortSignal, changes?: AbortSignal): Promise<void> => {
      const woken = new AbortController();
      let napped = false;
      const napping = sleep(ms, woken.signal).then(() => void (napped = true));

      while (!napped) {
        const piece = new AbortController();

        await waitFor(
          observing() ? [napping, pause(RESTART_READ_EVERY_MS, piece.signal)] : [napping],
          changes ? [generation, endingSet.signal, changes] : [generation, endingSet.signal],
        );
        piece.abort();
        if (napped || generation.aborted || changes?.aborted || endingSet.signal.aborted || halt.signal.aborted) break;
        lookForEnd();
      }

      woken.abort();
    };

    const main = async (): Promise<WorkResult> => {
      // A worker that starts claims only once it knows which queues are paused (at most `RESTART_READ_TIMEOUT_MS`): a pause set before it started holds for it too.
      const first = pauseReader.watch();

      if (first) await waitFor([first]);
      for (;;) {
        if (failure || stuck || options.signal?.aborted) break;
        if (inflight) {
          // A failing slot, a stop request or a stuck job ends this wait; the claim stays in flight (it may hang behind the failed one's lock).
          await waitFor([inflight], [slotEnded.signal]);
          continue;
        }

        const closed =
          options.maxJobs !== undefined && counts.processed + slots.size >= options.maxJobs
            ? 'max-jobs'
            : spans.maxTime !== undefined && performance.now() - started >= spans.maxTime * 1000
              ? 'max-time'
              : ending;

        if (closed) {
          // No new claim; what runs ends normally.
          if (slots.size === 0) return result(closed);
          await waitFor([], [slotEnded.signal]);
          continue;
        }

        lookForEnd();
        if (ending) continue;
        if (slots.size >= spans.concurrency) {
          // Busy slots: the signal is still looked for, so a restart that came meanwhile is known when the next slot frees up — before it claims.
          const woken = new AbortController();
          const look = observing() ? [pause(RESTART_READ_EVERY_MS, woken.signal)] : [];

          await waitFor(look, [slotEnded.signal, endingSet.signal]);
          woken.abort();
          continue;
        }

        if (limits) {
          startLooks();
          const stopped = blocked();

          if (stopped) {
            idle = false;
            // A look or a closing is out: it is waited for (it is bounded), not slept through — `--sleep=0` must not spin.
            if (stopped.pending.length > 0) {
              await waitFor(stopped.pending, [slotEnded.signal, endingSet.signal]);
              continue;
            }

            // A failed read or count says nothing about jobs: a `stopWhenEmpty` worker cannot call the queue empty, and says so — `run()` rejects with the
            // cache's error, as it does for a claim that fails — also when another queue of the list has a used-up window. Only a used-up window is "not empty", and waited for.
            if (options.stopWhenEmpty && (!stopped.full || failedOut() !== undefined)) {
              // Jobs that run now end as they would: a cache error never aborts them. The loop looks again after that (a shut that ran out is read anew).
              if (slots.size > 0) {
                await waitFor([], [slotEnded.signal]);
                continue;
              }

              failure ??= {
                job: undefined,
                error: failedOut() ?? new Error('A queue limit could not be checked: the cache failed.'),
              };
              drain.abort();
              halt.abort();
              wake();
              continue;
            }

            // Every queue this worker may take is out: no claim, a sleep to the first end of a window — whatever `--sleep` says, and never past `maxTime`.
            const left =
              spans.maxTime === undefined ? Number.POSITIVE_INFINITY : spans.maxTime * 1000 - (performance.now() - started);

            // A pause change ends it too: `blocked()` judged the paused queues as they are now, so the current generation (not the last claim's) cannot make it spin.
            await napFor(
              Math.max(0, Math.min((stopped.end ?? performance.now() + failedSeconds * 1000) - performance.now(), left)),
              slotEnded.signal,
              pauseChanged.signal,
            );
            continue;
          }
        }

        if (pausedNap) {
          pausedNap = false;
          // The current generation: a resume ends the nap, and it cannot spin on an aborted one.
          await napFor(1000, slotEnded.signal, pauseChanged.signal);
          continue;
        }

        if (!idle) {
          claim();
          continue;
        }

        // Nothing to claim. A running job may still hand a successor on, so it is waited for before the queue counts as empty.
        idle = false;
        // A look at a limit's counter is out: the queue it keeps out is claimed from, or not, once it has answered — a nap would delay that by `--sleep`.
        const looking = [...recheck, ...pendingInScope()];

        recheck = [];
        if (looking.length > 0) {
          // With another queue open the look races the usual nap: a look that hangs holds a push to an unlimited queue back for `--sleep` at most. When every queue
          // of the worker waits for a look, only the looks are waited for (bounded), so `--sleep=0` does not spin.
          const out = excluded();

          if (takesAny || listed.some((queue) => !out.has(queue))) {
            const woken = new AbortController();
            const napping = sleep(spans.sleep * 1000, woken.signal);

            await waitFor([...looking, napping], [slotEnded.signal, endingSet.signal]);
            woken.abort();
          } else await waitFor(looking, [slotEnded.signal, endingSet.signal]);
          continue;
        }

        if (options.stopWhenEmpty) {
          if (slots.size > 0) {
            await waitFor([], [slotEnded.signal]);
            continue;
          }

          // A queue kept out by a failing cache cannot be called empty: the run rejects with the cache's error (see above).
          const cacheError = failedOut();

          if (cacheError) {
            failure ??= { job: undefined, error: cacheError };
            drain.abort();
            halt.abort();
            wake();
            continue;
          }

          // A queue kept out because its window is used up is not empty: the jobs behind it start when the window ends.
          const windowEnd = firstWindowEnd(true);

          if (windowEnd === undefined) return result('empty');
          const left =
            spans.maxTime === undefined ? Number.POSITIVE_INFINITY : spans.maxTime * 1000 - (performance.now() - started);

          // A resume ends this nap too: the claim after it takes a new pause generation, so an aborted one cannot make it spin.
          await napFor(Math.max(0, Math.min(windowEnd - performance.now(), left)), slotEnded.signal, claimGeneration);
          continue;
        }

        // A slot that ends during the look wakes the pause too: both wait on the generation taken here.
        const generation = slotEnded.signal;

        await waitFor([others.look()], [generation, endingSet.signal]);
        // With `block`, the driver's `wait` replaces the nap; when it fails, this round naps as usual.
        let napNeeded = true;

        if (spans.block !== undefined) {
          napNeeded = !(await blockForPush(generation));
          // A `wait` that resolves at once (a fake, a driver that cannot block) must not spin on microtasks: timers, the restart look and signals need a turn.
          if (!napNeeded) await new Promise((resolve) => setImmediate(resolve));
        }

        if (!napNeeded) continue;
        // A long `--sleep` does not hold back the look at the cache: the nap is cut into pieces of one read interval.
        await napFor(spans.sleep * 1000, generation, claimGeneration);
      }

      // A stop request or a failure: no new claims; every running job gets its `stopTimeout` at the same time. A claim in flight is waited for
      // as long as that (and, with a stuck job, no longer than the deadline): it may hang, and what it returns late is given back.
      if (failure || stuck) drain.abort();
      const claimWait = inflight && bounded(inflight, spans.stopTimeout * 1000);

      await Promise.race([Promise.all([...[...slots].map((slot) => slot.done), claimWait]), deadline.promise]);

      return finish();
    };

    try {
      // The deadline ends the run wherever the loop is. `halt` already wakes every wait of the loop; this stays as a second way, so a wait added
      // later without `halt` cannot keep `onStuck` from running.
      return await Promise.race([main(), deadline.promise.then(finish)]);
    } finally {
      deadlineTimer?.clear();
      giveBackTimer?.clear();
      cleanup.abort();
    }
  }

  /** A job claimed that cannot run now (a failure or a stop came meanwhile, or its queue's limit is used up): back after `delaySeconds`, its attempt given back. A release that fails is logged, nothing more. */
  async #giveBack(reserved: ReservedJob, why: string, delaySeconds = 0): Promise<void> {
    try {
      await this.#deps.driver.release(reserved, delaySeconds, { refund: true });
    } catch (error) {
      guardedLog(() =>
        this.#deps.logger.warn(
          `Could not give back job ${reserved.id} of the ${reserved.queue} queue (${why}): ${this.#message(error)} It runs again after retryAfterSeconds.`,
          { queue: reserved.queue },
        ),
      );
    }
  }

  /** @internal Runs one claimed job to its outcome; `work()` and the test queue call it. */
  async process(reserved: ReservedJob, options: ProcessOptions = {}): Promise<Outcome> {
    // When the stop was asked for: from then on the attempt and a final `failed()` share one `stopTimeout`.
    let stoppedAt: number | undefined = options.signal?.aborted ? performance.now() : undefined;
    const tracking = new AbortController();

    options.signal?.addEventListener('abort', () => (stoppedAt ??= performance.now()), { once: true, signal: tracking.signal });
    const claim = this.#keep(reserved, options);

    try {
      return await this.#process(reserved, options, () => stoppedAt, claim);
    } catch (error) {
      // A stuck job sends no more heartbeats: its claim must run out on schedule, `onStuck` ends the process before that.
      if (error instanceof JobStuckError) claim.keeper?.halt();
      if (error instanceof JobStuckError) options.onStuck?.(reserved, error);
      throw error;
    } finally {
      claim.bound?.clear();
      claim.keeper?.halt();
      tracking.abort();
    }
  }

  /**
   * How long a lock of an app's own that guards one attempt holds, without being renewed (`JobMiddlewareContext.holdSeconds`): a claim,
   * or — with renewals, where an attempt may outlast it — as long as the attempt may run on: its timeout, the grace before the worker gives
   * up on it, and one claim more. With `concurrency` a stuck job keeps running while its neighbours are given back, until `onStuck` ends the
   * process shortly before its (renewed) claim runs out — at most `retryAfterSeconds` after the last renewal. The framework's own locks are
   * renewed with the claim instead (`AttemptLocks`) and take only a claim.
   */
  #holdSeconds(prepared: Extract<Prepared, { kind: 'ready' }>, grace: number, retryAfterSeconds: number): number {
    return this.#heartbeats() ? timeoutOf(prepared.job) + grace + retryAfterSeconds : retryAfterSeconds;
  }

  /** Whether this worker renews the claims of the jobs it runs: the driver can, the worker was not told otherwise, and the claim has a span. */
  #heartbeats(): boolean {
    return (
      this.#deps.heartbeat === true &&
      typeof this.#deps.driver.extend === 'function' &&
      this.#deps.retryAfterSeconds !== undefined
    );
  }

  /**
   * Starts the renewals of one job's claim, if there are any. The keeper starts here, in the worker's own call chain and not inside the
   * attempt: a transaction the job opens must not carry the renewals (they would sit uncommitted in it and the claim would run out).
   * It lives until the first outcome is about to be written — not until the handler's promise settles: a handler that ignores its
   * signal keeps its claim until the worker gives up on it.
   */
  #keep(reserved: ReservedJob, options: ProcessOptions): Claim {
    const lost = new AbortController();
    const retryAfterSeconds = this.#deps.retryAfterSeconds;

    if (!this.#heartbeats() || retryAfterSeconds === undefined)
      return { lost, keeper: undefined, locks: undefined, expired: false, bound: undefined };
    const locks = new AttemptLocks(lost.signal);
    let warned = false;
    const where = `job ${reserved.id} of the ${reserved.queue} queue`;
    const keeper = outsideTransaction(
      () =>
        new ClaimKeeper(this.#deps.driver, reserved, {
          retryAfterSeconds,
          since: options.claim?.askedAt ?? performance.now(),
          onRenewed: (end) => options.claim?.renewed?.(end),
          renewLocks: () => locks.renew(),
          onLost: () =>
            lost.abort(
              new JobClaimLostError(
                `The claim of ${where} is lost: no renewal confirmed it in time, or the driver reports that it is no longer held (another worker may hold the job). See docs/queues.md#timeouts-and-retryafterseconds.`,
              ),
            ),
          onError: (error) => {
            const first = !warned;

            warned = true;
            // The text is built inside the guard: an error that cannot be turned into text (no prototype) must not end the renewals.
            guardedLog(() => {
              const text = `Could not renew the claim of ${where}: ${this.#message(error)} It is tried again shortly; the claim is given up if no renewal succeeds in time.`;

              return first ? this.#deps.logger.warn(text, { queue: reserved.queue }) : this.#deps.logger.debug(text);
            });
          },
        }),
    );
    const claim: Claim = { lost, keeper, locks, expired: false, bound: undefined };
    // What comes before the attempt has no timeout of its own, and the renewals go on meanwhile: an attempt that does not start in time ends them
    // and gives the claim up — a hung call must not hold the job for ever. Reading the record may take one claim (`retryAfterSeconds`, from the
    // claim); after that the listeners of JobProcessing and the cache may take until the job's timeout plus the stop timeout, from the claim.
    // The bound ends with the decision (`#holds`, `#refundable`), or with the start of the attempt.
    const claimedAt = options.claim?.askedAt ?? performance.now();
    let limit = retryAfterSeconds * 1000;
    let timer: { clear(): void } | undefined;
    const arm = (ms: number): void => {
      timer?.clear();
      timer = longTimeout(
        () => {
          claim.expired = true;
          keeper.expire();
          guardedLog(() =>
            this.#deps.logger.warn(
              `Dropped ${where}: it did not start within ${Math.round(limit / 1000)}s of its claim — reading the record, a listener of JobProcessing or the cache hangs. The claim is given up and the job runs again after retryAfterSeconds.`,
              { queue: reserved.queue },
            ),
          );
        },
        ms,
        { unref: true },
      );
    };

    arm(limit - (performance.now() - claimedAt));
    claim.bound = {
      rearm: (ms) => {
        limit = ms + (performance.now() - claimedAt);
        arm(ms);
      },
      clear: () => timer?.clear(),
    };

    return claim;
  }

  /**
   * The last check before an outcome is written: the renewals stop and one in flight is waited for, so none can land after a refunding
   * release (the next claim carries the same token). `false` when the claim is lost — then nothing is written for the job.
   */
  async #holds(claim: Claim): Promise<boolean> {
    // The decision is made: what bounded the time before it has done its work.
    claim.bound?.clear();
    if (!claim.keeper) return true;
    await claim.keeper.stop();

    return !claim.keeper.lost;
  }

  /**
   * Before a refunding release of a claim that waited: waits for a renewal in flight, and says whether the job may be given back. It may not
   * when the driver answered `false`, or a renewal is still out — it could land after the release. The age of the claim is not judged here
   * (the caller compares `claim.end` itself): a claim that waited is exactly the one whose deadline has passed.
   */
  async #refundable(claim: Claim): Promise<boolean> {
    claim.bound?.clear();
    if (!claim.keeper) return true;
    await claim.keeper.stop({ checkClock: false });

    return !claim.keeper.refused && !claim.keeper.abandoned;
  }

  /** The attempt ended without a claim: the worker can no longer vouch for it, so it writes nothing — the job runs again, or already has. */
  #lost(reserved: ReservedJob, name: string, claim?: Claim, interrupted = false): Outcome {
    // A claim that gave itself up before the start said so already.
    if (!claim?.expired)
      guardedLog(() =>
        this.#deps.logger.warn(
          `Dropped ${name} (job ${reserved.id} of the ${reserved.queue} queue): its claim is lost, so this worker records nothing for it — the job runs again, or already has.`,
          { queue: reserved.queue },
        ),
      );

    // An attempt the worker stopped still runs in this process, as one it gave back would: the run must end as interrupted, so `queue:work` exits once the app is down.
    return interrupted ? 'interrupted' : 'lost';
  }

  async #process(
    reserved: ReservedJob,
    options: ProcessOptions,
    stoppedAt: () => number | undefined,
    claim: Claim,
  ): Promise<Outcome> {
    const stopTimeout = stopTimeoutOf(options);
    const claimedAt = options.claim?.askedAt ?? performance.now();
    const { runner } = this.#deps;
    const prepared = await runner.prepare(reserved.payload).catch((error: unknown): Prepared => ({
      kind: 'poison',
      record: undefined,
      reason: `The record could not be prepared: ${this.#message(error)}`,
    }));
    const attempt = { attempt: reserved.attempts, queue: reserved.queue, connection: this.#deps.connection };

    if (prepared.kind === 'poison') {
      if (!(await this.#holds(claim))) return this.#lost(reserved, prepared.record?.job ?? prepared.identity?.job ?? '?', claim);
      const error = new Error(prepared.reason);
      const fail = () => this.#fail(reserved, prepared.record, error, ' at once (it cannot run)', undefined, prepared.identity);

      await (prepared.record ? runner.unrunnable(prepared.record, attempt, error, fail) : fail());

      return 'failed';
    }

    if (prepared.kind === 'foreign') return this.#hold(reserved, prepared, attempt, claim);
    const { record } = prepared;

    // A job that comes back more often than it may — its worker died during each attempt — fails instead of looping.
    if (reserved.attempts > record.tries) {
      // A member that no store of this connection can count waits like a member that is about to run (see `#batchState`): failing it here would end it uncounted for a worker that could have counted it.
      if (record.batch !== undefined) {
        const read = await this.#batchState(reserved, prepared, attempt, claim);

        if ('outcome' in read) return read.outcome;
      }

      if (!(await this.#holds(claim))) return this.#lost(reserved, record.job, claim);
      await this.#fail(
        reserved,
        record,
        new Error(
          `${record.job} has been attempted ${reserved.attempts - 1} times without finishing (its worker stopped during each); it may run ${record.tries}.`,
        ),
        '',
        undefined,
        undefined,
        undefined,
        { prepared, grace: stopTimeout, signal: options.signal, stoppedAt },
      );

      return 'failed';
    }

    // A member of a batch counts to it only through its settlement, and a cancelled batch skips it: the gate settles that before the job runs.
    let settles = false;

    if (record.batch !== undefined) {
      const gate = await this.#batchGate(reserved, prepared, attempt, claim);

      if ('outcome' in gate) return gate.outcome;
      settles = gate.settles;
    }

    // The parent of a flow runs only when its flow allows it: a failed or cancelled flow fails it without a run.
    if (record.parentOf !== undefined) {
      const gate = await this.#flowGate(reserved, prepared, attempt, claim, {
        prepared,
        grace: stopTimeout,
        signal: options.signal,
        stoppedAt,
      });

      if (gate !== undefined) return gate.outcome;
    }

    // The job's identity is bound, not passed: a call's context cannot carry the framework's `job`, `jobId` and `attempt`.
    const logger = this.#deps.logger.child({ job: record.job, jobId: record.uuid, attempt: reserved.attempts });
    const base = { queue: reserved.queue };
    // How long the start of the attempt may take, from the claim.
    const limit = (timeoutOf(prepared.job) + stopTimeout) * 1000;
    // A claim that waited (behind another job's transaction, for a pool connection) may be about to run out: the attempt could still be running
    // when another worker takes the job. Back with the attempt given back, and a pause so the jobs behind it are taken first. A claim that did
    // not wait always runs — the start check covers it.
    const margin = this.#margin();

    if (options.claim && margin !== undefined) {
      const now = performance.now();
      // With renewals the attempt needs only time for the first one; without, the whole attempt must fit into what is left.
      const needed = claim.keeper
        ? 2 * heartbeatInterval(this.#deps.retryAfterSeconds!) + margin
        : (timeoutOf(prepared.job) + stopTimeout) * 1000 + margin;

      if (now - options.claim.askedAt >= margin && options.claim.end - now <= needed) {
        if (!(await this.#refundable(claim))) return this.#lost(reserved, record.job, claim);
        await this.#deps.driver.release(reserved, 1, { refund: true });
        if (!this.#warnedWaitingAbout(record.uuid)) {
          const need = claim.keeper
            ? `the first renewal of the claim needs time to land (${Math.round((needed - margin) / 1000)}s)`
            : `the job may take its timeout plus the stop timeout (${Math.round((needed - margin) / 1000)}s)`;

          guardedLog(() =>
            logger.warn(
              `Gave ${record.job} back without running it: its claim waited ${Math.round((now - options.claim!.askedAt) / 1000)}s and has ${Math.round((options.claim!.end - now) / 1000)}s left, but ${need} and the worker keeps a margin of ${Math.round(margin / 1000)}s. It runs again in 1s; if this repeats, claiming is too slow — see docs/queues.md#running-jobs-at-once.`,
              base,
            ),
          );
        }

        return 'returned';
      }
    }

    // Lost while the job was being prepared: it never starts.
    if (claim.keeper?.lost) return this.#lost(reserved, record.job, claim);
    guardedLog(() => logger.info(`Processing ${record.job}`, base));
    // The attempt may take its timeout plus the stop timeout to start, counted from the claim.
    claim.bound?.rearm(limit - (performance.now() - claimedAt));
    try {
      await this.#emit(new JobProcessing({ ...this.#about(reserved, record), attempt: reserved.attempts }));
    } finally {
      claim.bound?.clear();
    }

    // Lost while the listeners and the cache were called (a claim that lost its renewals, or gave itself up): the job never starts.
    if (claim.keeper?.lost) return this.#lost(reserved, record.job, claim);
    const started = performance.now();
    const settled = await this.#attempt(reserved, prepared, options, stopTimeout, claim);
    const ms = Math.round(performance.now() - started);
    const context = { ...base, ms };

    // Every outcome below writes to the driver (release, fail, ack): the renewals end first, and a claim that is lost gets none of them.
    if (!(await this.#holds(claim))) return this.#lost(reserved, record.job, claim, settled.kind === 'interrupted');

    switch (settled.kind) {
      case 'interrupted':
        // Asked to stop and the job did not finish in time: back to the queue at once, for another worker. The stop was the
        // worker's, not the job's: the attempt is given back, or a job with a single try would fail on the next worker.
        await this.#deps.driver.release(reserved, 0, { refund: true });
        guardedLog(() =>
          logger.warn(
            `Released ${record.job}: the worker is stopping and the job did not finish within the stop timeout`,
            context,
          ),
        );
        await this.#emit(
          new JobReleased({
            ...this.#about(reserved, record),
            attempt: reserved.attempts,
            delaySeconds: 0,
            reason: 'stopping',
            ms,
          }),
        );

        return 'interrupted';
      case 'error':
        // `job.once` on a key another attempt runs right now: this attempt never got to it — back to the queue, the attempt given back.
        if (isThrown(settled.error, JobOnceBusyError)) {
          await this.#deps.driver.release(reserved, ONCE_BUSY_DELAY, { refund: true });
          const { error } = settled;

          guardedLog(() =>
            logger.info(
              `Released ${record.job}: ${this.#message(error)} It runs again in ${ONCE_BUSY_DELAY}s, without using up a try.`,
              context,
            ),
          );
          await this.#emit(
            new JobReleased({
              ...this.#about(reserved, record),
              attempt: reserved.attempts,
              delaySeconds: ONCE_BUSY_DELAY,
              reason: 'busy',
              ms,
            }),
          );

          return 'released';
        }

        return this.#retryOrFail(reserved, prepared, settled.error, ms, 'error', {
          prepared,
          grace: stopTimeout,
          signal: options.signal,
          stoppedAt,
        });
      case 'done':
        break;
    }

    const requested: Requested | undefined = settled.requested;

    if (requested?.kind === 'release') {
      const uncounted = requested.uncounted === true;

      // Released on its last attempt (by the job, or a middleware like withoutOverlapping): no attempt is left to run it. A release that does not count never used this one.
      if (!uncounted && reserved.attempts >= record.tries) {
        await this.#fail(
          reserved,
          record,
          new Error(
            `${record.job} was released on its last attempt (${reserved.attempts} of ${record.tries}) — give it more tries if it waits for something.`,
          ),
          '',
          ms,
          undefined,
          undefined,
          { prepared, grace: stopTimeout, signal: options.signal, stoppedAt },
        );

        return 'failed';
      }

      const retryFor = retryForOf(prepared.job);

      if (
        retryFor !== undefined &&
        this.#deps.clock.now() + Math.round(requested.delay * 1000) >= record.dispatchedAt + retryFor * 1000
      ) {
        await this.#fail(
          reserved,
          record,
          new Error(`${record.job} was released, but its retryFor of ${retryFor}s ends before the next attempt.`),
          '',
          ms,
          undefined,
          undefined,
          { prepared, grace: stopTimeout, signal: options.signal, stoppedAt },
        );

        return 'failed';
      }

      const availableAt = this.#deps.clock.now() + Math.round(requested.delay * 1000);

      // The claim is held here (`#holds`): a refund gives back this attempt of this claim only, the same as for a busy `job.once`.
      await this.#deps.driver.release(reserved, requested.delay, uncounted ? { refund: true, availableAt } : { availableAt });
      guardedLog(() =>
        logger.info(
          `Released ${record.job} (${uncounted ? (requested.reason === 'throttled' ? 'paused after errors' : 'rate limited') : 'by the job'}), again in ${requested.delay}s${uncounted ? ', without using up a try' : ''}`,
          context,
        ),
      );
      await this.#emit(
        new JobReleased({
          ...this.#about(reserved, record),
          attempt: reserved.attempts,
          delaySeconds: requested.delay,
          reason: requested.reason ?? 'job',
          ms,
        }),
      );

      return 'released';
    }

    if (requested?.kind === 'fail') {
      await this.#fail(
        reserved,
        record,
        typeof requested.reason === 'string' ? new Error(requested.reason) : requested.reason,
        ' (by the job)',
        ms,
        undefined,
        undefined,
        { prepared, grace: stopTimeout, signal: options.signal, stoppedAt },
      );

      return 'failed';
    }

    // Success hands the chain on — together with the acknowledgement (one atomic step of the driver). A discarded job
    // ends its chain: what comes next was waiting for it.
    const next = requested?.kind === 'discard' ? undefined : nextInChain(record, this.#deps.clock.now());

    if (requested === undefined && settled.resultError) {
      // A retry would repeat the job's side effects and return the same value: no more attempts.
      await this.#fail(reserved, record, settled.resultError, ' at once (its result cannot be kept)', ms, undefined, undefined, {
        prepared,
        grace: stopTimeout,
        signal: options.signal,
        stoppedAt,
      });

      return 'failed';
    }

    // A job that succeeded or discarded itself ends for its batch as succeeded; release and retry never reach here.
    const batch = settles ? this.#batchSettlement(record, 'succeeded') : undefined;
    const kept =
      requested === undefined && settled.result !== undefined && (await this.#storeKeepsResults(record.job, settled.result.id))
        ? settled.result
        : undefined;
    const pushes = next
      ? [
          {
            queue: reserved.queue,
            payload: next,
            delaySeconds: 0,
            ...(record.chain?.[0]?.priority ? { priority: record.chain[0].priority } : {}),
          },
        ]
      : [];
    // The parent of a flow that ran (or discarded itself) tells the flow so with its acknowledgement: the flow is needed no longer. Its gate found the store.
    let acknowledged: boolean;
    let lostEntry = false;

    try {
      acknowledged = await this.#settled(
        record,
        batch,
        (given) => (given ? this.#deps.driver.ack(reserved, pushes, given) : this.#deps.driver.ack(reserved, pushes)),
        kept,
        record.parentOf,
      );
    } catch (refused) {
      // The job ran, and its work is done: running it again on this release would repeat it without the store ever counting it. So it is acknowledged without its count (with its chain and its result),
      // and an entry of the failed jobs says why, written before the acknowledgement: `queue:retry` runs the job once more and counts it, once every worker reads the batch. Nothing is written when
      // the entry cannot be, and the claim stays held then. Anything but a `BatchRefusedError` is the caller's.
      if (!(refused instanceof BatchRefusedError) || batch === undefined) throw refused;
      const reason = this.#message(refused);
      // The entry holds the record as it was queued, batch included, so that `queue:retry` finds the batch. Its chain is left out when the acknowledgement below hands it on: a retry would hand it on again.
      const entry = {
        uuid: record.uuid,
        connection: this.#deps.connection,
        queue: reserved.queue,
        job: record.job,
        payload: withOutcome(pushes.length > 0 ? withoutChain(reserved.payload) : reserved.payload, 'succeeded'),
        exception: describeError(
          new Error(
            `${record.job} ran successfully, but its store refused to count it for its batch (${reason}): queue:retry once every worker runs the newer release, which runs the job again and counts it (a worker skips it instead and counts it as ended once the batch is cancelled).`,
          ),
          this.#redactor,
        ),
        failedAt: this.#deps.clock.now(),
      };

      await this.#deps.failed.record(entry);
      // An acknowledgement that does not go through (a lost claim, a store that fails) leaves the entry: the worker that holds the job then, or this one on its next claim, may count it,
      // and then the entry is stale and a retry runs the job once more. Removing it is not safe — entries are written and removed by uuid, so a removal could take an entry another
      // worker wrote after this one, the only way left to retry a job it failed. Once too often beats lost.
      try {
        acknowledged = await this.#settled(
          record,
          undefined,
          (given) => (given ? this.#deps.driver.ack(reserved, pushes, given) : this.#deps.driver.ack(reserved, pushes)),
          kept,
        );
      } catch (error) {
        guardedLog(() =>
          logger.warn(
            `${record.job} could not be acknowledged without its count — the entry of the failed jobs written for it may be stale, and queue:retry would run it once more`,
            context,
          ),
        );
        throw error;
      }

      lostEntry = !acknowledged;
      const outcome = acknowledged
        ? 'the job ran and is acknowledged without its count'
        : 'the job ran, and its claim was lost before it could be acknowledged without its count';

      if (!this.#warnedAbout(`settlement:${batch.id}`))
        guardedLog(() =>
          logger.warn(
            `The store refused to count ${record.job} for the batch ${batch.id} (${reason}) — ${outcome}, and an entry of the failed jobs says why: queue:retry it once every worker runs the newer release. It runs again then, so make it safe to run twice; once the batch is cancelled, a worker skips it instead and counts it as ended.`,
            context,
          ),
        );
    }

    if (!acknowledged) {
      // Another worker holds the job now: it acknowledges, frees the unique lock and hands the chain on.
      const stale = lostEntry
        ? ` — the entry of the failed jobs written for it may be stale, and queue:retry would run it once more`
        : '';

      guardedLog(() =>
        logger.warn(
          `${record.job} finished after its claim expired (retryAfterSeconds) — another worker may have run it as well${stale}`,
          context,
        ),
      );
    } else {
      await this.#releaseUnique(record, 'done');
    }

    const dropped =
      requested?.kind === 'discard' && record.chain?.length ? ` (and the ${record.chain.length} job(s) chained after it)` : '';

    if (requested?.kind === 'discard')
      guardedLog(() =>
        logger.info(`Discarded ${record.job}${dropped}${requested.reason ? `: ${requested.reason}` : ''}`, context),
      );
    else guardedLog(() => logger.info(`Processed ${record.job}`, context));
    await this.#emit(
      new JobProcessed({
        ...this.#about(reserved, record),
        attempt: reserved.attempts,
        ms,
        discarded: requested?.kind === 'discard',
      }),
    );
    if (acknowledged && next) {
      const queued = (parseRecord(next) as { record: JobRecord }).record;

      await this.#emit(
        new JobQueued({
          connection: this.#deps.connection,
          queue: reserved.queue,
          job: queued.job,
          jobId: queued.uuid,
          delaySeconds: 0,
        }),
      );
    }

    return 'processed';
  }

  /**
   * The state of the batch of `prepared`'s record, or the outcome of holding the job when that cannot be read: the connection keeps no batches (a deploy may be in between), or the store
   * cannot read the batch (a format of a newer release, a broken batch). A held job is given back with its attempt refunded, for a worker that can count it; the hold ends after six hours (see `#hold`).
   * Both the gate and a job that comes back past its tries ask it, so such a job waits for the same worker instead of failing uncounted.
   */
  async #batchState(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'ready' }>,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    claim: Claim,
  ): Promise<{ readonly outcome: Outcome } | { readonly stored: StoredBatchState | undefined }> {
    const { record } = prepared;
    const hold = async (reason: string): Promise<{ readonly outcome: Outcome }> => ({
      outcome: await this.#hold(reserved, { kind: 'foreign', reason, envelope: envelopeOf(record), record }, attempt, claim),
    });
    const store = await this.#deps.driver.composition?.();

    if (store === undefined)
      return hold(
        `${record.job} belongs to a batch, but the ${this.#deps.connection} queue connection keeps no batches: ${await noStoreReason(this.#deps.driver)} It waits for a worker whose connection does.`,
      );
    try {
      return { stored: await readState(store, record.batch!.id) };
    } catch (error) {
      // A batch the store cannot read is never touched: held until a worker that can read it runs the job.
      if (!(error instanceof QueueError) && !(error instanceof BatchRefusedError)) throw error;

      return hold(error.message);
    }
  }

  /**
   * The check every member of a batch passes before it runs. Its membership must read as the record's own (a member names its own id), else it
   * fails at once, unsettled. A connection with no store for batches (missing tables, a driver without one) holds the job like a record of a
   * newer version, naming the connection: a deploy may be in between. So does a batch the store cannot read (a format of a newer release, or a
   * stored batch that is broken): it is never touched. A batch that is gone (deleted or pruned) ends the job without running it and without a settlement
   * (one warning per batch), so pruning an unfinished or cancelled batch removes its waiting members; a cancelled one skips the job and counts it as ended.
   * A retry of a failure (its record says `outcome: 'failed'`) is counted as failed by a cancelled batch instead, without running, and keeps its entry of the
   * failed jobs: a skip would count a job that never succeeded as ended, and would leave its entry stale or, where `queue:retry` removed it, leave none. Anything else settles.
   */
  async #batchGate(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'ready' }>,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    claim: Claim,
  ): Promise<{ readonly outcome: Outcome } | { readonly settles: boolean }> {
    const { record } = prepared;
    const batch = record.batch!;

    if (this.#batchSettlement(record, 'succeeded') === undefined) {
      if (!(await this.#holds(claim))) return { outcome: this.#lost(reserved, record.job, claim) };
      await this.#fail(
        reserved,
        record,
        new Error(`${record.job} names a batch member that is not its own id, so no batch could count it.`),
        ' at once (its batch cannot be settled)',
      );

      return { outcome: 'failed' };
    }

    const read = await this.#batchState(reserved, prepared, attempt, claim);

    if ('outcome' in read) return read;
    const gate = batchGateOf(read.stored);

    if (gate === 'gone')
      return this.#endUnrun(
        reserved,
        record,
        undefined,
        `The batch ${batch.id} of ${record.job} is gone (deleted or pruned): the job is dropped without running.`,
        claim,
        batch.id,
        attempt,
      );
    if (gate === 'run') return { settles: true };
    if (record.outcome === 'failed') {
      let written: FailedJob | undefined;

      return this.#endUnrun(
        reserved,
        record,
        this.#batchSettlement(record, 'failed')!,
        `Counted ${record.job} as failed without running it: it was retried after it failed, and its batch ${batch.id} was cancelled`,
        claim,
        batch.id,
        attempt,
        {
          quiet: true,
          before: async () => {
            written = await this.#keepFailedEntry(reserved, record, batch.id);
          },
          after: () => this.#dropUncountedEntry(record, batch.id, written!),
        },
      );
    }

    return this.#endUnrun(
      reserved,
      record,
      this.#batchSettlement(record, 'skipped')!,
      `Skipped ${record.job}: its batch ${batch.id} was cancelled`,
      claim,
      batch.id,
      attempt,
      { quiet: true },
    );
  }

  /**
   * Writes the entry of the failed jobs for a retried failure that its cancelled batch counts as failed without a run, before the count: the error of the entry
   * that `queue:retry` kept, else a line that says why. Written anew either way, so that a `queue:retry` that removes the entry it read after its push leaves this one on the built-in stores, which remove only an unchanged entry.
   */
  async #keepFailedEntry(reserved: ReservedJob, record: JobRecord, batch: string): Promise<FailedJob> {
    const kept = await this.#deps.failed.find(record.uuid);
    const entry: FailedJob = {
      uuid: record.uuid,
      connection: this.#deps.connection,
      queue: reserved.queue,
      job: record.job,
      payload: reserved.payload,
      exception:
        kept?.exception ??
        describeError(
          new Error(
            `${record.job} failed, and queue:retry queued it again while its batch ${batch} was cancelled: it is counted as failed without running.`,
          ),
          this.#redactor,
        ),
      failedAt: this.#deps.clock.now(),
    };

    await this.#deps.failed.record(entry);

    return entry;
  }

  /**
   * After the count of `#keepFailedEntry`: a batch that does not list the job as failed counted it as ended before (a copy of the retry ran and succeeded, or
   * the entry was stale), and the failed count changed nothing. The entry written for it would then outlive any retry, so it goes again while it is unchanged.
   * Only the built-in stores remove an entry by its content; an entry of another store, or a batch that cannot be read or lists fewer ids than it counts, stays.
   */
  async #dropUncountedEntry(record: JobRecord, batch: string, entry: FailedJob): Promise<void> {
    const store = this.#deps.failed;

    if (!(store instanceof DatabaseFailedJobStore || store instanceof MemoryFailedJobStore)) return;
    let found;

    try {
      found = await (await this.#deps.driver.composition?.())?.find(batch);
    } catch {
      return;
    }

    if (found === undefined || found.failedJobIds.includes(record.uuid) || found.failedJobIds.length < found.failedJobs) return;
    await store.forgetIfUnchanged(entry);
  }

  /**
   * The check the parent of a flow passes before it runs, after the check of its own batch if it is a member of one. A connection with no store (a missing table, a driver without one) or a flow the store cannot read holds the parent like a record of a newer version,
   * as for a member of a batch. A flow that is gone (deleted or pruned) ends the parent without running it (one warning per flow): a parent never runs without proof that its flow let it. A flow that has children that have not ended and is not cancelled holds the parent too. A cancelled flow, whether by a failed child or by `cancelBatch`,
   * fails the parent for good without running it: it is recorded as failed, `failed()` runs and `JobFailed` fires. A finished flow runs it. `undefined` means: run. The parent of a nested flow ends for the flow around it as any member does:
   * failed when it fails here or its flow is gone, so the outer parent never waits for it.
   */
  async #flowGate(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'ready' }>,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    claim: Claim,
    final: FinalContext,
  ): Promise<{ readonly outcome: Outcome } | undefined> {
    const { record } = prepared;
    const flow = record.parentOf!;
    const hold = async (reason: string): Promise<{ readonly outcome: Outcome }> => ({
      outcome: await this.#hold(reserved, { kind: 'foreign', reason, envelope: envelopeOf(record), record }, attempt, claim),
    });
    const store = await this.#deps.driver.composition?.();

    if (store === undefined)
      return hold(
        `${record.job} is the parent of a flow, but the ${this.#deps.connection} queue connection keeps no flows: ${await noStoreReason(this.#deps.driver)} It waits for a worker whose connection does.`,
      );
    let stored;

    try {
      stored = await store.find(flow);
    } catch (error) {
      // A flow the store cannot read is never touched: held until a worker that can read it runs the parent.
      if (!(error instanceof QueueError)) throw error;

      return hold(error.message);
    }

    const gate = flowGateOf(flow, record.job, stored);

    if (gate.action === 'gone') {
      // The parent of a nested flow is a child of the flow around it: it counts there as failed, so that the outer parent does not wait for ever.
      const counted = this.#batchSettlement(record, 'failed');

      return this.#endUnrun(
        reserved,
        record,
        counted,
        `The flow ${flow} of ${record.job} is gone (deleted or pruned), or is no flow: the parent is dropped without running${counted === undefined ? '' : ` and counted as failed in its outer flow ${record.batch!.id}`}.`,
        claim,
        flow,
        attempt,
      );
    }

    if (gate.action === 'hold')
      return hold(
        `${record.job} is the parent of the flow ${flow}, which still has children that have not ended. It waits until they have.`,
      );
    if (gate.action === 'run') return undefined;
    if (!(await this.#holds(claim))) return { outcome: this.#lost(reserved, record.job, claim) };
    await this.#fail(
      reserved,
      record,
      new FlowFailedError(gate.message, gate.ids),
      ' at once (its flow did not complete)',
      undefined,
      undefined,
      undefined,
      final,
    );

    return { outcome: 'failed' };
  }

  /**
   * Ends a job of a batch or flow without running it: acknowledged, with `settlement` when it is to count, reported as discarded. `warnKey` names the batch or flow that a missing one warns about, once.
   * `quiet`: the batch's own doing (a cancel), logged as information. `before` runs once the claim is known to be held, before the acknowledgement; `after` once
   * this worker acknowledged the job.
   */
  async #endUnrun(
    reserved: ReservedJob,
    record: JobRecord,
    settlement: BatchSettlement | undefined,
    message: string,
    claim: Claim,
    warnKey: string,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    options: {
      readonly quiet?: boolean;
      readonly before?: () => Promise<void>;
      readonly after?: () => Promise<void>;
    } = {},
  ): Promise<{ readonly outcome: Outcome }> {
    if (!(await this.#holds(claim))) return { outcome: this.#lost(reserved, record.job, claim) };
    await options.before?.();
    const logger = this.#deps.logger.child({ job: record.job, jobId: record.uuid, attempt: reserved.attempts });
    // A parent that is a member of an outer flow ends here too (skipped or dropped): its own flow is told so, and its children's results are no longer waited for.
    let acknowledged: boolean;

    try {
      acknowledged = await this.#settled(
        record,
        settlement,
        (given) => this.#deps.driver.ack(reserved, [], given),
        undefined,
        record.parentOf,
      );
    } catch (error) {
      // The job never ran, so waiting costs nothing: held with its attempt given back for a worker that can count it, and failed uncounted once the hold ends (see `#hold`).
      if (!(error instanceof BatchRefusedError)) throw error;

      return {
        outcome: await this.#hold(
          reserved,
          { kind: 'foreign', reason: error.message, envelope: envelopeOf(record), record },
          attempt,
          claim,
        ),
      };
    }

    if (acknowledged) {
      await this.#releaseUnique(record, 'done');
      await options.after?.();
    } else
      guardedLog(() =>
        logger.warn(
          `${record.job} was dropped after its claim expired (retryAfterSeconds) — another worker may have run it as well`,
          { queue: reserved.queue },
        ),
      );
    // Without a settlement, or with a failure, the batch or flow is gone: one warning for it. A job the cancelled batch skips or counts as failed is its own doing.
    if (options.quiet !== true) {
      if (!this.#warnedAbout(warnKey)) guardedLog(() => logger.warn(message, { queue: reserved.queue }));
    } else guardedLog(() => logger.info(message, { queue: reserved.queue }));
    await this.#emit(new JobProcessed({ ...this.#about(reserved, record), attempt: reserved.attempts, ms: 0, discarded: true }));

    return { outcome: 'processed' };
  }

  /**
   * Writes an acknowledgement or a failure with its settlement. A store that says the settlement can never be written (a `QueueError`) writes nothing and keeps
   * the claim, so the same call goes again without the batch part, with one warning per batch: otherwise the job would be claimed, refused and claimed
   * again for ever. Anything else is the caller's, a `BatchRefusedError` among it (a store that cannot count the job now but a newer release could): the claim stays held, and the caller
   * decides what the job does (`#fail` and the acknowledgement of a job that ran each answer it their own way). The note `parentOf` on a flow is left out for either refusal: the flow is then
   * pruned like one whose parent has not ended. `result` keeps a result that rides along.
   */
  async #settled(
    record: JobRecord | undefined,
    batch: BatchSettlement | undefined,
    write: (settlement: Settlement | undefined) => Promise<boolean>,
    result?: Settlement['result'],
    parentOf?: string,
  ): Promise<boolean> {
    const given: Settlement | undefined =
      batch === undefined && result === undefined && parentOf === undefined
        ? undefined
        : {
            ...(batch === undefined ? {} : { batch }),
            ...(result === undefined ? {} : { result }),
            ...(parentOf === undefined ? {} : { parentOf }),
          };
    const part = (kept: { batch?: BatchSettlement; flow?: string }): Settlement | undefined =>
      kept.batch === undefined && result === undefined && kept.flow === undefined
        ? undefined
        : {
            ...(kept.batch === undefined ? {} : { batch: kept.batch }),
            ...(result === undefined ? {} : { result }),
            ...(kept.flow === undefined ? {} : { parentOf: kept.flow }),
          };
    const warn = (id: string, error: Error, flow: boolean) => {
      const what = flow
        ? `to note the end of ${record?.job ?? 'a parent job'} on the flow ${id}`
        : `to count ${record?.job ?? 'a job'} for the batch ${id}`;
      const then = flow
        ? 'the job ends, and the flow is kept as if its parent had not ended'
        : 'the job ends without being counted';

      if (!this.#warnedAbout(`settlement:${id}`))
        guardedLog(() =>
          this.#deps.logger
            .child({ job: record?.job, jobId: record?.uuid })
            .warn(`The store refused ${what} (${this.#message(error)}) — ${then}.`),
        );
    };
    // A refused note on a flow only changes when the flow is pruned (as one whose parent has not ended), so it is dropped for either refusal. A batch part is dropped only when it can never be written (a `QueueError`):
    // a `BatchRefusedError` of the batch part goes to the caller, whose write without it leaves the note out as well.
    const refusal = (error: unknown): error is QueueError | BatchRefusedError =>
      error instanceof QueueError || error instanceof BatchRefusedError;

    try {
      return await write(given);
    } catch (first) {
      if (!refusal(first)) throw first;
      // The worker cannot tell which part a refusal came from: a part is blamed only once the write without it has gone through.
      if (parentOf === undefined) {
        if (batch === undefined || first instanceof BatchRefusedError) throw first;
        const written = await write(part({}));

        warn(batch.id, first, false);

        return written;
      }

      if (batch === undefined) {
        const written = await write(part({}));

        warn(parentOf, first, true);

        return written;
      }

      // The batch is the greater part, so the flow is tried without first.
      let second: QueueError;

      try {
        const written = await write(part({ batch }));

        warn(parentOf, first, true);

        return written;
      } catch (error) {
        if (!(error instanceof QueueError)) throw error;
        second = error;
      }

      let third: QueueError | BatchRefusedError;

      try {
        const written = await write(part({ flow: parentOf }));

        warn(batch.id, second, false);

        return written;
      } catch (error) {
        if (!refusal(error)) throw error;
        third = error;
      }

      const written = await write(part({}));

      warn(batch.id, second, false);
      warn(parentOf, third, true);

      return written;
    }
  }

  /** How `record` ended for its batch, or `undefined` when it has none or the record's membership does not read as its own (a member is its own id, a UUID). */
  #batchSettlement(record: JobRecord | undefined, outcome: BatchSettlement['outcome']): BatchSettlement | undefined {
    const batch = record?.batch;

    if (
      record === undefined ||
      batch === undefined ||
      !isCompositionId(batch.id) ||
      !isCompositionId(record.uuid) ||
      batch.member !== record.uuid
    )
      return undefined;

    return { id: batch.id, member: batch.member, outcome, job: record.uuid };
  }

  /** What a running job reads of its batch or flow, and adds to it, on the store of this connection. */
  #source(): CompositionSource {
    const { runner, connection, clock, batchConnection, driver, logger } = this.#deps;

    return {
      store: async () => driver.composition?.(),
      noStore: () => noStoreReason(driver),
      connection,
      registry: runner.registry,
      cipher: runner.cipher,
      clock,
      warn: (message: string) => guardedLog(() => logger.warn(message)),
      emit: (event) => this.#emit(event),
      ...(batchConnection === undefined ? {} : { batchConnection }),
    };
  }

  /**
   * Whether the driver keeps this job's result: a driver without a store, a job name longer than a store keeps, or a job id that is no lowercase UUID (a driver would refuse the
   * settlement and leave the finished job claimed), is said once per job name and process, and the job is acknowledged without a result.
   */
  async #storeKeepsResults(job: string, id: string): Promise<boolean> {
    const why = !isCompositionId(id)
      ? 'its id is no lowercase UUID'
      : job.length > MAX_JOB_NAME_LENGTH
        ? `its name is longer than ${MAX_JOB_NAME_LENGTH} characters, the most a store keeps`
        : (await this.#deps.driver.composition?.()) === undefined
          ? `the ${this.#deps.connection} queue connection cannot keep job results`
          : undefined;

    if (why === undefined) return true;
    const key = `${job}\0${why}`;

    if (!this.#warnedNoStore.has(key)) {
      this.#warnedNoStore.add(key);
      guardedLog(() =>
        this.#deps.logger
          .child({ job })
          .warn(
            `The result of ${job.length > MAX_JOB_NAME_LENGTH ? `${job.slice(0, 40)}…` : job} is not stored: ${why} (see docs/queues.md#job-results).`,
          ),
      );
    }

    return false;
  }

  /**
   * The claims of one round, in order — the first that finds a job wins: named queues strictly (`reserve`), `*` (or no list)
   * as every other queue fairly (`reserveAny`).
   */
  #claims(list: readonly string[] | undefined): { next(excluded: ReadonlySet<string>): Promise<ReservedJob | undefined> } {
    const { driver } = this.#deps;
    const every = !list || list.every((queue) => queue === '*'); // also an empty list

    if (every) {
      const any = this.#any([]);

      return { next: (excluded) => any(excluded) };
    }

    const named = list.filter((queue) => queue !== '*');
    const steps: ((excluded: ReadonlySet<string>) => Promise<ReservedJob | undefined>)[] = [];
    let group: string[] = [];
    const flush = () => {
      if (group.length === 0) return;
      const queues = group;

      // A group whose queues are all excluded is skipped: the next one is taken from, in order.
      steps.push(async (excluded) => {
        const open = queues.filter((queue) => !excluded.has(queue));

        return open.length === 0 ? undefined : driver.reserve(open);
      });
      group = [];
    };

    for (const queue of list) {
      if (queue !== '*') {
        group.push(queue);
        continue;
      }

      flush();
      steps.push(this.#any(named));
    }

    flush();

    return {
      next: async (excluded) => {
        for (const step of steps) {
          const job = await step(excluded);

          if (job) return job;
        }

        return undefined;
      },
    };
  }

  /**
   * Every queue but `except` and the excluded ones of the round, fairly: the driver's `reserveAny` — or, for a driver without it, its `queues()` in turn (asked again
   * after a second or a round without a job; the queue after the one taken from last first).
   */
  #any(except: readonly string[]): (excluded: ReadonlySet<string>) => Promise<ReservedJob | undefined> {
    const { driver } = this.#deps;

    if (driver.reserveAny) return (excluded) => driver.reserveAny!(excluded.size === 0 ? except : [...except, ...excluded]);
    if (!driver.queues)
      throw new Error(
        'This queue driver can neither claim from every queue (reserveAny) nor list its queues (queues) — name the queues: --queue=mail,default.',
      );
    let known: { queues: readonly string[]; at: number } | undefined;
    let last: string | undefined;

    return async (excluded) => {
      if (!known || performance.now() - known.at >= 1000)
        known = { queues: (await driver.queues()).filter((queue) => !except.includes(queue)), at: performance.now() };
      const open = known.queues.filter((queue) => !excluded.has(queue));

      if (open.length === 0) return undefined;
      const start =
        last === undefined
          ? 0
          : Math.max(
              0,
              open.findIndex((queue) => queue > last!),
            );
      const job = await driver.reserve([...open.slice(start), ...open.slice(0, start)]);

      if (job) last = job.queue;
      else known = undefined;

      return job;
    };
  }

  /**
   * Watches the queues the worker does not take (`watchOtherQueues`): a queue with jobs ready at two looks in a row and none
   * running — nobody takes it — is named once in a warning. Two looks, because another worker that takes it may simply not
   * have claimed a job pushed a moment ago.
   */
  #others(options: WorkOptions, every: number | false, paused: () => ReadonlySet<string>): { look(): Promise<void> } {
    const list = options.queues ?? [];

    if (every === false || list.length === 0 || list.includes('*')) return { look: async () => {} };
    const taken = new Set(list);
    const { driver, logger, connection } = this.#deps;
    let last = Number.NEGATIVE_INFINITY;
    let waiting = new Set<string>();
    const named = new Set<string>();

    return {
      look: async () => {
        if (performance.now() - last < every * 1000) return;
        last = performance.now();
        const now = new Set<string>();

        try {
          for (const queue of await driver.queues()) {
            if (taken.has(queue) || named.has(queue) || paused().has(queue)) continue;
            const counts = driver.counts ? await driver.counts(queue) : { ready: await driver.size(queue), reserved: 0 };

            if (counts.ready > 0 && counts.reserved === 0) now.add(queue);
          }
        } catch (error) {
          guardedLog(() => logger.debug(`Could not look at the other queues: ${this.#message(error)}`));

          return;
        }

        for (const queue of now) {
          if (!waiting.has(queue)) continue;
          named.add(queue);
          guardedLog(() =>
            logger.warn(
              `Jobs are waiting on the "${queue}" queue of the ${connection} connection, which this worker does not take (it takes ${list.join(', ')}). ` +
                `If no other worker takes it, start this one without --queue (a worker without --queue takes every queue) or with --queue=${[queue, ...list].join(',')} (in priority order).`,
              { queue, connection },
            ),
          );
        }

        waiting = now;
      },
    };
  }

  #about(reserved: ReservedJob, record: JobRecord) {
    return { connection: this.#deps.connection, queue: reserved.queue, job: record.job, jobId: record.uuid };
  }

  /** What a middleware or `job.once()` calls when the cache fails it after the work ran: a warning, never the job's outcome. */
  #bookkeeping(record: JobRecord, reserved: ReservedJob): (error: unknown) => void {
    return (error) =>
      guardedLog(() =>
        this.#deps.logger
          .child({ job: record.job, jobId: record.uuid, attempt: reserved.attempts })
          .warn(`Could not do the bookkeeping of ${record.job} in the cache: ${this.#message(error)}`, { queue: reserved.queue }),
      );
  }

  /** Frees a unique job's lock; a cache that fails or does not answer within 2 seconds is logged — the lock then expires after `uniqueFor`. */
  async #releaseUnique(record: JobRecord, moment: 'processing' | 'done'): Promise<void> {
    try {
      await releaseUnique(this.#deps.runner.cache, record, moment);
    } catch (error) {
      guardedLog(() =>
        this.#deps.logger
          .child({ job: record.job, jobId: record.uuid })
          .warn(
            `Could not free the unique lock of ${record.job} (it expires after ${record.unique?.for}s): ${this.#message(error)}`,
          ),
      );
    }
  }

  /**
   * A job event to the app's listeners — whose errors are logged, never the job's. `encrypted`: it carries the error of an encrypted
   * job, which a listener may throw on. `thrown`: what the job threw, where `event.error` may be a new error made of it.
   */
  async #emit(
    event: JobQueued | JobProcessing | JobProcessed | JobFailed | JobReleased,
    encrypted = false,
    thrown?: unknown,
  ): Promise<void> {
    if (!this.#deps.events) return;
    if (event instanceof JobFailed) showReducedEvent(event, thrown, encrypted);
    try {
      await this.#deps.events(event);
    } catch (error) {
      // A `JobQueued` names the job handed on, which is not the one running.
      const bindings =
        event instanceof JobQueued
          ? { dispatched: event.job, dispatchedId: event.jobId }
          : { job: event.job, jobId: event.jobId, attempt: event.attempt };

      const shown = shownError(event.job, encrypted && event instanceof JobFailed, error);

      guardedLog(() =>
        this.#deps.logger.child(bindings).warn(`A listener of ${event.constructor.name} failed: ${this.#message(shown)}`),
      );
    }
  }

  /**
   * One attempt, bounded: at the job's timeout `job.signal` aborts; a job that settles within the grace period after
   * that ends normally (an error from the abort counts as a failed attempt). One that does not is stuck: it throws {@link JobStuckError}.
   * A stop request gives the job `stopTimeout` seconds, then the attempt is interrupted.
   */
  async #attempt(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'ready' }>,
    options: Pick<ProcessOptions, 'signal' | 'interrupt'>,
    grace: number,
    claim: Claim,
  ): Promise<({ kind: 'done' } & Attempted) | { kind: 'error'; error: unknown } | { kind: 'interrupted' }> {
    // Never start a job whose claim is lost, whatever came before: the caller checks too, but a listener or the cache may have taken its time since.
    // Defensive (fail closed): the check before the call is synchronous, so this cannot be reached today.
    if (claim.lost.signal.aborted) return { kind: 'error', error: claim.lost.signal.reason };
    const timeout = timeoutOf(prepared.job);
    const abort = new AbortController();
    const timers = new AbortController();
    const source = this.#source();
    const running = this.#deps.runner
      .run(prepared, {
        attempt: reserved.attempts,
        queue: reserved.queue,
        connection: this.#deps.connection,
        signal: abort.signal,
        now: () => this.#deps.clock.now(),
        ...compositionReads(source),
        addToBatch: (id, jobs, inherit) => addToBatch(source, reserved.queue, id, jobs, inherit.priority),
        ...(this.#deps.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: this.#deps.retryAfterSeconds }),
        ...(this.#deps.retryAfterSeconds === undefined
          ? {}
          : { holdSeconds: this.#holdSeconds(prepared, grace, this.#deps.retryAfterSeconds) }),
        ...(claim.locks ? { locks: claim.locks } : {}),
        // A job unique until processing frees its key when its `handle()` is about to run, not before the middleware: an attempt held back keeps it.
        started: () => this.#releaseUnique(prepared.record, 'processing'),
        // A lost claim and a stop end the attempt without the job having failed: a middleware that counts errors leaves them out.
        interruption: (reason) => reason instanceof JobClaimLostError || reason instanceof WorkerStoppingError,
        bookkeeping: this.#bookkeeping(prepared.record, reserved),
      })
      .then(
        (attempted) => ({ kind: 'done' as const, ...attempted }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
    const wait = (ms: number) => pause(ms, timers.signal);
    const timedOut = wait(timeout * 1000).then((elapsed) => {
      if (elapsed) abort.abort(new JobTimeoutError(`${prepared.record.job} timed out after ${timeout}s`));

      return elapsed;
    });
    const stuck = timedOut
      .then((elapsed) => (elapsed ? wait(grace * 1000) : false))
      .then((elapsed) => (elapsed ? ({ kind: 'stuck', claimLost: false } as const) : undefined));
    const stopped = stopRequested(options.signal, timers.signal)
      .then((requested) => (requested ? wait(grace * 1000) : false))
      .then((elapsed) => (elapsed ? ({ kind: 'interrupted' } as const) : undefined));

    // A lost claim aborts `job.signal` too. The job gets `grace` to stop, but not past the end of the last confirmed claim (less the loop's margin):
    // another worker may take the job from then on, and `onStuck` must end this process before.
    const lost = stopRequested(claim.lost.signal, timers.signal)
      .then((requested) => {
        if (!requested) return false;
        abort.abort(claim.lost.signal.reason);
        const until = claim.keeper
          ? claim.keeper.confirmedEnd - (this.#margin() ?? 0) - performance.now()
          : Number.POSITIVE_INFINITY;

        return wait(Math.max(0, Math.min(grace * 1000, until)));
      })
      .then((elapsed) => (elapsed ? ({ kind: 'stuck', claimLost: true } as const) : undefined));

    // The worker needs the claim of a stuck job's neighbours back before that claim runs out: no more waiting for `grace`.
    const givenBack = stopRequested(options.interrupt, timers.signal).then((requested) =>
      requested ? ({ kind: 'interrupted' } as const) : undefined,
    );

    try {
      type First = Awaited<typeof running> | { kind: 'stuck'; claimLost: boolean } | { kind: 'interrupted' };
      const first = await Promise.race<First>([
        running,
        stuck.then((value) => value ?? never<First>()),
        lost.then((value) => value ?? never<First>()),
        stopped.then((value) => value ?? never<First>()),
        givenBack.then((value) => value ?? never<First>()),
      ]);

      if (first.kind === 'stuck') {
        // A stuck job sends no more heartbeats, and `onStuck` (which ends the process) must run before its claim runs out.
        claim.keeper?.halt();
        const error = new JobStuckError(
          first.claimLost
            ? `${prepared.record.job} lost its claim and did not stop within ${grace}s of job.signal aborting, or before the claim could be taken by another worker. ` +
                `Node cannot cancel a running promise, so this worker must end: another worker may run the job now (attempt ${reserved.attempts} of ${prepared.record.tries}).`
            : `${prepared.record.job} ignored its timeout of ${timeout}s and did not stop within ${grace}s more (job.signal aborted). ` +
                `Node cannot cancel a running promise, so this worker must end; the job runs again once retryAfterSeconds is over (attempt ${reserved.attempts} of ${prepared.record.tries}).`,
        );

        // A sink that fails must not keep onStuck from running (`process()` calls it), nor the run from ending with this error.
        guardedLog(() =>
          this.#deps.logger
            .child({ job: prepared.record.job, jobId: prepared.record.uuid, attempt: reserved.attempts })
            .error(error.message),
        );
        throw error;
      }

      if (first.kind === 'interrupted') abort.abort(new WorkerStoppingError('the worker is stopping'));
      if (
        first.kind === 'error' &&
        abort.signal.aborted &&
        abort.signal.reason instanceof JobTimeoutError &&
        !isThrown(first.error, JobTimeoutError)
      ) {
        // The job stopped because of its timeout: say so, with what it threw as the cause.
        return { kind: 'error', error: timeoutError(abort.signal.reason.message, first.error) };
      }

      return first;
    } finally {
      timers.abort();
    }
  }

  /**
   * A record this worker cannot run but another may (a newer version, a job it does not know, a payload its schema rejects):
   * put back with the attempt given back and a pause that grows with the time it has been claimable, until that is six hours —
   * then it is failed with the reason. It never runs here, and a worker that dies during the wait cannot use up its tries.
   * One without a readable id or time cannot be held (nothing to bound the wait, nothing to key the warning): it fails at once.
   */
  async #hold(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'foreign' }>,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    claim: Claim,
  ): Promise<Outcome> {
    const { envelope, record, reason } = prepared;
    const name = envelope.job ?? '?';
    const error = new Error(reason);
    const failNow = async (cause: Error, how: string): Promise<Outcome> => {
      // A failed job is recorded before the driver is asked, and the record is not tied to the claim: the claim must be held.
      if (!(await this.#holds(claim))) return this.#lost(reserved, name, claim);
      const fail = () =>
        this.#fail(
          reserved,
          record,
          cause,
          how,
          undefined,
          { ...(envelope.uuid === undefined ? {} : { uuid: envelope.uuid }), job: name },
          prepared.issues ? schemaMismatch(name, prepared.issues) : undefined,
        );

      await (record ? this.#deps.runner.unrunnable(record, attempt, cause, fail) : fail());

      return 'failed';
    };
    const id = envelope.uuid;

    if (id === undefined)
      return failNow(
        new Error(`${reason} It has no readable id, so it cannot be held for a worker that knows it.`),
        ' at once (it cannot run)',
      );
    const now = this.#deps.clock.now();
    const { dispatchedAt, availableAt } = envelope;

    // A time ahead of this clock by more than a skew is a forged or broken record: held by it, it would wait far past six hours.
    if (
      dispatchedAt === undefined ||
      dispatchedAt > now + CLOCK_SKEW_MS ||
      (availableAt !== undefined && availableAt > now + CLOCK_SKEW_MS)
    ) {
      return failNow(
        new Error(`${reason} Its dispatch time cannot be read, so it cannot be held for a worker that knows it.`),
        ' at once (it cannot run)',
      );
    }

    const age = Math.max(0, (now - Math.max(dispatchedAt, availableAt ?? 0)) / 1000);

    if (age > FOREIGN_LIMIT_SECONDS) {
      return failNow(
        new Error(withCode('Q2', `${withoutCode(reason)} No worker could run it within ${FOREIGN_LIMIT_SECONDS / 3600} hours.`)),
        ' (no worker could run it in time)',
      );
    }

    const delay = holdDelaySeconds(age);

    // Holding gives the attempt back: like a claim that waited, it needs no live claim, only no renewal that could still land after it.
    if (!(await this.#refundable(claim))) return this.#lost(reserved, name, claim);
    const release = async () => {
      await this.#deps.driver.release(reserved, delay, { refund: true });
      if (!this.#warnedAbout(id)) {
        guardedLog(() =>
          this.#deps.logger
            .child({ job: name, jobId: id, attempt: reserved.attempts })
            .warn(`Holding ${name}: ${this.#message(error)} It waits for a worker that can run it, again in ${delay}s.`, {
              queue: reserved.queue,
            }),
        );
      }

      await this.#emit(
        new JobReleased({
          connection: this.#deps.connection,
          queue: reserved.queue,
          job: name,
          jobId: id,
          attempt: reserved.attempts,
          delaySeconds: delay,
          reason: 'unknown',
        }),
      );
    };

    await (record ? this.#deps.runner.unrunnable(record, attempt, error, release) : release());

    return 'released';
  }

  /** Whether this process warned about the capped backoff of `id` already; remembers it. Same bound as `#warnedAbout`. */
  #warnedCappedAbout(id: string): boolean {
    const known = this.#warnedCapped.delete(id);

    this.#warnedCapped.add(id);
    if (this.#warnedCapped.size > 1000) this.#warnedCapped.delete(this.#warnedCapped.values().next().value!);

    return known;
  }

  /** Whether this process gave `id` back for a claim that waited already; remembers it. Same bound as `#warnedAbout`. */
  #warnedWaitingAbout(id: string): boolean {
    const known = this.#warnedWaiting.delete(id);

    this.#warnedWaiting.add(id);
    if (this.#warnedWaiting.size > 1000) this.#warnedWaiting.delete(this.#warnedWaiting.values().next().value!);

    return known;
  }

  /** Whether this process warned about `id` already; remembers it. The newest thousand are kept, the oldest forgotten. */
  #warnedAbout(id: string): boolean {
    const known = this.#warned.delete(id);

    this.#warned.add(id);
    if (this.#warned.size > 1000) this.#warned.delete(this.#warned.values().next().value!);

    return known;
  }

  async #retryOrFail(
    reserved: ReservedJob,
    prepared: Extract<Prepared, { kind: 'ready' }>,
    error: unknown,
    ms: number | undefined,
    reason: 'error',
    final: FinalContext,
  ): Promise<Outcome> {
    const { record } = prepared;
    const context = { queue: reserved.queue, ...(ms === undefined ? {} : { ms }) };
    const encrypted = record.encrypted === true || isEncryptedJob(prepared.job);
    const text = (thrown: unknown) => this.#message(shownError(record.job, encrypted, thrown));
    const { maxExceptions } = prepared.job;
    // Read from the stored record; a driver that keeps no count starts from 0 on every attempt.
    const exceptions = (record.exceptions ?? 0) + 1;

    if (reserved.attempts < record.tries && maxExceptions !== undefined && exceptions >= maxExceptions) {
      await this.#fail(
        reserved,
        record,
        error,
        ` after it threw ${exceptions} time${exceptions === 1 ? '' : 's'} (maxExceptions ${maxExceptions})`,
        ms,
        undefined,
        undefined,
        final,
      );

      return 'failed';
    }

    if (reserved.attempts < record.tries) {
      const child = () => this.#deps.logger.child({ job: record.job, jobId: record.uuid, attempt: reserved.attempts });
      const delay = retryDelayOf(
        prepared.job,
        record,
        reserved.attempts,
        handedError(record, prepared.job, error),
        (problem, cause) =>
          guardedLog(() =>
            child().warn(`Retry delay of ${record.job}: ${problem}${cause === undefined ? '' : `: ${text(cause)}`}`, context),
          ),
        (uuid) => !this.#warnedCappedAbout(uuid),
      );
      const now = this.#deps.clock.now();
      const retryFor = retryForOf(prepared.job);

      if (retryFor !== undefined && now + Math.round(delay * 1000) >= record.dispatchedAt + retryFor * 1000) {
        await this.#fail(
          reserved,
          record,
          error,
          ` (its retryFor of ${retryFor}s ends before the next attempt)`,
          ms,
          undefined,
          undefined,
          final,
        );

        return 'failed';
      }

      await this.#deps.driver.release(reserved, delay, {
        availableAt: now + Math.round(delay * 1000),
        ...(maxExceptions === undefined ? {} : { exceptions }),
      });
      guardedLog(() =>
        child().warn(
          `Attempt ${reserved.attempts} of ${record.tries} of ${record.job} failed, again in ${delay}s: ${text(error)}`,
          context,
        ),
      );
      await this.#emit(
        new JobReleased({
          ...this.#about(reserved, record),
          attempt: reserved.attempts,
          delaySeconds: delay,
          reason,
          ...(ms === undefined ? {} : { ms }),
        }),
      );

      return 'released';
    }

    await this.#fail(
      reserved,
      record,
      error,
      record.tries > 1 ? ` after ${record.tries} attempts` : '',
      ms,
      undefined,
      undefined,
      final,
    );

    return 'failed';
  }

  /** `identity`: what a payload that is no record says about itself — its id, name and unique lock label the failure. */
  /** `reported`: what the error reporters are told instead of `error`, when its text quotes the payload. */
  /** `final`: the job and its readable payload — its `failed()` is called, if this worker removed the job; without it (a payload that cannot run) nothing is. */
  async #fail(
    reserved: ReservedJob,
    record: JobRecord | undefined,
    error: unknown,
    how: string,
    ms?: number,
    identity?: RecordIdentity,
    reported?: Error,
    final?: FinalContext,
  ): Promise<void> {
    const name = record?.job ?? identity?.job ?? '?';
    const uuid = record?.uuid ?? identity?.uuid ?? crypto.randomUUID();
    const encrypted = record?.encrypted === true || (final !== undefined && isEncryptedJob(final.prepared.job));
    // What is logged and stored of it; the limits: docs/queues.md#secrets-in-payloads.
    const shown = shownError(name, encrypted, error);

    // Recorded first, then removed: a crash in between runs the job once more (at-least-once), it never vanishes. A member of a batch says it failed, whether
    // or not its store counts the failure: a retry that meets its batch cancelled is then counted as failed and keeps this entry, instead of being skipped.
    await this.#deps.failed.record({
      uuid,
      connection: this.#deps.connection,
      queue: reserved.queue,
      job: name,
      payload: record?.batch === undefined ? reserved.payload : withOutcome(reserved.payload, 'failed'),
      exception: describeError(shown, this.#redactor),
      failedAt: this.#deps.clock.now(),
    });
    // A member that fails for good ends for its batch in the same step; only a connection that keeps batches takes the settlement.
    const batch = this.#batchSettlement(record, 'failed');
    // The failure of a flow's parent is noted on the flow with it, so the flow stays until `--failed-hours` after the failure.
    const stores =
      batch !== undefined || record?.parentOf !== undefined ? (await this.#deps.driver.composition?.()) !== undefined : false;
    const counted = stores ? batch : undefined;
    const write = (given: Settlement | undefined) =>
      given ? this.#deps.driver.fail(reserved, given) : this.#deps.driver.fail(reserved);
    let removed: boolean;
    let uncounted = false;

    try {
      removed = await this.#settled(record, counted, write, undefined, stores ? record?.parentOf : undefined);
    } catch (refused) {
      // Only a store that cannot count the failure now, but a newer release could, ends here; anything else is the caller's and the claim stays held. The entry above carries the real error already.
      // The job leaves the queue under the same claim, uncounted, and `queue:retry` brings it back once every worker reads the batch: holding it instead would loop on a store that may refuse for good.
      if (!(refused instanceof BatchRefusedError) || counted === undefined) throw refused;
      if (!this.#warnedAbout(`settlement:${counted.id}`))
        guardedLog(() =>
          this.#deps.logger
            .child({ job: name, jobId: uuid })
            .warn(
              `The store refused to count the failure of ${name} for the batch ${counted.id} (${this.#message(refused)}) — the job fails without being counted: queue:retry it once every worker runs the newer release. Once the batch is cancelled, the retry does not run and is counted as failed, and its entry stays.`,
            ),
        );
      uncounted = true;
      removed = await write(undefined);
    }

    // Another worker holds the job now: it records, reports and calls failed() for its own end of the job.
    if (uncounted && !removed) return;
    const dropped = record?.chain?.length ? ` — the ${record.chain.length} job(s) chained after it will not run` : '';
    const bindings = { job: name, ...(record || identity?.uuid ? { jobId: uuid } : {}), attempt: reserved.attempts };
    const fields = { queue: reserved.queue, ...(ms === undefined ? {} : { ms }) };
    const line = `Failed ${name}${how}${dropped}: ${this.#message(shown)}`;

    guardedLog(() => {
      if (this.#deps.errors && record?.fromReporter !== true) {
        // The payload is not in the context: only who ran where.
        const context = {
          job: name,
          jobId: uuid,
          queue: reserved.queue,
          connection: this.#deps.connection,
          attempt: String(reserved.attempts),
        };

        this.#deps.errors.report(reported ?? shownError(name, true, error), {
          source: 'job',
          context,
          log: { message: line, bindings: { channel: 'queue', ...bindings }, fields },
        });
      } else {
        return this.#deps.logger.child(bindings).error(line, fields);
      }
    });
    // A unique job that failed for good is done: a new one with its key may be queued.
    const locked = record ?? (identity?.unique ? ({ uuid, job: name, unique: identity.unique } as JobRecord) : undefined);

    if (removed && locked) await this.#releaseUnique(locked, 'done');
    // Only the worker that removed the job calls it: with a lost claim another one holds the job and calls it (or finishes the job).
    if (final && removed) await this.#callFailed(final, reserved, name, error, bindings);
    await this.#emit(
      new JobFailed({
        connection: this.#deps.connection,
        queue: reserved.queue,
        job: name,
        jobId: uuid,
        attempt: reserved.attempts,
        error: errorOf(error),
      }),
      encrypted,
      error,
    );
  }

  /**
   * The job's `failed()`, bounded like an attempt: at the job's timeout its `job.signal` aborts; one that has not settled a grace
   * period later (or when a stop request has waited that long) is no longer waited for. What it throws is logged, masked; nothing stops the worker.
   */
  async #callFailed(
    { prepared, grace, signal, stoppedAt }: FinalContext,
    reserved: ReservedJob,
    name: string,
    error: unknown,
    bindings: Record<string, unknown>,
  ): Promise<void> {
    const timeout = timeoutOf(prepared.job);
    const abort = new AbortController();
    const timers = new AbortController();
    // The child logger is built inside the guard: a logger whose child() throws costs neither failed() nor JobFailed.
    const log = (message: string): void => {
      guardedLog(() => this.#deps.logger.child(bindings).error(message, { queue: reserved.queue }));
    };
    const running = this.#deps.runner
      .failed(
        prepared,
        {
          attempt: reserved.attempts,
          queue: reserved.queue,
          connection: this.#deps.connection,
          signal: abort.signal,
          bookkeeping: this.#bookkeeping(prepared.record, reserved),
          ...compositionReads(this.#source()),
        },
        error,
      )
      .then(
        () => undefined,
        (thrown: unknown) => {
          const encrypted = prepared.record.encrypted === true || isEncryptedJob(prepared.job);

          log(`failed() of ${name} threw: ${this.#message(shownError(name, encrypted, thrown))}`);
        },
      );
    const wait = (ms: number) => pause(ms, timers.signal);
    const late = wait(timeout * 1000)
      .then((elapsed) => {
        if (elapsed) abort.abort(new JobTimeoutError(`failed() of ${name} timed out after ${timeout}s`));

        return elapsed ? wait(grace * 1000) : false;
      })
      .then((elapsed) => (elapsed ? timeout : undefined));
    // Since the stop the attempt has used part of `grace`: `failed()` gets what is left, so both together never exceed it.
    const stopped = stopRequested(signal, timers.signal)
      .then((requested) =>
        requested ? wait(Math.max(0, grace * 1000 - (performance.now() - (stoppedAt() ?? performance.now())))) : false,
      )
      .then((elapsed) => {
        if (elapsed) abort.abort(new JobTimeoutError('the worker is stopping'));

        return elapsed ? 0 : undefined;
      });

    try {
      const waited = await Promise.race([
        running.then(() => undefined),
        late.then((v) => v ?? never<number>()),
        stopped.then((v) => v ?? never<number>()),
      ]);

      if (waited !== undefined)
        log(
          `failed() of ${name} did not finish within ${waited === 0 ? `${grace}s of the stop request` : `its timeout of ${timeout}s and ${grace}s more`}; the worker does not wait for it`,
        );
    } finally {
      timers.abort();
    }
  }

  /** An error's message for a log line — redacted like the stored error, by the same Redactor: a message may quote a secret. */
  #message(error: unknown): string {
    return this.#redactor.text(messageOf(error));
  }
}

/**
 * What the framework records of a `JobFailed` whose error holds values to keep out: a copy with the reduced error. The listeners
 * get the event as it is. @internal
 */
export function showReducedEvent(event: JobFailed, thrown: unknown, encrypted: boolean): void {
  const reduced = shownError(event.job, encrypted, thrown);

  if (reduced === thrown) return;
  const error = errorOf(reduced);

  // `event.error` is a new error where the thrown value was none: it quotes that value, so it is shown reduced too.
  if (event.error !== thrown) showInstead(event.error, error);
  showInstead(event, new JobFailed({ ...event, error }));
}

/**
 * What the framework shows of a value a job threw, or of what was made of it: what already stands for it, else the error without
 * what has to stay out. @internal
 */
export function shownError(job: string, encrypted: boolean, error: unknown): unknown {
  return markOf(error, encrypted) ?? withoutValues(job, error, encrypted);
}

/** The errors whose stand-in a plain job made: it keeps their own text, so it answers no question of an encrypted one. */
const plainMarks = new WeakSet<object>();
/** The errors a plain job found quoting a left-out one: an encrypted job, whose search may not meet that one, leaves them out. */
const quotingErrors = new WeakSet<object>();

/** What already stands for `error`, for an `encrypted` job or a plain one. */
function markOf(error: unknown, encrypted: boolean): unknown {
  return encrypted && plainMarks.has(error as object) ? undefined : shownFor(error);
}

/**
 * For a job that fails, in a worker or on `sync`: what the framework shows of the error from here on, wherever it is thrown or
 * reported again. Each error it holds that is left out, or that quotes one, gets its own stand-in too, as code may throw it on.
 * The app gets the errors themselves. @internal
 */
export function keepShown(job: string, encrypted: boolean, error: unknown): void {
  // Only an object takes a stand-in (`NaN` would pass the comparison below). An error already reduced keeps the name of the
  // job that threw it.
  if (Object(error) !== error || markOf(error, encrypted) !== undefined) return;
  const reduced = withoutValues(job, error, encrypted, true);

  if (reduced === error) return;
  mark(error as object, reduced as object, encrypted);
}

/** Registers what stands for `error`; a plain job's stand-in keeps that job's own text, so it is marked as one. */
function mark(error: object, stand: object, encrypted: boolean): void {
  showInstead(error, stand);

  // A plain job's stand-in never answers an encrypted job.
  if (encrypted) plainMarks.delete(error);
  else plainMarks.add(error);
}

/**
 * For `made`, which quotes or carries `source`: where something stands for `source`, `standOf` it stands for `made`, with the
 * same plain mark. @internal
 */
export function showLike(made: object, source: unknown, standOf: (shown: unknown) => unknown): void {
  const shown = shownFor(source);

  if (shown !== undefined) mark(made, standOf(shown) as object, !plainMarks.has(source as object));

  // What holds `source` is found by the search; what only quotes it is not.
  if (quotingErrors.has(source as object) && (made as Error).cause !== source) quotingErrors.add(made);
}

/** How far {@link shownError} looks into the errors an error holds; for an encrypted job, what lies beyond is left out. */
const WALK_LEVELS = 10;
const WALK_OBJECTS = 1000;
const MAY_QUOTE = 'it may quote an error that is left out';
/**
 * How many characters are compared with left-out messages, once for the error itself and once for the errors inside it: every
 * message is looked for in every text, and both lists grow with what a job throws.
 */
const TEXT_BUDGET = 100_000_000;
/**
 * How much of a left-out message is looked for: a text with its start counts as quoting it. V8's search takes time that
 * grows with both lengths for a long pattern; up to 250 characters it stays linear in the text.
 */
const COMPARED_LENGTH = 250;

/**
 * An error without what an encrypted job must not show. For an `encrypted` job that is every value its schema issues quote: an
 * error that carries `issues` is named by its fields, also where another one holds it (`cause`, `errors`, `error`,
 * `suppressed`), or by its job and class when that cannot be read. For a plain job it is only what an encrypted one failed
 * with, which is shown by the stand-in registered for it. With nothing of the kind (and, for an encrypted job, nothing beyond the
 * limits), the error itself is returned. Otherwise the result is a new chain along `cause`, and a message, stack, name, `code`
 * or string cause in it that quotes a left-out message (of a long one, its start) is dropped. {@link originalOf} knows what it stands for. The errors
 * of the app are never changed. `keep` registers each stand-in of an error held inside, also of one that quotes a left-out one.
 */
function withoutValues(job: string, error: unknown, encrypted: boolean, keep = false): unknown {
  const standIn = (reduced: Error): Error => {
    standsFor(reduced, error);

    return reduced;
  };
  /** What stands for an object that is left out, made only where the new chain meets it: a stack for each would add up. */
  const withheld = new Map<unknown, () => Error>();
  const seen = new Set<unknown>();
  /** What the left-out errors hold, and the walk did not meet. */
  const inside = new Set<unknown>();
  /** The messages of the errors left out: another error may quote one. */
  const quoted = new Set<string>();
  /** A message that may be quoted cannot be read or is not looked for, so no text can be checked. */
  let unchecked = false;
  let found = false;

  let budget = TEXT_BUDGET;
  let compared: string[] | undefined;
  /** Asked once the search is over. With the budget used up, a text counts as quoting. */
  const quotes = (text: string): boolean => {
    if (unchecked) return true;
    compared ??= [...quoted].map((message) => message.slice(0, COMPARED_LENGTH));
    // 50: what a look into even an empty text costs.
    budget -= compared.length * (text.length + 50);

    return budget < 0 || compared.some((message) => text.includes(message));
  };
  const collect = (node: object): void => {
    try {
      const { message, name } = node as { message?: unknown; name?: unknown };
      const own = message === undefined ? '' : String(message);
      const whole = String(node);

      // The message, and what a text that takes the object in would say. Without a message that is the name alone, which every
      // stack holds.
      for (const text of [own, own === '' && whole === name ? '' : whole])
        if (text !== '' && text !== '[object Object]') quoted.add(text);
    } catch {
      unchecked = true;
    }
  };
  const withhold = (node: object, standsFor: () => Error): void => {
    found = true;
    withheld.set(node, standsFor);
    collect(node);
  };

  /** What a left-out error holds is never shown, but another text may quote it. Searched last, so it hides nothing from the walk above. */
  const collectInside = (left: (readonly [object, number])[]): void => {
    const queue: (readonly [unknown, number])[] = [];
    const open = (node: object, level: number): void => {
      try {
        for (const held of heldBy(node)) queue.push([held, level + 1]);
      } catch {
        unchecked = true;
      }
    };

    for (const [node, level] of left) open(node, level);

    for (const [node, level] of queue) {
      if (typeof node !== 'object' || node === null || seen.has(node) || inside.has(node)) continue;

      if (level >= WALK_LEVELS || seen.size + inside.size >= WALK_OBJECTS) {
        unchecked = true;
        continue;
      }

      inside.add(node);

      try {
        const { issues } = node as { issues?: unknown };

        const invalid = Array.isArray(issues) && issues.length > 0;

        if (isThrown(node, Error) || types.isNativeError(node) || invalid) collect(node);

        if (invalid && !isRefusal(node))
          withheld.set(node, () => schemaMismatch(job, issues, isThrown(node, JobResultError) ? 'result' : 'data'));
      } catch {
        unchecked = true;
        withheld.set(node, () => unreadable(job, node, 'its issues cannot be read'));
      }

      open(node, level);
    }
  };

  /** Finds everything to leave out, nearest first, before any text is judged. */
  const search = (): void => {
    const queue: (readonly [unknown, number])[] = [[error, 0]];
    const left: (readonly [object, number])[] = [];

    for (const [node, level] of queue) {
      if (typeof node !== 'object' || node === null || seen.has(node)) continue;
      const stand = markOf(node, encrypted);

      // What an encrypted job failed with: it keeps the name of that job.
      if (stand !== undefined) {
        seen.add(node);
        withhold(node, () => stand as Error);
        left.push([node, level]);
        continue;
      }

      if (level >= WALK_LEVELS || seen.size >= WALK_OBJECTS) {
        // For a plain job neither a limit nor an unreadable object is a find, but no text can be checked against what it hides.
        if (!encrypted) {
          unchecked = true;
          continue;
        }

        found = true;

        if (isThrown(node, Error)) withhold(node, () => unreadable(job, node, MAY_QUOTE));
        // What it holds is never met, so no text can be checked against it. An error that holds nothing hides nothing.
        unchecked ||= !isThrown(node, Error) || holdsMore(node);

        continue;
      }

      seen.add(node);
      let why = 'its issues cannot be read';

      try {
        const { issues } = encrypted ? (node as { issues?: unknown }) : {};

        // The queue's own refusal of an encrypted payload has issues, and its text shows no value.
        if (Array.isArray(issues) && issues.length > 0 && !isRefusal(node)) {
          // Made here: a path that cannot be read is this object's failure.
          const mismatch = schemaMismatch(job, issues, isThrown(node, JobResultError) ? 'result' : 'data');

          withhold(node, () => mismatch);
          left.push([node, level]);
          continue;
        }

        if (quotingErrors.has(node)) {
          // What it quotes may be out of reach here: its own texts are left out (see `rebuild`), what it holds is walked.
          found = true;
          collect(node);
        }

        why = 'its causes cannot be read';
        for (const held of heldBy(node)) queue.push([held, level + 1]);
      } catch {
        if (!encrypted) {
          unchecked = true;
          continue;
        }

        const reason = why;

        withhold(node, () => unreadable(job, node, reason));
        left.push([node, level]);
      }
    }

    collectInside(left);
  };

  /** One chain of new errors along `cause`; it ends at what is left out and at an error met before. */
  const rebuild = (node: object, met: Set<unknown>): Error => {
    const standsFor = withheld.get(node);

    if (standsFor) return standsFor();
    met.add(node);
    const { cause } = node as { cause?: unknown };
    let next: unknown;

    // An error the search did not meet (a getter that gives another one on each read) is not judged, so it is dropped.
    if (isThrown(cause, Error))
      next = !met.has(cause) && (seen.has(cause) || withheld.has(cause)) ? rebuild(cause, met) : undefined;
    // Of what is no error, only text and other plain values stay: an object would bring the app's own along.
    else if (typeof cause === 'object' || typeof cause === 'function') next = withheld.get(cause)?.();
    else if (typeof cause !== 'string' || !quotes(cause)) next = cause;

    return copyOf(job, node, next, encrypted && quotingErrors.has(node) ? () => true : quotes);
  };

  /** Whether a text of an error that may be shown quotes a left-out one: also a string field of its own, which a CLI prints. */
  const quotesItself = (node: object): boolean => {
    try {
      const own = Object.keys(node).map((key) => (node as Record<string, unknown>)[key]);

      return [...Object.values(fieldsOf(node)), ...own].some((text) => typeof text === 'string' && quotes(text));
    } catch {
      return true;
    }
  };

  /**
   * The root is the caller's to register. A mark stays, except that an encrypted job replaces one a plain job made. Besides what
   * is left out, an error with such a mark, or whose text quotes a left-out one, gets a stand-in.
   */
  const register = (): void => {
    const makers = new Map(withheld);

    // Without a find no text is read, so a clean failure builds no stack.
    if (found)
      for (const node of [...seen, ...inside]) {
        if (withheld.has(node) || !(isThrown(node, Error) || types.isNativeError(node))) continue;
        const marked = encrypted && plainMarks.has(node);

        if (!marked && !quotesItself(node)) continue;
        makers.set(node, () => rebuild(node, new Set()));

        if (!encrypted) quotingErrors.add(node);
      }

    for (const [node, make] of makers) {
      if (node === error || markOf(node, encrypted) !== undefined) continue;
      let stand: Error;

      try {
        stand = make();
      } catch {
        stand = unreadable(job, node, 'its issues cannot be read');
      }

      standsFor(stand, node);
      mark(node as object, stand, encrypted);
    }
  };

  try {
    search();
    // First, so that the text of the error itself, which the log and `failed_jobs` show, is the last to go.
    const reduced = found ? standIn(rebuild(error as object, new Set())) : error;

    if (keep) {
      budget = TEXT_BUDGET;
      register();
    }

    return reduced;
  } catch {
    return encrypted || found ? standIn(unreadable(job, error, 'its issues cannot be read')) : error;
  }
}

/** What an object holds that may be or hold an error: of an error these four properties, of another object its values and those four. */
function heldBy(node: object): unknown[] {
  const named = (): unknown[] => {
    const { cause, errors, error, suppressed } = node as unknown as Record<string, unknown>;

    return [cause, errors, error, suppressed];
  };

  if (isThrown(node, Error)) return named();

  if (ArrayBuffer.isView(node)) return [];
  if (node instanceof Map) return [...node.keys(), ...node.values()];
  if (node instanceof Set || Array.isArray(node)) return [...node];

  // The reporters read `cause` from any object, and an error of another realm is no `Error` here and does not enumerate it.
  return [...Object.values(node), ...named()];
}

/** Whether an error holds an object, which may be another error; also when that cannot be read. */
function holdsMore(error: Error): boolean {
  try {
    return heldBy(error).some((held) => typeof held === 'object' && held !== null);
  } catch {
    return true;
  }
}

/** What stands for an error whose text cannot be judged: the job and the class only. */
function unreadable(job: string, error: unknown, why: string): Error {
  return new Error(`${job} threw (${thrownName(error)}). The error's text is left out: ${why}.`);
}

/** What of an error a copy may show. Throws what a getter throws. */
function fieldsOf(error: object) {
  const source = error as { name?: unknown; stack?: unknown; code?: unknown; status?: unknown; cause?: unknown };
  const name = typeof source.name === 'string' ? source.name : 'Error';
  const message = messageOf(error);
  const stack = typeof source.stack === 'string' ? source.stack : `${name}: ${message}`;

  return { name, message, stack, code: source.code, status: source.status, cause: source.cause };
}

/** A copy of an error with its name, text, stack, `code` and `status`, as far as they quote nothing left out, and `cause`. */
function copyOf(job: string, error: object, cause: unknown, quotes: (text: string) => boolean): Error {
  const options = cause === undefined ? undefined : { cause };

  try {
    const source = fieldsOf(error);
    const { name, message, stack } = source;
    const quoting = quotes(message) || quotes(stack);
    const copy = new Error(quoting ? unreadable(job, error, MAY_QUOTE).message : message, options);

    Object.defineProperty(copy, 'name', { value: quotes(name) ? 'Error' : name, configurable: true, writable: true });
    if (!quoting) copy.stack = stack;

    for (const key of ['code', 'status'] as const) {
      if (!Object.hasOwn(error, key)) continue;
      const value = source[key];

      if (typeof value === 'number' || (typeof value === 'string' && !quotes(value))) Object.assign(copy, { [key]: value });
    }

    return copy;
  } catch {
    return new Error(unreadable(job, error, 'it cannot be read').message, options);
  }
}

/** Resolves true when `signal` aborts (now or later), false when `cancel` aborts first. */
function stopRequested(signal: AbortSignal | undefined, cancel: AbortSignal): Promise<boolean> {
  if (!signal) return Promise.resolve(false);
  if (signal.aborted) return Promise.resolve(true);

  return new Promise((resolve) => {
    const done = (value: boolean) => {
      signal.removeEventListener('abort', onStop);
      cancel.removeEventListener('abort', onCancel);
      resolve(value);
    };
    const onStop = () => done(true);
    const onCancel = () => done(false);

    signal.addEventListener('abort', onStop, { once: true });
    cancel.addEventListener('abort', onCancel, { once: true });
  });
}

/** A promise that never settles — for a branch of a race that must not win. */
function never<T>(): Promise<T> {
  return new Promise(() => {});
}
