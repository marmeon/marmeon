import type { Duration } from '@marmeon/core';
import { takeLock, type Lock } from './cache.ts';

/** A lock held for as long as its holder lives: renewed in the background, and able to say at any moment whether it still stands. */
export interface LockLease {
  readonly lock: Lock;
  /** Whether the lock is still held — judged from the clock alone, without a store call; it never throws. False once it was released, lost, or could not be confirmed in time. */
  held(): boolean;
  /**
   * Asks the store whether this owner still holds the lock — for the moment right before a write. False when it does not, when
   * the lease is not held any more, or when the store throws (a lock that cannot be confirmed counts as lost, for good). Only the
   * window between this answer and the write itself stays open.
   */
  confirm(): Promise<boolean>;
  /**
   * Stops the renewals, waits for one under way (at most until the lease could have stood), and frees the lock. Idempotent: later
   * calls return the first answer. Throws when the store does. A renewal that is still out when this gives up waiting frees the
   * lock again once it lands, so it never leaves the lock taken for a request that is over.
   */
  release(): Promise<boolean>;
}

/** The longest delay `setTimeout` takes: a longer one fires after a millisecond. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Waits up to `wait` for `lock` and, when it got it, keeps it: a renewal every third of the lock's span. Gives `undefined` when
 * the lock stayed held by another owner. The holder has to `release()` the lease.
 *
 * A renewal first asks `owned()` and only then `get()`: `get()` takes a free lock too, so a lock that was force-released, evicted
 * or lost in a restart would be taken again silently after another owner had it. The two calls are not atomic: a lock lost between
 * them (force-released, evicted, dropped by a restart), taken by another owner and freed again before `get()` arrives, is taken
 * back without the lease noticing.
 *
 * Not covered, and the reason a write can still land after the lock ended: an event loop blocked for longer than the lease's span
 * (no timer fires, though `held()` still reads the clock); a write that takes longer than what is left of the lock (a slow session
 * store, or a lock store that is down while it runs); the window between `confirm()` and the write; a lock lost and freed again between a renewal's `owned()` and `get()`; and clocks that differ between
 * hosts for a store that counts expiry in the app's epoch time (file, database). The lock also lives as long as the request: a request
 * whose body arrives slowly keeps it, up to the server's request timeout, and the other blocked requests of that session wait.
 */
export async function holdLock(lock: Lock, wait: Duration): Promise<LockLease | undefined> {
  const since = await takeLock(lock, wait);

  return since === undefined ? undefined : new Keeper(lock, since);
}

// Mirrors the rules of the queue's claim heartbeat (packages/queue/src/heartbeat.ts): a third of the span apart, a deadline
// of span minus one interval from the last confirmed start, read from the clock and not only from a timer.
class Keeper implements LockLease {
  readonly lock: Lock;
  readonly #interval: number;
  /** How long after the last confirmed start (or the acquisition) the lock no longer counts as held. */
  readonly #span: number;
  #confirmed: number;
  #attemptStart: number;
  #timer: NodeJS.Timeout | undefined;
  #inflight: Promise<void> | undefined;
  #stopped = false;
  #lost = false;
  #released: Promise<boolean> | undefined;
  /** `release()` stopped waiting for a renewal that is still out. */
  #gaveUp = false;

  constructor(lock: Lock, since: number) {
    this.lock = lock;
    this.#interval = Math.min((lock.seconds * 1000) / 3, MAX_TIMER_MS);
    this.#span = lock.seconds * 1000 - (lock.seconds * 1000) / 3;
    this.#confirmed = since;
    this.#attemptStart = since;
    this.#schedule(this.#interval);
  }

  held(): boolean {
    if (!this.#lost && !this.#stopped && performance.now() >= this.#confirmed + this.#span) this.#lost = true;

    return !this.#lost && !this.#stopped;
  }

  async confirm(): Promise<boolean> {
    if (!this.held()) return false;

    try {
      if (await this.lock.owned()) return this.held();
    } catch {
      // A lock that cannot be confirmed is lost.
    }

    this.#lost = true;

    return false;
  }

  release(): Promise<boolean> {
    return (this.#released ??= this.#release());
  }

  async #release(): Promise<boolean> {
    this.#stopped = true;
    clearTimeout(this.#timer);

    const inflight = this.#inflight;

    if (inflight) {
      // A hanging store does not hold the caller longer than the lease could have stood.
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            this.#gaveUp = true;
            resolve();
          },
          Math.min(Math.max(0, this.#confirmed + this.#span - performance.now()), MAX_TIMER_MS),
        ).unref();
      });

      try {
        await Promise.race([inflight, limit]);
      } finally {
        clearTimeout(timer);
      }
    }

    return this.lock.release();
  }

  /** Arms the next beat `after` ms past the start of the attempt before. */
  #schedule(after: number): void {
    if (this.#stopped || this.#lost) return;
    const delay = Math.min(Math.max(0, this.#attemptStart + after - performance.now()), MAX_TIMER_MS);

    this.#timer = setTimeout(() => this.#beat(), delay).unref();
  }

  #beat(): void {
    if (this.#stopped || this.#lost) return;

    const start = performance.now();

    // Never re-take a lock whose end has passed: someone else may hold it.
    if (start >= this.#confirmed + this.#span) {
      this.#lost = true;

      return;
    }

    this.#attemptStart = start;
    this.#inflight = this.#renew(start).finally(() => {
      this.#inflight = undefined;
    });
  }

  async #renew(start: number): Promise<void> {
    try {
      if (!(await this.lock.owned())) {
        if (!this.#stopped) this.#lost = true;

        return;
      }

      // Released while this was asking: nothing is taken again.
      if (this.#stopped) return;

      if (!(await this.lock.get())) {
        if (!this.#stopped) this.#lost = true;

        return;
      }

      if (this.#stopped) {
        // `release()` did not wait for this renewal, so the lock it just took is not freed by anybody else.
        if (this.#gaveUp) await this.lock.release().catch(() => {});

        return;
      }

      if (this.#lost) return;
      // A confirmation that comes after the deadline is none.
      if (performance.now() >= this.#confirmed + this.#span) {
        this.#lost = true;

        return;
      }

      this.#confirmed = start;
      this.#schedule(this.#interval);
    } catch {
      // The store may have taken the lock before the answer was lost; when `release()` did not wait for this renewal, nobody else frees it.
      if (this.#stopped && this.#gaveUp) await this.lock.release().catch(() => {});
      // A store blip: state unchanged, the next try comes after half an interval.
      this.#schedule(this.#interval / 2);
    }
  }
}
