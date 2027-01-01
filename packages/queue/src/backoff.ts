import type { Duration, DurationParts } from '@marmeon/core';
import { errorOf } from '@marmeon/core/internal';
import { backoffDelay, type JobRecord } from './driver.ts';
import type { JobClass } from './job.ts';
import { MAX_DELAY_SECONDS, QueueError, spanSeconds } from './registry.ts';

/** Most entries `exponentialBackoff()` lists: the last one repeats for every later retry. */
const MAX_ENTRIES = 32;

/** Options of {@link exponentialBackoff}. */
export interface ExponentialBackoffOptions {
  /** What each wait is multiplied by (≥ 1, default 2). */
  readonly factor?: number;
  /** The longest wait — seconds or a duration, at least the first wait. Default one hour: a first wait above that needs a `max`. */
  readonly max?: Duration;
}

/**
 * The waits of a job that retries with growing pauses — for `static backoff`: `exponentialBackoff(10)` is
 * `[10, 20, 40, …, 3600]`, ending with the first wait of at least `max` (cut to `max`), at most 32 entries long. The queue
 * stores the list as it is (seconds), so every worker applies the same pauses. It throws a `QueueError` for a first wait of 0 or
 * less, a `factor` below 1, a `max` below the first wait, a list whose waits reach more than 2147483647 seconds (about 68 years; give a shorter first wait, a smaller `max` or a smaller `factor`), and a first wait above the default `max` of one hour when you give no
 * `max`. See `docs/queues.md#backoff`.
 *
 * ```ts
 * static readonly backoff = exponentialBackoff(5, { max: 60 });   // 5, 10, 20, 40, 60, 60, …
 * ```
 */
export function exponentialBackoff(first: Duration, options: ExponentialBackoffOptions = {}): readonly Duration[] {
  const start = spanSeconds(first);
  const factor = options.factor ?? 2;
  const max = options.max === undefined ? 3600 : spanSeconds(options.max);

  if (start === undefined || !(start > 0))
    throw new QueueError('exponentialBackoff(): the first wait must be seconds > 0 or a duration like { seconds: 10 }.');
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 1)
    throw new QueueError('exponentialBackoff(): factor must be a number ≥ 1.');
  if (options.max === undefined && start > max!)
    throw new QueueError(
      'exponentialBackoff(): a first wait above one hour, the default max, needs a max of its own: exponentialBackoff(first, { max }).',
    );
  if (max === undefined || !(max >= start))
    throw new QueueError('exponentialBackoff(): max must be seconds or a duration, and at least the first wait.');
  const waits: number[] = [];
  let wait = start;

  while (waits.length < MAX_ENTRIES) {
    if (wait >= max) {
      waits.push(max);
      break;
    }

    waits.push(wait);
    wait *= factor;
  }

  // The waits only grow: the last one is the longest.
  const last = waits[waits.length - 1]!;

  if (last > MAX_DELAY_SECONDS)
    throw new QueueError(
      `exponentialBackoff(): the waits reach ${last} seconds, more than ${MAX_DELAY_SECONDS} — give a shorter first wait, a smaller max or a smaller factor.`,
    );

  return waits;
}

/**
 * The seconds a failed attempt waits: `static retryDelay` of the job when it gives a valid span, else the record's `backoff`;
 * then `static jitter` takes off up to that share. A throwing or invalid `retryDelay`, or one above 2147483647 seconds, falls back to the record and calls `warn`.
 * A stored wait above 2147483647 seconds is cut to it, and `warn` hears of it when `firstCapped(record.uuid)` says it is the first time.
 */
export function retryDelayOf(
  job: JobClass,
  record: JobRecord,
  attempt: number,
  error: unknown,
  warn: (problem: string, cause?: unknown) => void,
  firstCapped: (uuid: string) => boolean = () => true,
): number {
  let delay: number | undefined;

  if (typeof job.retryDelay === 'function') {
    try {
      const given = job.retryDelay(attempt, errorOf(error));

      if (given !== undefined) {
        if (typeof given === 'object' && given !== null && typeof (given as { then?: unknown }).then === 'function') {
          // Nobody awaits it: a rejected native promise would crash the worker with the error's text unmasked. Its own `then`
          // may be replaced, so the handler goes on through Promise.prototype.then; another thenable is never called.
          if (given instanceof Promise) Promise.prototype.then.call(given, undefined, () => {});
          warn('retryDelay() returned a promise; it must return the wait at once, so the job waits as its backoff says');
        } else {
          delay = isSpan(given) ? spanSeconds(given) : undefined;
          if (delay === undefined || delay < 0) {
            delay = undefined;
            warn('retryDelay() returned something that is no span of seconds ≥ 0; the job waits as its backoff says');
          } else if (delay > MAX_DELAY_SECONDS) {
            delay = undefined;
            warn(
              `retryDelay() returned more than ${MAX_DELAY_SECONDS} seconds, the longest a queue holds; the job waits as its backoff says`,
            );
          }
        }
      }
    } catch (thrown) {
      warn('retryDelay() threw; the job waits as its backoff says', thrown);
    }
  }

  let seconds = delay ?? backoffDelay(record.backoff, attempt);

  if (seconds > MAX_DELAY_SECONDS) {
    // A record written by an older release or another writer: the driver would refuse it, and the worker must not die on that.
    seconds = MAX_DELAY_SECONDS;
    if (firstCapped(record.uuid))
      warn(
        `the stored backoff of the job is more than ${MAX_DELAY_SECONDS} seconds, the longest a queue holds; the job waits ${MAX_DELAY_SECONDS} seconds`,
      );
  }

  const { jitter } = job;

  if (typeof jitter !== 'number' || !(jitter > 0 && jitter <= 1)) return seconds;

  return Math.round(seconds * (1 - jitter * Math.random()) * 1000) / 1000;
}

/** The parts of a `Duration` object, bound to the public type: a part added there fails the check below. */
const PARTS = ['days', 'hours', 'minutes', 'seconds', 'milliseconds'] as const satisfies readonly (keyof DurationParts)[];
const _allParts: [Exclude<keyof DurationParts, (typeof PARTS)[number]>] extends [never] ? true : never = true;

void _allParts;

/**
 * A finite number, a plain object, or an object that reads at least one part (`days` … `milliseconds`) as a number — a class instance
 * with a getter, a `Temporal.Duration`. Not an array, a Date, a Map or another object that would read as 0. Whether the parts are
 * valid stays with `spanSeconds`.
 */
function isSpan(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;

  if (prototype === Object.prototype || prototype === null) return true;

  return PARTS.some((part) => typeof (value as Record<string, unknown>)[part] === 'number');
}
