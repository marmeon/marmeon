import type { Cache, Limit } from '@marmeon/cache';
import type { StandardSchemaV1 } from '@marmeon/core';
import type { JobMiddleware, SchemaOutput } from './job.ts';
import { JOB_RELEASE_UNCOUNTED } from './locks.ts';
import { MAX_DELAY_SECONDS, QueueError } from './registry.ts';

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
