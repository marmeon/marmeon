import { Redactor } from '@marmeon/core';
import { setImmediate } from 'node:timers/promises';
import { describeFailure } from './app.ts';
import { heldFailure, UNOWNED_FAILURE, type StrayHold } from './report.ts';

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
   * is pending, `settled` is false: `work` can never finish, and the warnings end
   * with {@link UNSETTLED_WARNING}. When `work` throws, that error propagates and the failures are dropped; what masks it is
   * the command's error report, which knows the core's lists only.
   */
  watch<T>(work: () => Promise<T>, redactor: () => Promise<Redactor>): Promise<Watched<T>>;
  /**
   * Runs `work` (`runAppChecks`) with the window leaving every failure to the listeners of `work`, which record it on the running
   * check; without a running check it becomes a warning that has no owner.
   */
  aside<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Pass it to `runAppChecks`: the failures that function holds for its closing loop. When `watch` ends unsettled that loop is
   * never reached, so `watch` describes them itself (with the masking `runAppChecks` last knew), after the ones it caught.
   */
  readonly hold: StrayHold;
}

/** What `watch` returns: `work` finished, or the loop ran empty before it could. */
export type Watched<T> =
  | { readonly settled: true; readonly result: T; readonly warnings: readonly string[] }
  | { readonly settled: false; readonly warnings: readonly string[] };

/** The warning for a `work` that never finished: it names no cause, because none is known. */
export const UNSETTLED_WARNING = 'The event loop ran empty while app code still waited, so the run ended there.';

export function strayWindow(root: string): StrayWindow {
  let asideDepth = 0;
  const hold: StrayHold = { strays: [] };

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
    async watch<T>(work: () => Promise<T>, redactor: () => Promise<Redactor>): Promise<Watched<T>> {
      const caught: unknown[] = [];
      const onStray = (error: unknown) => {
        if (asideDepth === 0) caught.push(error);
      };
      let emptied!: () => void;
      const loopEmpty = new Promise<void>((resolve) => (emptied = resolve));
      let outcome: { readonly result: T } | undefined;
      let mask: Redactor;

      process.on('unhandledRejection', onStray);
      process.on('uncaughtException', onStray);
      // The loop runs empty while `work` is pending only when what it waits on can never come.
      process.once('beforeExit', emptied);
      try {
        outcome = await Promise.race([work().then((result) => ({ result })), loopEmpty.then(() => undefined)]);
        mask = await redactor().catch(() => new Redactor());
      } finally {
        process.off('beforeExit', emptied);
        // A rejection that is still on its way arrives in the next turn of the loop.
        await setImmediate();
        process.off('unhandledRejection', onStray);
        process.off('uncaughtException', onStray);
      }

      const warnings = caught.map((error) => UNOWNED_FAILURE + describeFailure(error, mask, root));

      if (!outcome) {
        const held = hold.mask?.() ?? mask;

        for (const { name, error } of hold.strays) warnings.push(heldFailure(name, describeFailure(error, held, root)));
      }

      return outcome
        ? { settled: true, result: outcome.result, warnings }
        : { settled: false, warnings: [...warnings, UNSETTLED_WARNING] };
    },
  };
}
