import { Redactor } from '@marmeon/core';
import { setImmediate } from 'node:timers/promises';
import { describeFailure } from './app.ts';
import { UNOWNED_FAILURE } from './report.ts';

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
   * meanwhile while no `aside` ran, as warnings masked with the redactor `redactor` gives (asked after `work` resolved, with the
   * listeners still on). The listeners go one turn of the loop later, whatever `work` did; when `work` throws, that error
   * propagates and the failures are dropped (the command's error report masks it).
   */
  watch<T>(
    work: () => Promise<T>,
    redactor: () => Promise<Redactor>,
  ): Promise<{ readonly result: T; readonly warnings: readonly string[] }>;
  /**
   * Runs `work` (`runAppChecks`) with the window leaving every failure to the listeners of `work`, which record it on the running
   * check; without a running check it becomes a warning that has no owner.
   */
  aside<T>(work: () => Promise<T>): Promise<T>;
}

export function strayWindow(root: string): StrayWindow {
  let asideDepth = 0;

  return {
    async aside(work) {
      asideDepth++;
      try {
        return await work();
      } finally {
        asideDepth--;
      }
    },
    async watch(work, redactor) {
      const caught: unknown[] = [];
      const onStray = (error: unknown) => {
        if (asideDepth === 0) caught.push(error);
      };
      let result: Awaited<ReturnType<typeof work>>;
      let mask: Redactor;

      process.on('unhandledRejection', onStray);
      process.on('uncaughtException', onStray);
      try {
        result = await work();
        mask = await redactor().catch(() => new Redactor());
      } finally {
        // A rejection that is still on its way arrives in the next turn of the loop.
        await setImmediate();
        process.off('unhandledRejection', onStray);
        process.off('uncaughtException', onStray);
      }

      return {
        result,
        warnings: caught.map((error) => UNOWNED_FAILURE + describeFailure(error, mask, root)),
      };
    },
  };
}
