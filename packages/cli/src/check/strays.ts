import { Redactor } from '@marmeon/core';
import { setImmediate } from 'node:timers/promises';
import { describeFailure } from './app.ts';
import { heldFailure, SHUTDOWN_FAILURE, UNOWNED_FAILURE, type StrayHold, type TextMask } from './report.ts';

/**
 * The window of a command that runs checks against app code: from before the app loads until its checks end, a
 * rejection or an exception that nobody handles is kept, masked, and not left to Node, which would print its message (it may hold
 * a secret), its source line and its stack, and end the process with no report. `runAppChecks` keeps its own listeners while its
 * checks run (`aside`), because it can say which check a failure belongs to. See docs/check.md#the-app-checks.
 *
 * The caller writes its report with no `await` after `watch`: the launcher's `holdReport()` takes over in the same turn of the
 * event loop, so no timer callback and no rejection of app code can run between the two windows.
 */
export interface StrayWindow {
  /**
   * Runs `work` with listeners for `unhandledRejection` and `uncaughtException` on. Returns its result and the failures that came
   * meanwhile while no `aside` ran, as warnings masked with the redactor `redactor` gives (asked after `work` ended, with the
   * listeners still on). The listeners go one turn of the loop later, whatever `work` did. When the loop runs empty while `work`
   * is pending, it ends `unsettled`: `work` can never finish, and the warnings end with {@link UNSETTLED_WARNING}. When `work`
   * throws (or throws synchronously), the error is described right after the window ended, with no `await` in between, with
   * `hold.mask` or else `redactor`, and returned as `threw`; the failures caught are kept. On every outcome the warnings also
   * hold what `hold.shutdowns` has by then, each text once.
   */
  watch<T>(work: () => Promise<T>, redactor: () => Promise<TextMask>): Promise<Watched<T>>;
  /**
   * Runs `work` (`runAppChecks`) with the window leaving every failure to the listeners of `work`, which record it on the running
   * check; without a running check it becomes a warning that has no owner.
   */
  aside<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Pass it to `runAppChecks`: the failures that function holds for its closing loop. When that loop is never reached (`watch` ends
   * unsettled, or `runAppChecks` threw first) `runAppChecks` leaves them in the hold, so `watch` describes whatever it holds and did not
   * describe, on every outcome (with `hold.mask`), after the ones it caught. The failed shutdowns come last, masked with the
   * mask of their app and with `hold.mask`.
   */
  readonly hold: StrayHold;
}

/** What `watch` returns: `work` finished (`done`), threw (`threw`, `failure` is the error described and masked), or the loop ran empty before it could (`unsettled`). */
export type Watched<T> =
  | { readonly ended: 'done'; readonly result: T; readonly warnings: readonly string[] }
  | { readonly ended: 'threw'; readonly failure: string; readonly warnings: readonly string[] }
  | { readonly ended: 'unsettled'; readonly warnings: readonly string[] };

/** The warning for a `work` that never finished: it names no cause, because none is known. */
export const UNSETTLED_WARNING = 'The event loop ran empty while app code still waited, so the run ended there.';

export function strayWindow(root: string): StrayWindow {
  let asideDepth = 0;
  const hold: StrayHold = { strays: [], shutdowns: [] };

  return {
    hold,
    async aside(work) {
      asideDepth++;
      try {
        return await work();
      } finally {
        asideDepth--;
      }
    },
    async watch<T>(work: () => Promise<T>, redactor: () => Promise<TextMask>): Promise<Watched<T>> {
      const caught: unknown[] = [];
      const onStray = (error: unknown) => {
        if (asideDepth === 0) caught.push(error);
      };
      let emptied!: () => void;
      const loopEmpty = new Promise<void>((resolve) => (emptied = resolve));
      let outcome: { readonly result: T } | { readonly error: unknown } | undefined;
      let mask: TextMask;

      process.on('unhandledRejection', onStray);
      process.on('uncaughtException', onStray);
      // The loop runs empty while `work` is pending only when what it waits on can never come.
      process.once('beforeExit', emptied);
      try {
        const run = (async () => work())().then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );

        outcome = await Promise.race([run, loopEmpty.then(() => undefined)]);
        mask = await redactor().catch(() => new Redactor());
      } finally {
        process.off('beforeExit', emptied);
        // A rejection that is still on its way arrives in the next turn of the loop.
        await setImmediate();
        process.off('unhandledRejection', onStray);
        process.off('uncaughtException', onStray);
      }

      const warnings = caught.map((error) => UNOWNED_FAILURE + describeFailure(error, mask, root));
      const held = hold.mask?.() ?? mask;

      // `runAppChecks` empties the hold at its closing loop; what is left comes from a run that threw before it
      // (thrown here, or caught by the caller).
      for (const { name, error } of hold.strays) warnings.push(heldFailure(name, describeFailure(error, held, root)));
      hold.strays.length = 0;

      const shutdowns = new Set<string>();

      for (const { failures, mask: own } of hold.shutdowns)
        for (const failure of failures)
          shutdowns.add(SHUTDOWN_FAILURE + describeFailure(failure, { text: (text) => held.text(own.text(text)) }, root));
      warnings.push(...shutdowns);
      hold.shutdowns.length = 0;

      if (!outcome) return { ended: 'unsettled', warnings: [...warnings, UNSETTLED_WARNING] };
      if ('error' in outcome) return { ended: 'threw', failure: describeFailure(outcome.error, held, root), warnings };

      return { ended: 'done', result: outcome.result, warnings };
    },
  };
}
