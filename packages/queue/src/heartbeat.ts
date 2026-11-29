import type { QueueDriver, ReservedJob } from './driver.ts';

export interface ClaimKeeperOptions {
  /** Seconds a claim holds after a renewal — the connection's `retryAfterSeconds`. */
  readonly retryAfterSeconds: number;
  /** When the claim was asked for (`performance.now()` scale): its end is counted from there, never from the driver's later stamp. */
  readonly since: number;
  /** A renewal came back `true`: the claim now runs out at `end` (`performance.now()` scale, counted from before the call). */
  onRenewed(end: number): void;
  /** The claim is lost: the driver said `false`, or no `true` came in time. Called once. */
  onLost(): void;
  /**
   * Renews what lives and dies with the claim (the framework's locks), after each renewal of the claim the driver confirmed. `false`: not held any
   * more — the claim is lost; a throw counts like a failed renewal of the claim: the claim is not confirmed, so it is lost when the deadline comes.
   */
  renewLocks?(): Promise<boolean>;
  /** A renewal threw (or answered something that is not a boolean). The next one is tried after half an interval. */
  onError(error: unknown): void;
}

/** How often a claim is renewed: a third of its span, so two renewals can fail in a row before it runs out. */
export function heartbeatInterval(retryAfterSeconds: number): number {
  return (retryAfterSeconds * 1000) / 3;
}

/** The longest delay `setTimeout` takes: a longer one fires after a millisecond. */
const MAX_TIMEOUT = 2 ** 31 - 1;

/**
 * A timer for any span — armed again in pieces of at most {@link MAX_TIMEOUT} until `ms` have passed. It keeps the process alive, unless
 * `unref` is set: a renewal must not, a wait the worker's exit code depends on must.
 */
export function longTimeout(fn: () => void, ms: number, { unref = false }: { readonly unref?: boolean } = {}): { clear(): void } {
  const end = performance.now() + ms;
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    const left = end - performance.now();
    if (left <= 0) return fn();
    timer = setTimeout(arm, Math.min(left, MAX_TIMEOUT));
    if (unref) timer.unref();
  };
  // At least one tick: `fn` never runs inside the call that arms it.
  timer = setTimeout(arm, Math.max(0, Math.min(ms, MAX_TIMEOUT)));
  if (unref) timer.unref();
  return { clear: () => clearTimeout(timer) };
}

/** Resolves `true` after `ms` (any span), `false` when `cancel` aborts first — which also ends the timer. */
export function pause(ms: number, cancel: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (cancel.aborted) return resolve(false);
    const stop = (): void => {
      timer.clear();
      resolve(false);
    };
    const timer = longTimeout(() => {
      cancel.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    cancel.addEventListener('abort', stop, { once: true });
  });
}

/**
 * Renews the claim of one running job (`driver.extend`) until it is stopped — a `setTimeout` chain, so two renewals never overlap.
 * A claim for which no renewal confirmed within `retryAfterSeconds` minus one interval of the last confirmed one (or its start) is
 * counted as lost, even when a renewal is still in flight: a hanging driver must not keep a worker working on a job another worker may hold.
 * The deadline is also read from the clock, not only from a timer: a job that blocks the event loop past it never lets the timer fire.
 *
 * Safety invariant: whoever writes an outcome (`ack`, `release`, `fail`) awaits {@link stop} first. A renewal that landed after a
 * refunding release would renew the claim of the next worker, which carries the same token.
 */
export class ClaimKeeper {
  readonly #driver: QueueDriver;
  readonly #job: ReservedJob;
  readonly #options: ClaimKeeperOptions;
  readonly #interval: number;
  /** How long after the last confirmed renewal's start (or the claim's) no `true` has to be confirmed any more. */
  readonly #span: number;
  #attemptStart: number;
  #confirmed: number;
  #timer: { clear(): void } | undefined;
  #deadlineTimer: { clear(): void } | undefined;
  #inflight: Promise<void> | undefined;
  #stopped = false;
  #lost = false;
  #refused = false;
  #abandoned = false;
  readonly #deadline = Promise.withResolvers<void>();

  constructor(driver: QueueDriver, job: ReservedJob, options: ClaimKeeperOptions) {
    this.#driver = driver;
    this.#job = job;
    this.#options = options;
    this.#interval = heartbeatInterval(options.retryAfterSeconds);
    this.#span = options.retryAfterSeconds * 1000 - this.#interval;
    this.#attemptStart = options.since;
    this.#confirmed = options.since;
    this.#armDeadline();
    this.#schedule(this.#interval);
  }

  /** The claim is no longer held — or cannot be shown to be. Nothing may be written for the job then. */
  get lost(): boolean {
    if (!this.#lost && !this.#stopped) this.#checkClock();
    return this.#lost;
  }

  /** The driver answered `false` to a renewal: the claim is not this worker's (or expired). */
  get refused(): boolean {
    return this.#refused;
  }

  /** A renewal was still in flight when {@link stop} gave up on it: it may still land, so the claim must not be released. */
  get abandoned(): boolean {
    return this.#abandoned;
  }

  /** When the last confirmed claim runs out (`performance.now()` scale), counted from before the call that confirmed it. */
  get confirmedEnd(): number {
    return this.#confirmed + this.#options.retryAfterSeconds * 1000;
  }

  /** Gives the claim up without a driver answer: nothing is renewed any more, and {@link lost} is true. */
  expire(): void {
    this.#lose();
    this.halt();
  }

  /** No more renewals start; one in flight is not waited for. Idempotent. */
  halt(): void {
    this.#stopped = true;
    this.#timer?.clear();
    this.#deadlineTimer?.clear();
  }

  /**
   * Halts, and waits for a renewal in flight — at most until the claim would count as lost; if it has not come back by then the claim is
   * lost ({@link lost}) and {@link abandoned}. Afterwards no renewal is running, and the deadline was read from the clock (`checkClock: false`
   * leaves that out, for a caller that judges the claim's age itself).
   */
  async stop({ checkClock = true }: { readonly checkClock?: boolean } = {}): Promise<void> {
    this.#stopped = true;
    this.#timer?.clear();
    const inflight = this.#inflight;
    // The deadline timer stays armed for this wait only.
    if (inflight && !this.#lost) await Promise.race([inflight, this.#deadline.promise]);
    // Also when the claim was lost before: a call that is still out may land after whatever the caller writes next.
    if (this.#inflight !== undefined) {
      this.#abandoned = true;
      this.#lose();
    }
    if (checkClock && !this.#lost) this.#checkClock();
    this.halt();
  }

  #checkClock(): void {
    if (performance.now() >= this.#confirmed + this.#span) this.#lose();
  }

  #armDeadline(): void {
    this.#deadlineTimer?.clear();
    this.#deadlineTimer = longTimeout(() => this.#lose(), this.#confirmed + this.#span - performance.now(), { unref: true });
  }

  #lose(): void {
    this.#deadline.resolve();
    if (this.#lost) return;
    this.#lost = true;
    this.#timer?.clear();
    this.#deadlineTimer?.clear();
    // After a stop nobody is working on the job any more: there is nothing to tell.
    if (!this.#stopped) this.#tell(() => this.#options.onLost());
  }

  /** A callback of the owner that throws must not end the chain or reject the call in flight. */
  #tell(callback: () => void): void {
    try {
      callback();
    } catch {
      // Whoever passed it logs what it needs to.
    }
  }

  /** The next renewal, `after` ms from the start of the last one — so one that keeps failing is retried at a pace, not in a loop. */
  #schedule(after: number): void {
    if (this.#stopped || this.#lost) return;
    this.#timer = longTimeout(() => this.#beat(), this.#attemptStart + after - performance.now(), { unref: true });
  }

  #beat(): void {
    if (this.#stopped || this.#lost) return;
    const start = performance.now();
    this.#attemptStart = start;
    const inflight: Promise<void> = this.#renew(start)
      .catch(() => {})
      .finally(() => {
        if (this.#inflight === inflight) this.#inflight = undefined;
      });
    this.#inflight = inflight;
  }

  async #renew(start: number): Promise<void> {
    let answer: unknown;
    try {
      answer = await this.#driver.extend!(this.#job);
    } catch (error) {
      if (!this.#lost) this.#tell(() => this.#options.onError(error));
      // Half an interval: the retry of a renewal that failed once still lands before the claim counts as lost.
      this.#schedule(this.#interval / 2);
      return;
    }
    if (this.#lost) return;
    if (answer === false) {
      this.#refused = true;
      this.#lose();
      return;
    }
    if (answer !== true) {
      this.#tell(() => this.#options.onError(new Error(`The queue driver's extend() returned a value of type ${answer === null ? 'null' : typeof answer}, not a boolean.`)));
      this.#schedule(this.#interval / 2);
      return;
    }
    // After a stop the renewal still holds the claim a little longer, but nobody counts on it any more.
    if (this.#stopped) return;
    // A confirmation that comes after the deadline is no confirmation: the claim may have been taken in between.
    if (performance.now() >= this.#confirmed + this.#span) {
      this.#lose();
      return;
    }
    if (this.#options.renewLocks) {
      // After the renewal of the claim, so a lock never ends before the claim does. The claim is confirmed only when its locks are too:
      // with a cache that keeps failing the deadline passes and the claim is lost, before the locks can have run out (a span from the last pass).
      let held: boolean;
      try {
        held = await this.#options.renewLocks();
      } catch (error) {
        if (!this.#lost) this.#tell(() => this.#options.onError(error));
        this.#schedule(this.#interval / 2);
        return;
      }
      if (this.#lost || this.#stopped) return;
      if (!held) {
        this.#refused = true;
        this.#lose();
        return;
      }
      if (performance.now() >= this.#confirmed + this.#span) {
        this.#lose();
        return;
      }
    }
    this.#confirmed = start;
    this.#armDeadline();
    this.#tell(() => this.#options.onRenewed(start + this.#options.retryAfterSeconds * 1000));
    this.#schedule(this.#interval);
  }
}
