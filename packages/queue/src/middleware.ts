import type { Cache, Limit } from '@marmeon/cache';
import type { Duration, StandardSchemaV1 } from '@marmeon/core';
import type { JobMiddleware, SchemaOutput } from './job.ts';
import { JOB_ATTEMPT_STATE, JOB_RELEASE_UNCOUNTED, JobOnceBusyError, type AttemptState } from './locks.ts';
import { MAX_DELAY_SECONDS, QueueError, spanSeconds } from './registry.ts';

type Limits = Limit | readonly Limit[];

/** What a value is, for a message: its kind only, never the value (it may hold personal data). */
function kindOf(value: unknown): string {
  return Array.isArray(value) ? 'a list' : value === null ? 'null' : value === undefined ? 'undefined' : `${typeof value === 'object' ? 'an' : 'a'} ${typeof value}`;
}

/**
 * Job middleware: at most `limit.maxAttempts` attempts per window and key, across all workers (a counter in the app's cache). An attempt
 * over the limit does not run: it goes back to the queue until the window ends, and it does not use up a try — `retryFor` ends the wait, not
 * `tries`. The limit is a `Limit` of `@marmeon/cache` (`Limit.perMinute(5).by(String(userId))`), a list of them, or a
 * function of the payload that returns either. With a list, the shortest windows are counted first and the count stops at the first limit
 * that is used up, so a refused attempt counts against the shorter windows only; the wait is until the used-up limits allow it again. Limits of
 * one window and key share a counter, in the place of the first of them, counted at most once per attempt against the smallest maximum.
 * On `sync` the job fails with a `QueueError`. The key goes into the name of the counter as given: use an id, never personal data. See `docs/queues.md#rate-limited-jobs`.
 *
 * The cache failing, or a value that is no `Limit`, fails the attempt: the job never runs past a limit that could not be checked.
 *
 * The type argument types the payload (the class is not known yet where its own static field is written). Only its `schema` is looked at.
 */
export function rateLimited<J extends { readonly schema: StandardSchemaV1 } = { readonly schema: StandardSchemaV1 }>(
  limit: Limits | ((payload: SchemaOutput<J['schema']>) => Limits | Promise<Limits>),
): JobMiddleware<SchemaOutput<J['schema']>> {
  return {
    async handle(context, next) {
      const given = typeof limit === 'function' ? await limit(context.payload) : limit;
      const cache = await context.cache();
      const { limitOf } = await import('@marmeon/cache/internal');
      const list = Array.isArray(given) ? Array.from(given as readonly unknown[]) : [given];
      // No limit at all is `Limit.none()`: an empty list is a mistake, and a hole in a list is not a limit.
      if (list.length === 0) throw new QueueError(`rateLimited() of ${context.job.name} needs at least one Limit; for no limit, use Limit.none().`);
      const limits = list.map((value) => {
        const found = limitOf(value);
        if (!found) throw new QueueError(`rateLimited() of ${context.job.name} needs a Limit of @marmeon/cache (\`Limit.perMinute(5).by(key)\`), not ${kindOf(value)}.`);
        // Fewer than one attempt can never be met: the job would wait for ever with its attempts untouched.
        if (found.maxAttempts < 1) throw new QueueError(`rateLimited() of ${context.job.name}: a limit allows at least 1 attempt per window, not ${found.maxAttempts}.`);
        if (found.decaySeconds > MAX_DELAY_SECONDS) throw new QueueError(`rateLimited() of ${context.job.name}: a window is at most ${MAX_DELAY_SECONDS} seconds, not ${found.decaySeconds}.`);
        return found;
      });
      // A limit without an end (`Limit.none()`) neither counts nor stops. Limits of one window and key share a counter, in the place of the first of
      // them: it counts at most once per attempt, against the strictest of their maximums. The rest, shortest window first (equal windows keep their order).
      const byCounter = new Map<string, { maxAttempts: number; decaySeconds: number; key: string }>();
      for (const found of limits) {
        if (found.maxAttempts === Number.POSITIVE_INFINITY) continue;
        const shared = byCounter.get(`${found.decaySeconds}/${found.key}`);
        if (shared === undefined) byCounter.set(`${found.decaySeconds}/${found.key}`, { ...found });
        else shared.maxAttempts = Math.min(shared.maxAttempts, found.maxAttempts);
      }
      const finite = [...byCounter.values()].sort((a, b) => a.decaySeconds - b.decaySeconds);
      // A job name has no `/` and the window is a number, so the key of one job never reads as the key of another.
      const counterOf = ({ decaySeconds, key }: { decaySeconds: number; key: string }) => `queue:rate:${context.job.name}/${decaySeconds}/${key}`;
      const remaining = async (counter: string, decaySeconds: number) => Math.min(decaySeconds, (await cache.ttlSeconds(counter)) ?? 0);
      const stopped = await firstUsedUp(cache, finite, counterOf);
      if (stopped === undefined) {
        await next();
        return;
      }
      let wait = await remaining(counterOf(finite[stopped]!), finite[stopped]!.decaySeconds);
      // The longer limits were not counted, but one that is used up already says how long the job has to wait: read, never count.
      for (const longer of finite.slice(stopped + 1)) {
        const counter = counterOf(longer);
        const count = await cache.get<unknown>(counter);
        if (typeof count === 'number' && count >= longer.maxAttempts) wait = Math.max(wait, await remaining(counter, longer.decaySeconds));
      }
      const release = (context.job as unknown as { [JOB_RELEASE_UNCOUNTED]?: (delay: number, reason: 'rate-limited') => void })[JOB_RELEASE_UNCOUNTED];
      if (typeof release !== 'function') throw new QueueError(`rateLimited() of ${context.job.name} found no way to give the attempt back: it runs only inside a worker or the sync connection of the same @marmeon/queue.`);
      release(Math.max(1, wait), 'rate-limited');
    },
  };
}

/** Counts the limits in order and stops at the first one over its maximum: its index, or `undefined` when all let the attempt through. */
async function firstUsedUp(cache: Cache, limits: readonly { maxAttempts: number; decaySeconds: number; key: string }[], counterOf: (limit: { decaySeconds: number; key: string }) => string): Promise<number | undefined> {
  for (const [index, limit] of limits.entries()) {
    const count: unknown = await cache.increment(counterOf(limit), 1, limit.decaySeconds);
    // Fails closed: a store that answers anything but a count after adding one (a custom store's `undefined`, `NaN`, a text, a 0 of a dropped write) would otherwise compare as "not over".
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw new QueueError(`The cache did not answer the counter of rateLimited() with a count of 1 or more, but with ${typeof count === 'number' ? (Number.isSafeInteger(count) ? 'a number below 1' : 'a number that is not a whole one') : count === null ? 'null' : `a ${typeof count}`}.`);
    if (count > limit.maxAttempts) return index;
  }
  return undefined;
}

/** What `throttleExceptions()` takes; `docs/queues.md#pausing-after-errors`. */
export interface ThrottleExceptionsOptions<P = unknown> {
  /** How many errors in one `decay` window open the breaker — a whole number ≥ 1. */
  readonly allow: number;
  /** How long the errors count and the breaker stays open, from the first error of the window: whole seconds, at most 2147483647. */
  readonly decay: Duration;
  /** Counts errors apart: an id (never personal data) or a function of the payload that returns one (not a promise). A function that returns no text fails the attempt. Without `by`, all attempts of the job share one count. */
  readonly by?: string | ((payload: P) => string);
  /** Which errors count; default every one. An error it refuses (`false`) is thrown as usual and not counted; a `when` that throws, or answers anything but `false`, counts the error. */
  readonly when?: (error: Error) => boolean;
}

/** The keys an attempt has counted an error under: two breakers of one job that share a counter add one error once. Keyed by the attempt's token, which a copy of the job context keeps. */
const counted = new WeakMap<object, Set<string>>();

/**
 * Job middleware, a circuit breaker: after `allow` errors of this job (with the same `by`) within `decay`, further attempts do not run — they go back
 * to the queue until the window ends, and a wait does not use up a try (`retryFor` ends it, not `tries`). An error that counts is thrown on as usual,
 * so the job retries with its own `tries`, `backoff` and `maxExceptions`; a clean run of `handle()` clears the count. A job that releases, discards or
 * fails itself, or is held back by another middleware, clears nothing. The count is read, then the job runs, then an error is added:
 * not atomic, so workers that look at the same moment may add more than `allow` errors before the breaker opens — it opens after at least `allow` errors.
 * Two breakers of one job with the same window and `by` share a counter that an error raises once. On `sync` an open breaker fails the job with a `QueueError`.
 * The `by` text goes into the name of the counter as given: use an id, never personal data. Without `by`, the errors of every payload count together. A busy `job.once()` (its `JobOnceBusyError` reaching the worker as it is), a lost claim and a
 * stopping worker are no errors of the job and never count, however the job wraps what it threw for the last two; its own timeout does. A `when` that throws, or answers anything but `false`, counts the error. A wrong option is a `QueueError`
 * when the middleware is made. See `docs/queues.md#pausing-after-errors`.
 *
 * The cache failing, or answering with anything but a count, fails the attempt before `handle()`: the job never runs past a breaker that could not be read.
 * After an error of the job, a counter that cannot be raised never replaces or changes that error: the worker logs the cache's error as a warning and the job's error is thrown as it was.
 *
 * The type argument types the payload (the class is not known yet where its own static field is written). Only its `schema` is looked at.
 */
export function throttleExceptions<J extends { readonly schema: StandardSchemaV1 } = { readonly schema: StandardSchemaV1 }>(
  options: ThrottleExceptionsOptions<SchemaOutput<J['schema']>>,
): JobMiddleware<SchemaOutput<J['schema']>> {
  if (typeof options !== 'object' || options === null) throw new QueueError(`throttleExceptions() takes an options object ({ allow, decay }), not ${kindOf(options)}.`);
  const { allow, by, when } = options;
  if (typeof allow !== 'number' || !Number.isSafeInteger(allow) || allow < 1) throw new QueueError(`throttleExceptions(): allow is a whole number of errors, 1 or more, not ${kindOf(allow)}.`);
  const raw = spanSeconds(options.decay);
  // A duration in fractions of a minute or hour (`{ minutes: 4.1 }`) is a float a hair off its whole seconds: rounded to the millisecond first.
  const decay = raw === undefined ? undefined : Math.round(raw * 1000) / 1000;
  if (decay === undefined || !Number.isSafeInteger(decay) || decay < 1 || decay > MAX_DELAY_SECONDS) throw new QueueError(`throttleExceptions(): decay is whole seconds from 1 to ${MAX_DELAY_SECONDS} (or a duration of them).`);
  if (by !== undefined && typeof by !== 'function' && (typeof by !== 'string' || by === '')) throw new QueueError(`throttleExceptions(): by is a text that is not empty, or a function of the payload that returns one, not ${kindOf(by)}.`);
  if (when !== undefined && typeof when !== 'function') throw new QueueError(`throttleExceptions(): when is a function of the error that returns a boolean, not ${kindOf(when)}.`);
  return {
    async handle(context, next) {
      const name = context.job.name;
      const given: unknown = typeof by === 'function' ? by(context.payload) : by;
      // Only a `by` that is missing from the options means one counter for the job: a function that answers nothing never falls back to it.
      if (by !== undefined && (typeof given !== 'string' || given === '')) throw new QueueError(`The by of throttleExceptions() for ${name} must give a text that is not empty, not ${kindOf(given)}.`);
      const state = (context.job as unknown as { [JOB_ATTEMPT_STATE]?: AttemptState })[JOB_ATTEMPT_STATE];
      // A job name has no `/` and the window is a number, so the key of one job never reads as the key of another.
      const counter = `queue:exceptions:${name}/${decay}/${given ?? ''}`;
      const cache = await context.cache();
      const count: unknown = await cache.get<unknown>(counter);
      // Fails closed: an answer that is no count would compare as "not open" and let the job run past a breaker that was not read.
      if (count !== undefined && count !== null && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)) throw new QueueError(`The cache did not answer the counter of throttleExceptions() with a count, but with ${kindOf(count)}.`);
      if (typeof count === 'number' && count >= allow) {
        const release = (context.job as unknown as { [JOB_RELEASE_UNCOUNTED]?: (delay: number, reason: 'throttled') => void })[JOB_RELEASE_UNCOUNTED];
        if (typeof release !== 'function') throw new QueueError(`throttleExceptions() of ${name} found no way to give the attempt back: it runs only inside a worker or the sync connection of the same @marmeon/queue.`);
        const left: unknown = await cache.ttlSeconds(counter);
        // No time left is known for a key that has no expiry, and for one that ended since the read: the first waits the whole window, the second a second.
        const known = typeof left === 'number' && Number.isFinite(left) && left > 0;
        release(known ? Math.max(1, Math.min(decay, left)) : (await cache.has(counter)) ? decay : 1, 'throttled');
        return;
      }
      try {
        await next();
      } catch (thrown) {
        // No error of the job: a busy `job.once()` gives the attempt back, and a lost claim or a stopping worker ends it. The state of the attempt says so, never the value thrown (it may be wrapped).
        if (!(thrown instanceof JobOnceBusyError) && state?.interrupted() !== true) await countError(cache, counter, decay, state, context.job, thrown, when);
        throw thrown;
      }
      // Only a `handle()` that ran and ended without asking for a release, discard or failure is a success: an inner middleware's halt clears nothing.
      if (state?.ranClean() === true) {
        // The job has run: a cache that cannot forget must not make it run again. The counter ends with its window, the cautious way.
        await cache.forget(counter).catch(() => {});
      }
    },
  };
}

/** Adds one error to the counter, once per attempt and counter. Never throws: the error being counted is the one that must reach the worker. */
async function countError(cache: Cache, counter: string, decay: number, state: AttemptState | undefined, job: object, thrown: unknown, when: ((error: Error) => boolean) | undefined): Promise<void> {
  try {
    let counts = true;
    if (when !== undefined) {
      // A filter that throws counts the error: the breaker errs towards opening.
      try {
        counts = when(thrown instanceof Error ? thrown : new Error(String(thrown))) !== false;
      } catch {
        counts = true;
      }
    }
    if (!counts) return;
    const attempt = state?.token ?? job;
    const keys = counted.get(attempt) ?? new Set<string>();
    counted.set(attempt, keys);
    if (keys.has(counter)) return;
    keys.add(counter);
    const total: unknown = await cache.increment(counter, 1, decay);
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1) throw new QueueError(`The cache did not answer the counter of throttleExceptions() with a count of 1 or more, but with ${kindOf(total)}.`);
  } catch (failure) {
    // The job's own error stays untouched; the failure of the cache goes to the worker's log.
    try {
      state?.warn(failure);
    } catch {
      // A log sink that fails must not replace the job's error either.
    }
  }
}

/** Job middleware: the job is discarded, without running, when `condition(payload)` returns true. See `docs/queues.md#skipping-a-job`. */
export function skipIf<J extends { readonly schema: StandardSchemaV1 } = { readonly schema: StandardSchemaV1 }>(
  condition: (payload: SchemaOutput<J['schema']>) => boolean | Promise<boolean>,
): JobMiddleware<SchemaOutput<J['schema']>> {
  return skipping('skipIf()', condition, true);
}

/** Job middleware: the job is discarded, without running, unless `condition(payload)` returns true. See `docs/queues.md#skipping-a-job`. */
export function skipUnless<J extends { readonly schema: StandardSchemaV1 } = { readonly schema: StandardSchemaV1 }>(
  condition: (payload: SchemaOutput<J['schema']>) => boolean | Promise<boolean>,
): JobMiddleware<SchemaOutput<J['schema']>> {
  return skipping('skipUnless()', condition, false);
}

function skipping<P>(name: string, condition: (payload: P) => boolean | Promise<boolean>, skipWhen: boolean): JobMiddleware<P> {
  if (typeof condition !== 'function') throw new QueueError(`${name} takes a function of the payload that returns a boolean, not ${kindOf(condition)}.`);
  return {
    async handle(context, next) {
      const met: unknown = await condition(context.payload);
      // Fails closed: a condition that answers `undefined` (a forgotten return) neither skips nor lets the job run.
      if (typeof met !== 'boolean') throw new QueueError(`The condition of ${name} for ${context.job.name} must return true or false, not ${kindOf(met)}.`);
      if (met === skipWhen) {
        context.job.discard(`skipped by ${name}`);
        return;
      }
      await next();
    },
  };
}
