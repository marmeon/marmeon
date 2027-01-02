import type { Cache, Lock } from '@marmeon/cache';
import { durationToSeconds, type Duration, type StandardSchemaV1 } from '@marmeon/core';
import { messageOf } from '@marmeon/core/internal';
import type { JobRecord, UniqueRecord } from './driver.ts';
import type { JobMiddleware, JobStatics, SchemaOutput, UniqueDispatchOptions } from './job.ts';
import { describeKind, JobKeyLockError, MAX_DELAY_SECONDS, QueueError, type JobRegistry } from './registry.ts';
import { longTimeout } from './timers.ts';

// Unique jobs, `withoutOverlapping` and `job.once`: locks and markers in the app's cache (@marmeon/cache, an
// optional peer — loaded where it is used). Every lock expires, so a crashed worker never blocks a key for good.

/** Seconds a unique lock holds at most, unless `uniqueFor` says otherwise. */
export const DEFAULT_UNIQUE_FOR = 3600;
/** Seconds a `job.once` marker is kept, unless `{ for }` says otherwise. */
export const DEFAULT_ONCE_FOR = 86_400;

/** The app's cache, for the queue's locks — or an error saying how to get one. */
export type CacheSource = () => Promise<Cache>;

/** The seconds of a span, or NaN when it is neither seconds nor a duration. */
function spanOf(value: Duration): number {
  try {
    return durationToSeconds(value);
  } catch {
    return Number.NaN;
  }
}

function seconds(value: Duration, what: string): number {
  const result = spanOf(value);

  if (!Number.isFinite(result) || result <= 0 || result > MAX_DELAY_SECONDS) {
    throw new QueueError(
      `${what} must be seconds > 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not ${JSON.stringify(value)}.`,
    );
  }

  return result;
}

/**
 * The error for a per-job key `key` of the job `job` that names the lock of another registered job — or `undefined`: a lock
 * is named by the job's name and the key, so `reports` with `daily:7` and `reports:daily` with `7` are one lock. The key
 * must go past `daily:`, because an empty key of the longer job is refused anyway.
 */
export function keyLockConflict(
  registry: JobRegistry,
  job: string,
  key: string,
  kind: JobKeyLockError['kind'],
): JobKeyLockError | undefined {
  for (const other of registry.all()) {
    if (typeof other.job !== 'string' || !other.job.startsWith(`${job}:`)) continue;
    const rest = other.job.slice(job.length + 1);

    if (key.startsWith(`${rest}:`) && key.length > rest.length + 1) {
      return new JobKeyLockError(
        `A key of the job "${job}" that continues past "${rest}:" names the same lock as a key of the job "${other.job}". Rename one of the jobs so it does not begin with the other's name and a colon, or build the key so it does not start with "${rest}:". See docs/queues.md#unique-jobs.`,
        job,
        other.job,
        key,
        kind,
      );
    }
  }

  return undefined;
}

/**
 * @internal The registry the runner puts on the `JobContext` of an attempt, for the checks that need the other jobs' names. An own
 * enumerable symbol property, so a middleware's copy (`{ ...context.job }`) keeps it. A `handle()` called by hand with a
 * context that has none (outside a runner) skips the check of {@link keyLockConflict}.
 */
export const JOB_REGISTRY = Symbol.for('marmeon.queue.registry');

/**
 * @internal Put on the `JobContext` of an attempt by the runner: `(delay, reason) => void` ends the attempt with a release that does not use up
 * the attempt — a middleware that held the job back (`rateLimited()`, `throttleExceptions()`) never ran it. An own enumerable symbol property, so a middleware's copy keeps it.
 * A plain `Symbol`, not `Symbol.for`: only this module's runner and middleware share it, so no other code can find it by its name, and a second copy of the
 * package finds none and fails the attempt instead of releasing it.
 */
export const JOB_RELEASE_UNCOUNTED = Symbol('marmeon.queue.release-uncounted');

/** @internal What the runner tells a middleware about its attempt, under {@link JOB_ATTEMPT_STATE}. */
export interface AttemptState {
  /** One object per attempt: a middleware's copy of the job context keeps it by reference, so it names the attempt, not the copy. */
  readonly token: object;
  /** True once `handle()` of the job has run and the attempt asked for no release, discard or failure — the one case a middleware may call a success. */
  ranClean(): boolean;
  /** True when the attempt's signal aborted for a reason that is no failure of the job: its claim is lost, or the worker is stopping. Read from the attempt, never from what the job threw. */
  interrupted(): boolean;
  /** Reports that a middleware or `job.once()` could not do its bookkeeping (the cache failed): the worker and the sync connection log it as a warning. */
  warn(error: unknown): void;
}

/** @internal Put on the `JobContext` of an attempt by the runner: its {@link AttemptState}. A plain `Symbol`, like {@link JOB_RELEASE_UNCOUNTED}. */
export const JOB_ATTEMPT_STATE = Symbol('marmeon.queue.attempt-state');

/** @internal The locks of one attempt that its worker renews together with the claim: the runner puts the registry on the `JobContext`, like {@link JOB_REGISTRY}. */
export const JOB_LOCKS = Symbol.for('marmeon.queue.locks');

/**
 * The framework's locks of one attempt (`withoutOverlapping`, `job.once`) while its worker renews the claim. They are taken for
 * `retryAfterSeconds` like the claim, and the {@link ClaimKeeper} takes them again — `Lock.get()` of the same owner sets a full span from now,
 * and fails for a lock another owner holds now — after each confirmed renewal of the claim. So after a crash the lock ends a moment after the claim (it is taken after the confirmed renewal, and the cache's clock is not the queue's),
 * and a lock never runs out under a job that is still renewed. A lock that is released is removed first.
 */
export class AttemptLocks {
  readonly #locks = new Set<Lock>();
  #renewing: Promise<unknown> | undefined;
  readonly #lost: AbortSignal;

  /** `lost`: aborted when the claim is lost — nobody renews then, and a release does not wait for a renewal still out. */
  constructor(lost: AbortSignal) {
    this.#lost = lost;
  }

  /** Renews `lock` from now on; the returned function removes it — call it before `lock.release()`. */
  add(lock: Lock): () => Promise<void> {
    this.#locks.add(lock);

    return async () => {
      this.#locks.delete(lock);
      // A renewal in flight could take the lock again after the release: wait for it. When the claim is lost nothing waits (the renewal may
      // hang), and the lock is freed once the renewal comes back — a release by its owner is idempotent and undoes a late retake.
      const pending = this.#renewing;

      if (!pending) return;
      const settled = pending.then(
        () => undefined,
        () => undefined,
      );
      const off = new AbortController();
      const lostFirst = this.#lost.aborted
        ? true
        : await Promise.race([
            settled.then(() => false),
            new Promise<boolean>((resolve) =>
              this.#lost.addEventListener('abort', () => resolve(true), { once: true, signal: off.signal }),
            ),
          ]);

      off.abort();
      if (lostFirst) void settled.then(() => lock.release()).catch(() => {});
    };
  }

  /**
   * Takes every lock again for its full span. `false` when one is another's now (the claim cannot be vouched for), rejects when the cache fails;
   * the keeper treats both like a failed renewal of the claim, so the claim counts as lost at the latest when the locks could run out.
   */
  async renew(): Promise<boolean> {
    const pass = Promise.all([...this.#locks].map((lock) => lock.get()));

    this.#renewing = pass;
    try {
      return (await pass).every(Boolean);
    } finally {
      if (this.#renewing === pass) this.#renewing = undefined;
    }
  }
}

/** What a unique dispatch holds: the lock of its key. `until` may be `'expiry'`, which the record never stores ({@link storedUnique}). */
export interface UniqueDispatch extends Omit<UniqueRecord, 'until'> {
  readonly until: UniqueRecord['until'] | 'expiry';
}

/** What a unique dispatch takes: the lock's name and span, and when a worker frees it. */
export function uniqueRecord(job: JobStatics, options: UniqueDispatchOptions, registry: JobRegistry): UniqueDispatch {
  if (typeof options.unique !== 'string' || options.unique === '')
    throw new QueueError(`unique must be a non-empty key, like \`stats:\${userId}\` (dispatching ${job.job}).`);
  const until = options.uniqueUntil ?? 'done';

  if (until !== 'processing' && until !== 'done' && until !== 'expiry')
    throw new QueueError(`uniqueUntil is 'processing', 'done' or 'expiry', not ${JSON.stringify(until)}.`);
  if (until === 'expiry' && options.uniqueFor === undefined)
    throw new QueueError(
      `uniqueUntil: 'expiry' needs uniqueFor, the window in which at most one ${job.job} job with the key is queued, like \`uniqueFor: { minutes: 10 }\`.`,
    );
  const conflict = keyLockConflict(registry, job.job, options.unique, 'unique');

  if (conflict) throw conflict;

  return {
    lock: `queue:unique:${job.job}:${options.unique}`,
    key: options.unique,
    for: options.uniqueFor === undefined ? DEFAULT_UNIQUE_FOR : seconds(options.uniqueFor, 'uniqueFor'),
    until,
  };
}

/**
 * Refuses an `'expiry'` lock that would run out before its job is due: `delay` (seconds, as parsed) of at least `uniqueFor` lets more jobs
 * with the key be queued in the window. The caller passes 0 for the `sync` connection, which ignores a delay.
 */
export function refuseDelayedExpiry(unique: UniqueDispatch, job: string, delay: number): void {
  if (unique.until === 'expiry' && delay >= unique.for) {
    throw new QueueError(
      `uniqueUntil: 'expiry' needs a delay shorter than uniqueFor: ${job} would be due after ${delay}s, but its lock holds for ${unique.for}s, so more jobs with the key could be queued meanwhile. Give a shorter delay or a longer uniqueFor.`,
    );
  }
}

/**
 * What the job's record carries of its unique lock — `undefined` for `'expiry'`: no worker frees or renews such a lock, and a worker
 * that does not know the value would free it when the job is done, which lets a second job in earlier than the window.
 */
export function storedUnique(unique: UniqueDispatch): UniqueRecord | undefined {
  return unique.until === 'expiry' ? undefined : { ...unique, until: unique.until };
}

/** The unique lock of a job — its owner is the job's id, so any process can free it later (`cache.lock(name, s, owner)`). */
export function uniqueLock(cache: Cache, unique: Pick<UniqueRecord, 'lock' | 'for'>, owner: string): Lock {
  return cache.lock(unique.lock, unique.for, owner);
}

/** How long freeing a lock after its work waits for the cache: the 2 seconds `schedule:work` gives its locks when it stops. */
export const FREE_WAIT_MS = 2000;

/**
 * @internal Runs `free` and waits at most `ms` for it. Rejects with its error, or with one saying the cache did not answer.
 * A late answer is dropped, a late rejection is handled (the race holds a reaction on it), and a late success can only
 * free this owner's lock. The timer is not unref'ed, so a process that waits only for this call lives until the bound.
 */
export async function freeWithin<T>(free: () => Promise<T>, ms: number = FREE_WAIT_MS): Promise<T> {
  const work = (async () => free())();
  let timer: { clear(): void } | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = longTimeout(() => reject(new Error(`the cache did not answer within ${ms} ms`)), ms);
  });

  try {
    return await Promise.race([work, expired]);
  } finally {
    timer?.clear();
  }
}

/**
 * Frees the unique lock of a job (if it has one and still holds it) — when it starts (`processing`) or ends (`done`). A cache that
 * does not answer within 2 seconds counts as a failure; the lock then expires on its own.
 */
export async function releaseUnique(
  cache: CacheSource,
  record: JobRecord | undefined,
  moment: 'processing' | 'done',
): Promise<void> {
  if (!record?.unique) return;
  // A job unique until it is done keeps its lock while it starts (and while it retries).
  if (moment === 'processing' && record.unique.until !== 'processing') return;
  const unique = record.unique;

  await freeWithin(async () => uniqueLock(await cache(), unique, record.uuid).release());
}

/** Seconds until an attempt that found its `job.once` key busy runs again. */
export const ONCE_BUSY_DELAY = 5;

/**
 * Thrown when another attempt runs `job.once(key)` right now — the worker puts this attempt back for {@link ONCE_BUSY_DELAY}
 * seconds without counting it: it never got to run `fn`. On `sync` it fails the job.
 */
export class JobOnceBusyError extends Error {
  override name = 'JobOnceBusyError';
}

/**
 * Frees a lock after the work it guarded. A cache that fails then must not replace the outcome: with a `warn` hook the failure is
 * reported (the lock expires after `lock.seconds`) and the work keeps its result; without one it is thrown after a success (nothing
 * is swallowed) and dropped after a failure (the error of the work is the one to see). A cache that does not answer within 2 seconds counts as a failure. No lock name in the message: it holds payload-dependent keys.
 */
async function freeAfter(lock: Lock, what: string, warn: ((error: unknown) => void) | undefined, failed: boolean): Promise<void> {
  try {
    await freeWithin(() => lock.release());
  } catch (error) {
    if (warn) {
      try {
        warn(
          new Error(`${what} could not free its lock, which expires after ${lock.seconds}s: ${messageOf(error)}`, {
            cause: error,
          }),
        );
      } catch {
        // A hook that fails must not replace the outcome either.
      }

      return;
    }

    if (!failed) throw error;
  }
}

/** `job.once(key, fn)`: `fn` only without a marker for `key`; the marker after `fn` succeeded (see `JobContext.once`). */
export async function runOnce(
  cache: CacheSource,
  key: string,
  fn: () => unknown,
  options: { for?: Duration; lockSeconds: number; locks?: AttemptLocks; warn?: (error: unknown) => void },
): Promise<boolean> {
  if (typeof key !== 'string' || key === '') throw new QueueError('job.once() needs a key, like `welcome-mail:${user.id}`.');
  const ttl = options.for === undefined ? DEFAULT_ONCE_FOR : seconds(options.for, 'job.once(): { for }');
  const store = await cache();
  const marker = `queue:once:${key}`;

  if (await store.has(marker)) return false;
  // Two attempts with the same key at once (a claim that expired while its worker still ran): only one runs `fn`.
  const lock = store.lock(`queue:once-lock:${key}`, options.lockSeconds);

  if (!(await lock.get())) throw new JobOnceBusyError('job.once() found its key running in another attempt.');
  const forget = options.locks?.add(lock);

  let failed = true;

  try {
    if (await store.has(marker)) {
      failed = false;

      return false;
    }

    await fn();
    // The gap `once` admits: a crash right here — after `fn`, before the marker — runs `fn` again on the next attempt.
    await store.put(marker, 1, ttl);
    failed = false;

    return true;
  } finally {
    await forget?.();
    await freeAfter(lock, 'job.once()', options.warn, failed);
  }
}

/** Options of {@link withoutOverlapping}. */
export interface WithoutOverlappingOptions {
  /** How long until the job runs again when another holds the key (seconds or a duration, at most 2147483647 seconds, about 68 years — more throws a `QueueError` when `withoutOverlapping()` is called; default 5). Each wait is an attempt: give the job `tries`. On `sync` the job fails with a `QueueError`. */
  readonly releaseAfter?: Duration;
  /** How long the lock holds at most (seconds or a duration, at most 2147483647 seconds — more throws a `QueueError` when `withoutOverlapping()` is called; default: the connection's `retryAfterSeconds`, taken again with each renewal of the claim — see `docs/queues.md#timeouts-and-retryafterseconds`). A value you give is not renewed. */
  readonly expiresAfter?: Duration;
  /** Share the key with other jobs (default: per job — `stats:1` of one job does not block `stats:1` of another). */
  readonly shared?: boolean;
}

/**
 * Job middleware: never two attempts with the same key at once — on any worker (a lock in the app's cache). An attempt
 * that finds the key taken does not run; it goes back to the queue for `releaseAfter` (an attempt counts); on `sync` the job fails with a `QueueError`. See
 * `docs/queues.md#job-middleware`.
 *
 * A per-job key (without `shared`) that would name the lock of another job — the job `reports` with `daily:7` while `reports:daily` exists — fails the job at once, without retrying, with a `QueueError`: it goes to the failed jobs (on `sync`, the dispatch call throws).
 *
 * The type argument types the payload (the class is not known yet where its own static field is written). Only its
 * `schema` is looked at — a constraint on the whole job class would refer to the field being written.
 */
export function withoutOverlapping<J extends { readonly schema: StandardSchemaV1 } = { readonly schema: StandardSchemaV1 }>(
  key: string | ((payload: SchemaOutput<J['schema']>) => string),
  options: WithoutOverlappingOptions = {},
): JobMiddleware<SchemaOutput<J['schema']>> {
  const releaseAfter = options.releaseAfter === undefined ? 5 : spanOf(options.releaseAfter);

  if (!(releaseAfter >= 0 && releaseAfter <= MAX_DELAY_SECONDS))
    throw new QueueError(
      `withoutOverlapping(): releaseAfter must be seconds ≥ 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not ${JSON.stringify(options.releaseAfter)}.`,
    );
  const expiresAfter =
    options.expiresAfter === undefined ? undefined : seconds(options.expiresAfter, 'withoutOverlapping(): expiresAfter');

  return {
    async handle(context, next) {
      const name = typeof key === 'string' ? key : key(context.payload);

      if (typeof name !== 'string' || name === '') {
        const got = name === '' ? 'an empty text' : describeKind(name);

        throw new QueueError(
          `withoutOverlapping() of ${context.job.name} needs a key that is a text that is not empty, not ${got}.`,
        );
      }

      if (!options.shared) {
        const registry = (context.job as { [JOB_REGISTRY]?: JobRegistry })[JOB_REGISTRY];
        const conflict = registry && keyLockConflict(registry, context.job.name, name, 'overlap');

        if (conflict) {
          // The same key conflicts on every attempt: the job fails now instead of using up its tries.
          context.job.fail(conflict);

          return;
        }
      }

      const lockName = options.shared ? `queue:overlap:${name}` : `queue:overlap:${context.job.name}:${name}`;
      // The span of a claim: with renewals of claims the worker takes the lock again with each one, so it ends a moment after the claim after a crash.
      // An `expiresAfter` you give is yours and is not renewed.
      const lock = (await context.cache()).lock(
        lockName,
        expiresAfter ?? context.retryAfterSeconds ?? context.timeoutSeconds + 60,
      );

      if (!(await lock.get())) {
        context.job.release(releaseAfter);

        return;
      }

      const locks = expiresAfter === undefined ? (context.job as { [JOB_LOCKS]?: AttemptLocks })[JOB_LOCKS] : undefined;
      const forget = locks?.add(lock);

      const state = (context.job as unknown as { [JOB_ATTEMPT_STATE]?: AttemptState })[JOB_ATTEMPT_STATE];

      try {
        await next();
      } catch (error) {
        await forget?.();
        await freeAfter(lock, 'withoutOverlapping()', state?.warn, true);
        throw error;
      }

      await forget?.();
      await freeAfter(lock, 'withoutOverlapping()', state?.warn, false);
    },
  };
}
