import { durationToSeconds, outsideTransaction, Redactor, type Clock, type Duration, type ErrorReports, type Logger } from '@marmeon/core';
import { describeError, guardedLog, withCode, withoutCode } from '@marmeon/core/internal';
import { retryDelayOf } from './backoff.ts';
import type { FailedJobStore, JobRecord, QueueDriver, ReservedJob } from './driver.ts';
import { JobFailed, JobProcessed, JobProcessing, JobQueued, JobReleased, type JobEvents } from './events.ts';
import { ClaimKeeper, heartbeatInterval } from './heartbeat.ts';
import { AttemptLocks, JobOnceBusyError, ONCE_BUSY_DELAY, releaseUnique } from './locks.ts';
import { QueueError, QueueSetupError, retryForOf, timeoutOf } from './registry.ts';
import { CLOCK_SKEW_MS, FOREIGN_LIMIT_SECONDS, nextInChain, parseRecord, schemaMismatch, type JobRunner, type Prepared, type RecordIdentity, type Requested } from './runner.ts';
import { bounded, longTimeout, pause, sleep } from './timers.ts';

/** A job did not stop within its timeout plus the grace period, or ignored `job.signal` after its claim was lost: Node cannot cancel it, so its worker must end. */
export class JobStuckError extends Error {
  override name = 'JobStuckError';
}

/** The job's `timeout` is over — the reason `job.signal` carries. */
export class JobTimeoutError extends Error {
  override name = 'JobTimeoutError';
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
  /** Stop when no job is available and none is running (a running one may hand a successor on). */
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
  /** Job events (`JobProcessing`, `JobProcessed`, `JobReleased`, `JobFailed`, `JobQueued` for the next of a chain) — the app's `EventDispatcher`. */
  readonly events?: JobEvents;
  /** What masks a failure's text in the failed jobs and the log — the app's, with the names its packages add (default: the core's list). */
  readonly redactor?: Redactor;
  /**
   * Where a job that failed for good is reported to (its `source` is `job`). Without it the failure is only logged. A job queued by an
   * error reporter is logged and not reported, whatever this is.
   */
  readonly errors?: ErrorReports;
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

type Outcome = 'processed' | 'released' | 'failed' | 'interrupted' | 'returned' | 'lost';

/** What `process()` takes: `interrupt` gives the running attempt back now, before its `stopTimeout` is over. */
type ProcessOptions = Pick<WorkOptions, 'stopTimeout' | 'signal' | 'onStuck'> & {
  readonly interrupt?: AbortSignal;
  /** When the claim was asked for and when it runs out (`performance.now()` scale) — the loop's; without it the claim is not checked. */
  readonly claim?: { readonly askedAt: number; readonly end: number; /** The claim was renewed and now runs out at `end` (same scale). */ readonly renewed?: (end: number) => void };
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

/** The cache key `marmeon queue:restart` writes. */
export const RESTART_KEY = 'queue:restart';
/** How often a worker looks at {@link RESTART_KEY} at most, and how long a read may take before it is given up on (milliseconds). */
const RESTART_READ_EVERY_MS = 1000;
const RESTART_READ_TIMEOUT_MS = 5000;
/** How far past its `seconds` a driver's `wait` may run before the worker gives up on it (milliseconds). */
const WAIT_OVERRUN_MS = 1000;
/** How many reads that were given up on may still be pending before no new one starts. */
const RESTART_READS_LEFT_PENDING = 3;
/** How far ahead of this machine's clock a time in `queue:restart` still counts as a signal rather than a writer whose clock runs ahead (milliseconds). */
const RESTART_AHEAD_MS = 1000;

function span(value: Duration, name: string, minimum: 'zero' | 'positive'): number {
  let seconds: number;
  try {
    seconds = durationToSeconds(value);
  } catch {
    seconds = Number.NaN;
  }
  if (!Number.isFinite(seconds) || (minimum === 'zero' ? seconds < 0 : seconds <= 0)) {
    throw new QueueError(`${name} must be seconds ${minimum === 'zero' ? '≥' : '>'} 0 (or a duration), not ${JSON.stringify(value)}.`);
  }
  return seconds;
}

function stopTimeoutOf(options: Pick<WorkOptions, 'stopTimeout'>): number {
  return options.stopTimeout === undefined ? DEFAULT_STOP_TIMEOUT : span(options.stopTimeout, 'stopTimeout', 'zero');
}

function concurrencyOf(options: Pick<WorkOptions, 'concurrency'>): number {
  const { concurrency = 1 } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new QueueError(`concurrency must be a whole number ≥ 1, not ${String(concurrency)}.`);
  return concurrency;
}

function memoryOf(options: Pick<WorkOptions, 'memory'>): number | undefined {
  const { memory } = options;
  if (memory === undefined) return undefined;
  if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) throw new QueueError(`memory must be a number of megabytes > 0, not ${typeof memory === 'string' ? JSON.stringify(memory) : String(memory)}.`);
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
    watchOtherQueues: options.watchOtherQueues === undefined ? 60 : options.watchOtherQueues === false ? false : span(options.watchOtherQueues, 'watchOtherQueues', 'positive'),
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
    if (spans.block !== undefined && typeof this.#deps.driver.wait !== 'function') throw new QueueError('block needs a queue driver that can wait for a push, such as redis: this driver has no wait().');
    if (this.#stuck) throw new QueueError('This worker ended with a JobStuckError: the attempt that got stuck is still running in this process, so the process must end. Start the worker in a new process instead of calling run() again.');
    // A boundary: claims, acks and jobs never run inside a transaction of whoever started the worker.
    return outsideTransaction(() => this.#loop(options, spans));
  }

  /** How close to the end of a claim the worker acts (and how long a claim must have waited to be given back): `retryAfterSeconds / 20`, at least a second. `undefined` without a `retryAfterSeconds`. */
  #margin(): number | undefined {
    const { retryAfterSeconds } = this.#deps;
    return retryAfterSeconds === undefined ? undefined : Math.max(1000, retryAfterSeconds * 50);
  }

  async #loop(options: WorkOptions, spans: WorkSpans): Promise<WorkResult> {
    const started = performance.now();
    const counts = { processed: 0, failed: 0, released: 0 };
    const result = (reason: WorkResult['reason']): WorkResult => ({ ...counts, reason });
    const claims = this.#claims(options.queues);
    const others = this.#others(options, spans.watchOtherQueues);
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
    let watching = options.stopOnRestart === true;
    // The read in flight (at most one, never waited for by a claim) and when it began.
    let reading: Promise<void> | undefined;
    let lastRead: number | undefined;
    let givenUp = 0;
    const readFailed = (error: unknown): void => {
      if (error instanceof QueueSetupError) {
        // No cache package or provider: nothing to watch, and `queue:restart` refuses loudly in such an app.
        watching = false;
        guardedLog(() => this.#deps.logger.debug(`${RESTART_KEY} is not watched: ${this.#message(error)}`));
        return;
      }
      if (cacheWarned) return;
      cacheWarned = true;
      guardedLog(() => this.#deps.logger.warn(`Could not read ${RESTART_KEY} from the cache: ${this.#message(error)} The worker goes on; marmeon queue:restart will not reach it while the cache cannot be read.`));
    };
    const readSeen = (value: unknown): void => {
      let won = false;
      if (!restartBase) {
        // No base yet (the start read is still out, or failed): a time between this process's start and now is a signal written while it booted or
        // while the cache was down. A time further ahead is a writer's clock that runs ahead: it only becomes the base, or every worker would end at once.
        const now = Date.now();
        if (typeof value === 'number' && value >= performance.timeOrigin && value <= now + RESTART_AHEAD_MS) won = setEnding('restart');
        else {
          restartBase = { value };
          if (typeof value === 'number' && value > now + RESTART_AHEAD_MS) {
            guardedLog(() =>
              this.#deps.logger.warn(`${RESTART_KEY} was written by a clock that is ahead of this machine's by about ${Math.round((value - now) / 1000)} s: the worker takes it as its base. Keep the clocks of your servers synchronised.`),
            );
          }
        }
      } else if (value !== restartBase.value) won = setEnding('restart');
      if (won) guardedLog(() => this.#deps.logger.info(`${RESTART_KEY} was asked for: the worker claims no more jobs and ends once the running ones are done.`));
    };
    /** Starts a read if none is out and the last began long enough ago. What it finds is looked at by the loop later: `ending`. */
    const watch = (): void => {
      // Reads given up on and still pending are counted: a cache that never answers is not asked again and again.
      if (!watching || reading || ending !== undefined || givenUp >= RESTART_READS_LEFT_PENDING) return;
      const now = performance.now();
      if (lastRead !== undefined && now - lastRead < RESTART_READ_EVERY_MS) return;
      lastRead = now;
      let settled = false;
      let late = false;
      const attempt = (async () => {
        try {
          const value = await (await this.#deps.runner.cache()).get(RESTART_KEY);
          settled = true;
          // An answer after its bound changes nothing: the read was given up on.
          if (!late) readSeen(value);
        } catch (error) {
          settled = true;
          if (!late) readFailed(error);
        }
      })();
      const mine: Promise<void> = attempt.finally(() => {
        if (late) givenUp--;
        if (reading === mine) reading = undefined;
      });
      reading = mine;
      // A pending read must not keep the process up after the worker stopped (`unref`).
      void bounded(attempt, RESTART_READ_TIMEOUT_MS, true).then(() => {
        if (settled) return;
        late = true;
        givenUp++;
        // Given up on: the next read may start (after its pause), and this one's answer, if it ever comes, is ignored.
        if (reading === mine) reading = undefined;
        readFailed(new Error(`no answer within ${RESTART_READ_TIMEOUT_MS / 1000} s.`));
      });
    };
    /** The memory limit, and the signal's reading kept going — both synchronous: a claim never waits for the cache. */
    const lookForEnd = (): void => {
      if (ending !== undefined) return;
      if (spans.memoryBytes !== undefined) {
        const rss = process.memoryUsage.rss();
        if (rss >= spans.memoryBytes) {
          setEnding('memory');
          guardedLog(() => this.#deps.logger.warn(`The worker uses ${Math.round(rss / 1024 / 1024)} MB (limit ${options.memory} MB): it claims no more jobs and ends once the running ones are done.`));
          return;
        }
      }
      watch();
    };
    const retry = this.#deps.retryAfterSeconds;
    const margin = this.#margin() ?? 0;
    const armStuck = (slot: Slot): void => {
      stuckEnd = Math.min(stuckEnd, slot.claimEnd);
      // Siblings get their `stopTimeout`, or less when the stuck job's claim would run out before they are given back.
      giveBackTimer?.clear();
      giveBackTimer = longTimeout(() => giveBack.abort(), Math.min(spans.stopTimeout * 1000, stuckEnd - 2 * margin - performance.now()));
      // `onStuck` ends the process: it must run before the stuck job's claim can be taken by another worker, whatever the others still do.
      if (retry === undefined) return;
      deadlineTimer?.clear();
      deadlineTimer = longTimeout(deadline.resolve, stuckEnd - margin - performance.now());
    };
    const start = (job: ReservedJob, askedAt: number): void => {
      // `onStuck` is not passed: it ends the process, and the jobs next to this one would die with their attempts still counted.
      const slot: Slot = { claimEnd: retry === undefined ? Number.POSITIVE_INFINITY : askedAt + retry * 1000, done: Promise.resolve() };
      slot.done = this.process(job, {
        ...(options.stopTimeout === undefined ? {} : { stopTimeout: options.stopTimeout }),
        signal,
        interrupt: giveBack.signal,
        // `Math.max` is a guard: renewals start one after the other, so their ends only rise.
        ...(retry === undefined ? {} : { claim: { askedAt, end: slot.claimEnd, renewed: (end: number) => (slot.claimEnd = Math.max(slot.claimEnd, end)) } }),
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
    const claim = (): void => {
      const askedAt = performance.now();
      inflight = claims
        .next()
        .then(
          async (job) => {
            idle = job === undefined;
            if (!job) return;
            if (failure || stuck || options.signal?.aborted) await this.#giveBack(job, 'the worker was stopping');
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
    /** An idle round that waits for a push: `true` when the driver's `wait` ran to its end or was cut short, `false` when it failed (the caller naps). */
    const blockForPush = async (generation: AbortSignal): Promise<boolean> => {
      const left = spans.maxTime === undefined ? Number.POSITIVE_INFINITY : spans.maxTime - (performance.now() - started) / 1000;
      const seconds = Math.min(spans.block!, left);
      // Nothing left of `maxTime`: the loop ends the run at its next turn.
      if (seconds <= 0) return true;
      const named = options.queues ?? [];
      const every = named.length === 0 || named.includes('*');
      // A stop request, a failure, a freed slot or a restart ends the wait at once, as it ends a nap.
      // Aborted only when the wait overran its time by more than a second: the driver is told to let go of what it holds. Never after a regular end.
      const overran = new AbortController();
      const ends = AbortSignal.any([halt.signal, generation, endingSet.signal, overran.signal]);
      let failed = false;
      const warnOnce = (what: string): void => {
        failed = true;
        if (blockWarned) return;
        blockWarned = true;
        guardedLog(() => this.#deps.logger.warn(`The queue driver ${what} This round sleeps ${spans.sleep}s instead; the next idle round waits again (logged once per run).`));
      };
      const waiting = Promise.resolve()
        .then(() => this.#deps.driver.wait!(every ? undefined : named, { seconds, signal: ends }))
        .catch((error: unknown) => {
          // A driver that rejects because it was told to end is no failure.
          if (!ends.aborted) warnOnce(`could not wait for a push: ${this.#message(error)}`);
        });
      // The worker bounds the wait itself: one that hangs past its time (a long poll on a half-open socket) would hold the worker, `maxTime` and all, for good.
      const until = performance.now() + seconds * 1000 + WAIT_OVERRUN_MS;
      let over = false;
      void waiting.then(() => void (over = true));
      // The look at the cache and at the memory goes on while the wait blocks, about once a second.
      const looking = watching || spans.memoryBytes !== undefined;
      while (!over) {
        const piece = new AbortController();
        const remaining = until - performance.now();
        await waitFor([waiting, pause(looking ? Math.min(remaining, RESTART_READ_EVERY_MS) : remaining, piece.signal)], [generation, endingSet.signal]);
        piece.abort();
        if (over || generation.aborted || endingSet.signal.aborted || halt.signal.aborted) break;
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

    const main = async (): Promise<WorkResult> => {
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
          const look = watching ? [pause(RESTART_READ_EVERY_MS, woken.signal)] : [];
          await waitFor(look, [slotEnded.signal, endingSet.signal]);
          woken.abort();
          continue;
        }
        if (!idle) {
          claim();
          continue;
        }
        // Nothing to claim. A running job may still hand a successor on, so it is waited for before the queue counts as empty.
        idle = false;
        if (options.stopWhenEmpty) {
          if (slots.size === 0) return result('empty');
          await waitFor([], [slotEnded.signal]);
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
        const woken = new AbortController();
        let napped = false;
        const napping = sleep(spans.sleep * 1000, woken.signal).then(() => void (napped = true));
        // A long `--sleep` does not hold back the look at the cache: the nap is cut into pieces of one read interval.
        while (!napped) {
          const piece = new AbortController();
          await waitFor(watching ? [napping, pause(RESTART_READ_EVERY_MS, piece.signal)] : [napping], [generation, endingSet.signal]);
          piece.abort();
          if (napped || generation.aborted || endingSet.signal.aborted || halt.signal.aborted) break;
          lookForEnd();
        }
        woken.abort();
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

  /** A job claimed too late to run (a failure or a stop came meanwhile): back at once, its attempt given back. A release that fails is logged, nothing more. */
  async #giveBack(reserved: ReservedJob, why: string): Promise<void> {
    try {
      await this.#deps.driver.release(reserved, 0, { refund: true });
    } catch (error) {
      guardedLog(() => this.#deps.logger.warn(`Could not give back job ${reserved.id} of the ${reserved.queue} queue (${why}): ${this.#message(error)} It runs again after retryAfterSeconds.`, { queue: reserved.queue }));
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
    return this.#deps.heartbeat === true && typeof this.#deps.driver.extend === 'function' && this.#deps.retryAfterSeconds !== undefined;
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
    if (!this.#heartbeats() || retryAfterSeconds === undefined) return { lost, keeper: undefined, locks: undefined, expired: false, bound: undefined };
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
          onLost: () => lost.abort(new JobClaimLostError(`The claim of ${where} is lost: no renewal confirmed it in time, or the driver reports that it is no longer held (another worker may hold the job). See docs/queues.md#timeouts-and-retryafterseconds.`)),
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
          guardedLog(() => this.#deps.logger.warn(`Dropped ${where}: it did not start within ${Math.round(limit / 1000)}s of its claim — reading the record, a listener of JobProcessing or the cache hangs. The claim is given up and the job runs again after retryAfterSeconds.`, { queue: reserved.queue }));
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
    if (!claim?.expired) guardedLog(() => this.#deps.logger.warn(`Dropped ${name} (job ${reserved.id} of the ${reserved.queue} queue): its claim is lost, so this worker records nothing for it — the job runs again, or already has.`, { queue: reserved.queue }));
    // An attempt the worker stopped still runs in this process, as one it gave back would: the run must end as interrupted, so `queue:work` exits once the app is down.
    return interrupted ? 'interrupted' : 'lost';
  }

  async #process(reserved: ReservedJob, options: ProcessOptions, stoppedAt: () => number | undefined, claim: Claim): Promise<Outcome> {
    const stopTimeout = stopTimeoutOf(options);
    const claimedAt = options.claim?.askedAt ?? performance.now();
    const { runner } = this.#deps;
    const prepared = await runner.prepare(reserved.payload).catch((error: unknown): Prepared => ({ kind: 'poison', record: undefined, reason: `The record could not be prepared: ${this.#message(error)}` }));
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
      if (!(await this.#holds(claim))) return this.#lost(reserved, record.job, claim);
      await this.#fail(reserved, record, new Error(`${record.job} has been attempted ${reserved.attempts - 1} times without finishing (its worker stopped during each); it may run ${record.tries}.`), '', undefined, undefined, undefined, { prepared, grace: stopTimeout, signal: options.signal, stoppedAt });
      return 'failed';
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
      const needed = claim.keeper ? 2 * heartbeatInterval(this.#deps.retryAfterSeconds!) + margin : (timeoutOf(prepared.job) + stopTimeout) * 1000 + margin;
      if (now - options.claim.askedAt >= margin && options.claim.end - now <= needed) {
        if (!(await this.#refundable(claim))) return this.#lost(reserved, record.job, claim);
        await this.#deps.driver.release(reserved, 1, { refund: true });
        if (!this.#warnedWaitingAbout(record.uuid)) {
          const need = claim.keeper
            ? `the first renewal of the claim needs time to land (${Math.round((needed - margin) / 1000)}s)`
            : `the job may take its timeout plus the stop timeout (${Math.round((needed - margin) / 1000)}s)`;
          guardedLog(() => logger.warn(`Gave ${record.job} back without running it: its claim waited ${Math.round((now - options.claim!.askedAt) / 1000)}s and has ${Math.round((options.claim!.end - now) / 1000)}s left, but ${need} and the worker keeps a margin of ${Math.round(margin / 1000)}s. It runs again in 1s; if this repeats, claiming is too slow — see docs/queues.md#running-jobs-at-once.`, base));
        }
        return 'returned';
      }
    }
    // Lost while the job was being prepared: it never starts.
    if (claim.keeper?.lost) return this.#lost(reserved, record.job, claim);
    logger.info(`Processing ${record.job}`, base);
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
        guardedLog(() => logger.warn(`Released ${record.job}: the worker is stopping and the job did not finish within the stop timeout`, context));
        await this.#emit(new JobReleased({ ...this.#about(reserved, record), attempt: reserved.attempts, delaySeconds: 0, reason: 'stopping', ms }));
        return 'interrupted';
      case 'error':
        // `job.once` on a key another attempt runs right now: this attempt never got to it — back to the queue, the attempt given back.
        if (settled.error instanceof JobOnceBusyError) {
          await this.#deps.driver.release(reserved, ONCE_BUSY_DELAY, { refund: true });
          const { error } = settled;
          guardedLog(() => logger.info(`Released ${record.job}: ${this.#message(error)} It runs again in ${ONCE_BUSY_DELAY}s, without using up a try.`, context));
          await this.#emit(new JobReleased({ ...this.#about(reserved, record), attempt: reserved.attempts, delaySeconds: ONCE_BUSY_DELAY, reason: 'busy', ms }));
          return 'released';
        }
        return this.#retryOrFail(reserved, prepared, settled.error, ms, 'error', { prepared, grace: stopTimeout, signal: options.signal, stoppedAt });
      case 'done':
        break;
    }

    const requested: Requested | undefined = settled.requested;
    if (requested?.kind === 'release') {
      const uncounted = requested.uncounted === true;
      // Released on its last attempt (by the job, or a middleware like withoutOverlapping): no attempt is left to run it. A release that does not count never used this one.
      if (!uncounted && reserved.attempts >= record.tries) {
        await this.#fail(reserved, record, new Error(`${record.job} was released on its last attempt (${reserved.attempts} of ${record.tries}) — give it more tries if it waits for something.`), '', ms, undefined, undefined, { prepared, grace: stopTimeout, signal: options.signal, stoppedAt });
        return 'failed';
      }
      const retryFor = retryForOf(prepared.job);
      if (retryFor !== undefined && this.#deps.clock.now() + Math.round(requested.delay * 1000) >= record.dispatchedAt + retryFor * 1000) {
        await this.#fail(reserved, record, new Error(`${record.job} was released, but its retryFor of ${retryFor}s ends before the next attempt.`), '', ms, undefined, undefined, { prepared, grace: stopTimeout, signal: options.signal, stoppedAt });
        return 'failed';
      }
      const availableAt = this.#deps.clock.now() + Math.round(requested.delay * 1000);
      // The claim is held here (`#holds`): a refund gives back this attempt of this claim only, the same as for a busy `job.once`.
      await this.#deps.driver.release(reserved, requested.delay, uncounted ? { refund: true, availableAt } : { availableAt });
      guardedLog(() => logger.info(`Released ${record.job} (${uncounted ? (requested.reason === 'throttled' ? 'paused after errors' : 'rate limited') : 'by the job'}), again in ${requested.delay}s${uncounted ? ', without using up a try' : ''}`, context));
      await this.#emit(new JobReleased({ ...this.#about(reserved, record), attempt: reserved.attempts, delaySeconds: requested.delay, reason: requested.reason ?? 'job', ms }));
      return 'released';
    }
    if (requested?.kind === 'fail') {
      await this.#fail(reserved, record, typeof requested.reason === 'string' ? new Error(requested.reason) : requested.reason, ' (by the job)', ms, undefined, undefined, { prepared, grace: stopTimeout, signal: options.signal, stoppedAt });
      return 'failed';
    }
    // Success hands the chain on — together with the acknowledgement (one atomic step of the driver). A discarded job
    // ends its chain: what comes next was waiting for it.
    const next = requested?.kind === 'discard' ? undefined : nextInChain(record, this.#deps.clock.now());
    const acknowledged = await this.#deps.driver.ack(reserved, next ? [{ queue: reserved.queue, payload: next, delaySeconds: 0, ...(record.chain?.[0]?.priority ? { priority: record.chain[0].priority } : {}) }] : []);
    if (!acknowledged) {
      // Another worker holds the job now: it acknowledges, frees the unique lock and hands the chain on.
      logger.warn(`${record.job} finished after its claim expired (retryAfterSeconds) — another worker may have run it as well`, context);
    } else {
      await this.#releaseUnique(record, 'done');
    }
    const dropped = requested?.kind === 'discard' && record.chain?.length ? ` (and the ${record.chain.length} job(s) chained after it)` : '';
    if (requested?.kind === 'discard') logger.info(`Discarded ${record.job}${dropped}${requested.reason ? `: ${requested.reason}` : ''}`, context);
    else logger.info(`Processed ${record.job}`, context);
    await this.#emit(new JobProcessed({ ...this.#about(reserved, record), attempt: reserved.attempts, ms, discarded: requested?.kind === 'discard' }));
    if (acknowledged && next) {
      const queued = (parseRecord(next) as { record: JobRecord }).record;
      await this.#emit(new JobQueued({ connection: this.#deps.connection, queue: reserved.queue, job: queued.job, jobId: queued.uuid, delaySeconds: 0 }));
    }
    return 'processed';
  }

  /**
   * The claims of one round, in order — the first that finds a job wins: named queues strictly (`reserve`), `*` (or no list)
   * as every other queue fairly (`reserveAny`).
   */
  #claims(list: readonly string[] | undefined): { next(): Promise<ReservedJob | undefined> } {
    const { driver } = this.#deps;
    const every = !list || list.every((queue) => queue === '*'); // also an empty list
    if (every) {
      const any = this.#any([]);
      return { next: () => any() };
    }
    const named = list.filter((queue) => queue !== '*');
    const steps: (() => Promise<ReservedJob | undefined>)[] = [];
    let group: string[] = [];
    const flush = () => {
      if (group.length === 0) return;
      const queues = group;
      steps.push(() => driver.reserve(queues));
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
      next: async () => {
        for (const step of steps) {
          const job = await step();
          if (job) return job;
        }
        return undefined;
      },
    };
  }

  /**
   * Every queue but `except`, fairly: the driver's `reserveAny` — or, for a driver without it, its `queues()` in turn (asked again
   * after a second or a round without a job; the queue after the one taken from last first).
   */
  #any(except: readonly string[]): () => Promise<ReservedJob | undefined> {
    const { driver } = this.#deps;
    if (driver.reserveAny) return () => driver.reserveAny!(except);
    if (!driver.queues) throw new Error('This queue driver can neither claim from every queue (reserveAny) nor list its queues (queues) — name the queues: --queue=mail,default.');
    let known: { queues: readonly string[]; at: number } | undefined;
    let last: string | undefined;
    return async () => {
      if (!known || performance.now() - known.at >= 1000) known = { queues: (await driver.queues()).filter((queue) => !except.includes(queue)), at: performance.now() };
      const start = last === undefined ? 0 : Math.max(0, known.queues.findIndex((queue) => queue > last!));
      const job = await driver.reserve([...known.queues.slice(start), ...known.queues.slice(0, start)]);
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
  #others(options: WorkOptions, every: number | false): { look(): Promise<void> } {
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
            if (taken.has(queue) || named.has(queue)) continue;
            const counts = driver.counts ? await driver.counts(queue) : { ready: await driver.size(queue), reserved: 0 };
            if (counts.ready > 0 && counts.reserved === 0) now.add(queue);
          }
        } catch (error) {
          logger.debug(`Could not look at the other queues: ${this.#message(error)}`);
          return;
        }
        for (const queue of now) {
          if (!waiting.has(queue)) continue;
          named.add(queue);
          logger.warn(
            `Jobs are waiting on the "${queue}" queue of the ${connection} connection, which this worker does not take (it takes ${list.join(', ')}). ` +
              `If no other worker takes it, start this one without --queue (a worker without --queue takes every queue) or with --queue=${[queue, ...list].join(',')} (in priority order).`,
            { queue, connection },
          );
        }
        waiting = now;
      },
    };
  }

  #about(reserved: ReservedJob, record: JobRecord) {
    return { connection: this.#deps.connection, queue: reserved.queue, job: record.job, jobId: record.uuid };
  }

  /** Frees a unique job's lock; a cache that fails is logged — the lock then expires after `uniqueFor`. */
  async #releaseUnique(record: JobRecord, moment: 'processing' | 'done'): Promise<void> {
    try {
      await releaseUnique(this.#deps.runner.cache, record, moment);
    } catch (error) {
      guardedLog(() => this.#deps.logger.child({ job: record.job, jobId: record.uuid }).warn(`Could not free the unique lock of ${record.job} (it expires after ${record.unique?.for}s): ${this.#message(error)}`));
    }
  }

  /** A job event to the app's listeners — whose errors are logged, never the job's. */
  async #emit(event: JobQueued | JobProcessing | JobProcessed | JobFailed | JobReleased): Promise<void> {
    if (!this.#deps.events) return;
    try {
      await this.#deps.events(event);
    } catch (error) {
      // A `JobQueued` names the job handed on, which is not the one running.
      const bindings = event instanceof JobQueued ? { dispatched: event.job, dispatchedId: event.jobId } : { job: event.job, jobId: event.jobId, attempt: event.attempt };
      guardedLog(() => this.#deps.logger.child(bindings).warn(`A listener of ${event.constructor.name} failed: ${this.#message(error)}`));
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
  ): Promise<{ kind: 'done'; requested: Requested | undefined } | { kind: 'error'; error: unknown } | { kind: 'interrupted' }> {
    // Never start a job whose claim is lost, whatever came before: the caller checks too, but a listener or the cache may have taken its time since.
    // Defensive (fail closed): the check before the call is synchronous, so this cannot be reached today.
    if (claim.lost.signal.aborted) return { kind: 'error', error: claim.lost.signal.reason };
    const timeout = timeoutOf(prepared.job);
    const abort = new AbortController();
    const timers = new AbortController();
    const running = this.#deps.runner
      .run(prepared, {
        attempt: reserved.attempts,
        queue: reserved.queue,
        connection: this.#deps.connection,
        signal: abort.signal,
        ...(this.#deps.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: this.#deps.retryAfterSeconds }),
        ...(this.#deps.retryAfterSeconds === undefined ? {} : { holdSeconds: this.#holdSeconds(prepared, grace, this.#deps.retryAfterSeconds) }),
        ...(claim.locks ? { locks: claim.locks } : {}),
        // A job unique until processing frees its key when its `handle()` is about to run, not before the middleware: an attempt held back keeps it.
        started: () => this.#releaseUnique(prepared.record, 'processing'),
        // A lost claim and a stop end the attempt without the job having failed: a middleware that counts errors leaves them out.
        interruption: (reason) => reason instanceof JobClaimLostError || reason instanceof WorkerStoppingError,
        bookkeeping: (error) =>
          guardedLog(() => this.#deps.logger.child({ job: prepared.record.job, jobId: prepared.record.uuid, attempt: reserved.attempts }).warn(`A middleware of ${prepared.record.job} could not do its bookkeeping in the cache: ${this.#message(error)}`, { queue: reserved.queue })),
      })
      .then(
        (requested) => ({ kind: 'done' as const, requested }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
    const wait = (ms: number) => pause(ms, timers.signal);
    const timedOut = wait(timeout * 1000).then((elapsed) => {
      if (elapsed) abort.abort(new JobTimeoutError(`${prepared.record.job} timed out after ${timeout}s`));
      return elapsed;
    });
    const stuck = timedOut.then((elapsed) => (elapsed ? wait(grace * 1000) : false)).then((elapsed) => (elapsed ? ({ kind: 'stuck', claimLost: false } as const) : undefined));
    const stopped = stopRequested(options.signal, timers.signal).then((requested) => (requested ? wait(grace * 1000) : false)).then((elapsed) =>
      elapsed ? ({ kind: 'interrupted' } as const) : undefined,
    );

    // A lost claim aborts `job.signal` too. The job gets `grace` to stop, but not past the end of the last confirmed claim (less the loop's margin):
    // another worker may take the job from then on, and `onStuck` must end this process before.
    const lost = stopRequested(claim.lost.signal, timers.signal)
      .then((requested) => {
        if (!requested) return false;
        abort.abort(claim.lost.signal.reason);
        const until = claim.keeper ? claim.keeper.confirmedEnd - (this.#margin() ?? 0) - performance.now() : Number.POSITIVE_INFINITY;
        return wait(Math.max(0, Math.min(grace * 1000, until)));
      })
      .then((elapsed) => (elapsed ? ({ kind: 'stuck', claimLost: true } as const) : undefined));

    // The worker needs the claim of a stuck job's neighbours back before that claim runs out: no more waiting for `grace`.
    const givenBack = stopRequested(options.interrupt, timers.signal).then((requested) => (requested ? ({ kind: 'interrupted' } as const) : undefined));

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
        guardedLog(() => this.#deps.logger.child({ job: prepared.record.job, jobId: prepared.record.uuid, attempt: reserved.attempts }).error(error.message));
        throw error;
      }
      if (first.kind === 'interrupted') abort.abort(new WorkerStoppingError('the worker is stopping'));
      if (first.kind === 'error' && abort.signal.aborted && abort.signal.reason instanceof JobTimeoutError && !(first.error instanceof JobTimeoutError)) {
        // The job stopped because of its timeout: say so, with what it threw as the cause.
        return { kind: 'error', error: new JobTimeoutError(abort.signal.reason.message, { cause: first.error }) };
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
  async #hold(reserved: ReservedJob, prepared: Extract<Prepared, { kind: 'foreign' }>, attempt: { readonly attempt: number; readonly queue: string; readonly connection: string }, claim: Claim): Promise<Outcome> {
    const { envelope, record, reason } = prepared;
    const name = envelope.job ?? '?';
    const error = new Error(reason);
    const failNow = async (cause: Error, how: string): Promise<Outcome> => {
      // A failed job is recorded before the driver is asked, and the record is not tied to the claim: the claim must be held.
      if (!(await this.#holds(claim))) return this.#lost(reserved, name, claim);
      const fail = () => this.#fail(reserved, record, cause, how, undefined, { ...(envelope.uuid === undefined ? {} : { uuid: envelope.uuid }), job: name }, prepared.issues ? schemaMismatch(name, prepared.issues) : undefined);
      await (record ? this.#deps.runner.unrunnable(record, attempt, cause, fail) : fail());
      return 'failed';
    };
    const id = envelope.uuid;
    if (id === undefined) return failNow(new Error(`${reason} It has no readable id, so it cannot be held for a worker that knows it.`), ' at once (it cannot run)');
    const now = this.#deps.clock.now();
    const { dispatchedAt, availableAt } = envelope;
    // A time ahead of this clock by more than a skew is a forged or broken record: held by it, it would wait far past six hours.
    if (dispatchedAt === undefined || dispatchedAt > now + CLOCK_SKEW_MS || (availableAt !== undefined && availableAt > now + CLOCK_SKEW_MS)) {
      return failNow(new Error(`${reason} Its dispatch time cannot be read, so it cannot be held for a worker that knows it.`), ' at once (it cannot run)');
    }
    const age = Math.max(0, (now - Math.max(dispatchedAt, availableAt ?? 0)) / 1000);
    if (age > FOREIGN_LIMIT_SECONDS) {
      return failNow(new Error(withCode('Q2', `${withoutCode(reason)} No worker could run it within ${FOREIGN_LIMIT_SECONDS / 3600} hours.`)), ' (no worker could run it in time)');
    }
    const delay = Math.min(300, Math.max(15, Math.floor(age / 4)));
    // Holding gives the attempt back: like a claim that waited, it needs no live claim, only no renewal that could still land after it.
    if (!(await this.#refundable(claim))) return this.#lost(reserved, name, claim);
    const release = async () => {
      await this.#deps.driver.release(reserved, delay, { refund: true });
      if (!this.#warnedAbout(id)) {
        guardedLog(() => this.#deps.logger.child({ job: name, jobId: id, attempt: reserved.attempts }).warn(`Holding ${name}: ${this.#message(error)} It waits for a worker that can run it, again in ${delay}s.`, { queue: reserved.queue }));
      }
      await this.#emit(new JobReleased({ connection: this.#deps.connection, queue: reserved.queue, job: name, jobId: id, attempt: reserved.attempts, delaySeconds: delay, reason: 'unknown' }));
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

  async #retryOrFail(reserved: ReservedJob, prepared: Extract<Prepared, { kind: 'ready' }>, error: unknown, ms: number | undefined, reason: 'error', final: FinalContext): Promise<Outcome> {
    const { record } = prepared;
    const context = { queue: reserved.queue, ...(ms === undefined ? {} : { ms }) };
    const { maxExceptions } = prepared.job;
    // Read from the stored record; a driver that keeps no count starts from 0 on every attempt.
    const exceptions = (record.exceptions ?? 0) + 1;
    if (reserved.attempts < record.tries && maxExceptions !== undefined && exceptions >= maxExceptions) {
      await this.#fail(reserved, record, error, ` after it threw ${exceptions} time${exceptions === 1 ? '' : 's'} (maxExceptions ${maxExceptions})`, ms, undefined, undefined, final);
      return 'failed';
    }
    if (reserved.attempts < record.tries) {
      const child = () => this.#deps.logger.child({ job: record.job, jobId: record.uuid, attempt: reserved.attempts });
      const delay = retryDelayOf(prepared.job, record, reserved.attempts, error, (problem, cause) =>
        guardedLog(() => child().warn(`Retry delay of ${record.job}: ${problem}${cause === undefined ? '' : `: ${this.#message(cause)}`}`, context)),
        (uuid) => !this.#warnedCappedAbout(uuid),
      );
      const now = this.#deps.clock.now();
      const retryFor = retryForOf(prepared.job);
      if (retryFor !== undefined && now + Math.round(delay * 1000) >= record.dispatchedAt + retryFor * 1000) {
        await this.#fail(reserved, record, error, ` (its retryFor of ${retryFor}s ends before the next attempt)`, ms, undefined, undefined, final);
        return 'failed';
      }
      await this.#deps.driver.release(reserved, delay, { availableAt: now + Math.round(delay * 1000), ...(maxExceptions === undefined ? {} : { exceptions }) });
      guardedLog(() => child().warn(`Attempt ${reserved.attempts} of ${record.tries} of ${record.job} failed, again in ${delay}s: ${this.#message(error)}`, context));
      await this.#emit(new JobReleased({ ...this.#about(reserved, record), attempt: reserved.attempts, delaySeconds: delay, reason, ...(ms === undefined ? {} : { ms }) }));
      return 'released';
    }
    await this.#fail(reserved, record, error, record.tries > 1 ? ` after ${record.tries} attempts` : '', ms, undefined, undefined, final);
    return 'failed';
  }

  /** `identity`: what a payload that is no record says about itself — its id, name and unique lock label the failure. */
  /** `reported`: what the error reporters are told instead of `error`, when its text quotes the payload. */
  /** `final`: the job and its readable payload — its `failed()` is called, if this worker removed the job; without it (a payload that cannot run) nothing is. */
  async #fail(reserved: ReservedJob, record: JobRecord | undefined, error: unknown, how: string, ms?: number, identity?: RecordIdentity, reported?: Error, final?: FinalContext): Promise<void> {
    const name = record?.job ?? identity?.job ?? '?';
    const uuid = record?.uuid ?? identity?.uuid ?? crypto.randomUUID();
    // Recorded first, then removed: a crash in between runs the job once more (at-least-once), it never vanishes.
    await this.#deps.failed.record({
      uuid,
      connection: this.#deps.connection,
      queue: reserved.queue,
      job: name,
      payload: reserved.payload,
      exception: describeError(error, this.#redactor),
      failedAt: this.#deps.clock.now(),
    });
    const removed = await this.#deps.driver.fail(reserved);
    const dropped = record?.chain?.length ? ` — the ${record.chain.length} job(s) chained after it will not run` : '';
    const bindings = { job: name, ...(record || identity?.uuid ? { jobId: uuid } : {}), attempt: reserved.attempts };
    const fields = { queue: reserved.queue, ...(ms === undefined ? {} : { ms }) };
    const line = `Failed ${name}${how}${dropped}: ${this.#message(error)}`;
    guardedLog(() => {
      if (this.#deps.errors && record?.fromReporter !== true) {
        // The payload is not in the context: only who ran where.
        const context = { job: name, jobId: uuid, queue: reserved.queue, connection: this.#deps.connection, attempt: String(reserved.attempts) };
        this.#deps.errors.report(reported ?? withoutValues(name, error), { source: 'job', context, log: { message: line, bindings, fields: { channel: 'queue', ...fields } } });
      } else {
        return this.#deps.logger.child(bindings).error(line, fields);
      }
    });
    // A unique job that failed for good is done: a new one with its key may be queued.
    const locked = record ?? (identity?.unique ? ({ uuid, job: name, unique: identity.unique } as JobRecord) : undefined);
    if (removed && locked) await this.#releaseUnique(locked, 'done');
    // Only the worker that removed the job calls it: with a lost claim another one holds the job and calls it (or finishes the job).
    if (final && removed) await this.#callFailed(final, reserved, name, error, bindings);
    await this.#emit(new JobFailed({ connection: this.#deps.connection, queue: reserved.queue, job: name, jobId: uuid, attempt: reserved.attempts, error: error instanceof Error ? error : new Error(String(error)) }));
  }

  /**
   * The job's `failed()`, bounded like an attempt: at the job's timeout its `job.signal` aborts; one that has not settled a grace
   * period later (or when a stop request has waited that long) is no longer waited for. What it throws is logged, masked; nothing stops the worker.
   */
  async #callFailed({ prepared, grace, signal, stoppedAt }: FinalContext, reserved: ReservedJob, name: string, error: unknown, bindings: Record<string, unknown>): Promise<void> {
    const timeout = timeoutOf(prepared.job);
    const abort = new AbortController();
    const timers = new AbortController();
    // The child logger is built inside the guard: a logger whose child() throws costs neither failed() nor JobFailed.
    const log = (message: string): void => guardedLog(() => this.#deps.logger.child(bindings).error(message, { queue: reserved.queue }));
    const running = this.#deps.runner
      .failed(prepared, { attempt: reserved.attempts, queue: reserved.queue, connection: this.#deps.connection, signal: abort.signal }, error)
      .then(
        () => undefined,
        (thrown: unknown) => log(`failed() of ${name} threw: ${this.#message(thrown)}`),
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
      .then((requested) => (requested ? wait(Math.max(0, grace * 1000 - (performance.now() - (stoppedAt() ?? performance.now())))) : false))
      .then((elapsed) => {
        if (elapsed) abort.abort(new JobTimeoutError('the worker is stopping'));
        return elapsed ? 0 : undefined;
      });
    try {
      const waited = await Promise.race([running.then(() => undefined), late.then((v) => v ?? never<number>()), stopped.then((v) => v ?? never<number>())]);
      if (waited !== undefined) log(`failed() of ${name} did not finish within ${waited === 0 ? `${grace}s of the stop request` : `its timeout of ${timeout}s and ${grace}s more`}; the worker does not wait for it`);
    } finally {
      timers.abort();
    }
  }

  /** An error's message for a log line — redacted like the stored error, by the same Redactor: a message may quote a secret. */
  #message(error: unknown): string {
    return this.#redactor.text(error instanceof Error ? error.message : String(error));
  }
}

/** An error that carries schema issues (a payload that no longer matches, a notification's data) is reported by its fields only: the issues quote the values. */
function withoutValues(job: string, error: unknown): unknown {
  const issues = typeof error === 'object' && error !== null ? (error as { issues?: unknown }).issues : undefined;
  return Array.isArray(issues) && issues.length > 0 ? schemaMismatch(job, issues) : error;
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
