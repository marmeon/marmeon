/**
 * Every timer of the queue goes through this file. A Node timer longer than 2^31−1 ms (about 24.8 days) fires after one millisecond,
 * so a long `--sleep`, a long timeout or an app's own span must never reach `setTimeout` as it is: it would poll at full speed, exit a
 * worker at once or never abort a job. `timers.test.ts` fails on a raw timer anywhere else in the package.
 */

/** The longest delay `setTimeout` takes: a longer one fires after a millisecond. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A span that has to stay within one timer piece: the sum of `partsMs`, then held to `0…MAX_TIMER_MS` (each part may be below the limit
 * while the sum is not). A part that is not finite is a programming error and throws. What may wait longer than the limit takes
 * {@link longTimeout} or {@link sleep}, which arm it in pieces.
 */
export function timerSpan(...partsMs: number[]): number {
  let sum = 0;

  for (const part of partsMs) {
    if (!Number.isFinite(part)) throw new TypeError(`A timer span must be a finite number of milliseconds, not ${String(part)}.`);
    sum += part;
  }

  return Math.min(MAX_TIMER_MS, Math.max(0, sum));
}

function assertSpan(ms: number): void {
  if (Number.isNaN(ms)) throw new TypeError('A timer span must be a number of milliseconds, not NaN.');
}

/**
 * A timer for any span — armed again in pieces of at most {@link MAX_TIMER_MS} until `ms` have passed; `Infinity` never fires. It keeps the
 * process alive, unless `unref` is set: a renewal must not, a wait the worker's exit code depends on must. A `NaN` span throws before any
 * timer is armed: it would fire at once, which for an exit timer fails open.
 */
export function longTimeout(fn: () => void, ms: number, { unref = false }: { readonly unref?: boolean } = {}): { clear(): void } {
  assertSpan(ms);
  const end = performance.now() + ms;
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    const left = end - performance.now();

    if (left <= 0) return fn();
    timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
    if (unref) timer.unref();
  };

  // At least one tick: `fn` never runs inside the call that arms it.
  timer = setTimeout(arm, Math.max(0, Math.min(ms, MAX_TIMER_MS)));
  if (unref) timer.unref();

  return { clear: () => clearTimeout(timer) };
}

/** Resolves `true` after `ms` (any span), `false` when `cancel` aborts first — which also ends the timer. */
export function pause(ms: number, cancel: AbortSignal): Promise<boolean> {
  assertSpan(ms);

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

/** Resolves after `ms` (any span), or at once when `signal` aborts; never rejects (a `NaN` span throws on the call instead). With `unref` the timer does not keep the process alive. */
export function sleep(ms: number, signal?: AbortSignal, { unref = false }: { readonly unref?: boolean } = {}): Promise<void> {
  assertSpan(ms);

  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      timer.clear();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = longTimeout(done, ms, { unref });

    signal?.addEventListener('abort', done, { once: true });
  });
}

/** `promise`, or the end of `ms` (any span), whichever comes first (a promise that never rejects; a `NaN` span throws on the call). */
export function bounded(promise: Promise<void>, ms: number, unref = false): Promise<void> {
  assertSpan(ms);

  return new Promise((resolve) => {
    const timer = longTimeout(resolve, ms, { unref });

    void promise.then(() => {
      timer.clear();
      resolve();
    });
  });
}
