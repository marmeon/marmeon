import { setTimeout as delay } from 'node:timers/promises';
import type { Clock, Logger, Redactor } from '@marmeon/core';
import { shownFor } from '@marmeon/core/internal';
import type { Scheduler, TaskRun } from './scheduler.ts';
import { MINUTE, minuteOf } from './time.ts';

/** Waits `ms` real milliseconds — or until `signal` aborts. */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

const realSleep: Sleep = (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined);

/**
 * The loop of `marmeon schedule:work`: a tick at the start of every minute, by the app's {@link Clock}. Runs started
 * by one tick do not hold up the next. A loop that wakes up late — the machine slept, the process was stopped — ticks
 * the minute it woke up in; what was missed meanwhile is caught up once by the tick (`catchUp('once')`). A tick that
 * outlasts a minute is followed at once by the tick of the minute it ended in; the minutes in between are left to that
 * catch-up.
 */
export class ScheduleWorker {
  readonly #scheduler: Scheduler;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #redactor: Redactor;
  readonly #running = new Set<Promise<unknown>>();

  /** `redactor` masks a failed tick's text in the log: the app's (`app.container.make(Redactor)`), so the names its packages add (the session cookie) count too. */
  constructor(scheduler: Scheduler, clock: Clock, logger: Logger, redactor: Redactor) {
    this.#scheduler = scheduler;
    this.#clock = clock;
    this.#logger = logger;
    this.#redactor = redactor;
  }

  /** Runs still going. */
  get running(): number {
    return this.#running.size;
  }

  /** Ticks until `signal` aborts; resolves then (without waiting for runs — see {@link drain}). */
  async run(options: { signal: AbortSignal; sleep?: Sleep; onTick?: (minute: number, runs: TaskRun[]) => void }): Promise<void> {
    const sleep = options.sleep ?? realSleep;
    // The minute of the start counts as ticked: a timer firing early must not tick it, or the next minute would be skipped.
    let last = minuteOf(this.#clock.now());

    while (!options.signal.aborted) {
      const now = this.#clock.now();

      // Wait only while no minute after `last` has begun. Otherwise (a tick that outlasted a minute, a start read just
      // before a boundary) that minute is ticked at once instead of lost. Written so that a reading that is no number
      // still waits. Without a wait the minute comes from this very read: a second read could fall back across the
      // boundary and send the loop round again without ever yielding.
      let minute = minuteOf(now);

      if (!(minute > last)) {
        await sleep(minute + MINUTE - now, options.signal);
        if (options.signal.aborted) break;
        minute = minuteOf(this.#clock.now());
      }

      // A timer that fired a little early: the same minute again — wait on.
      if (minute <= last) continue;
      last = minute;
      try {
        const { runs } = await this.#scheduler.tick(minute, { continuing: true });

        for (const run of runs) {
          const done = run.done.finally(() => this.#running.delete(done));

          this.#running.add(done);
        }

        options.onTick?.(minute, runs);
      } catch (caught) {
        // The tick could not read its last tick time (the cache is down, say), so nothing started; the next tick decides from what the cache
        // holds and the minutes this process ticked.
        const error = shownFor(caught) ?? caught;

        this.#logger.error('The scheduler could not tick', {
          exception: this.#redactor.text(error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
        });
      }
    }
  }

  /**
   * Waits up to `seconds` for the runs still going; whether they all ended. The wait holds the process open — a run
   * without a handle of its own would otherwise let it end early — and stops as soon as the runs end.
   */
  async drain(seconds: number): Promise<boolean> {
    if (this.#running.size === 0) return true;
    const ended = Promise.all(this.#running).then(() => true);
    const timer = new AbortController();

    try {
      return await Promise.race([ended, delay(seconds * 1000, false, { signal: timer.signal }).catch(() => false)]);
    } finally {
      timer.abort();
    }
  }
}
