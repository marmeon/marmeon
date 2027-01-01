import type { Application } from '@marmeon/core';
import { safeRedactor } from '../load.ts';
import { shutdownFailures } from '../shut-down.ts';
import type { StrayHold } from './report.ts';

/** Shuts down an app a check command loaded, and leaves what failed in `hold` for the window of the command to say. */
export async function releaseApp(app: Application, hold: StrayHold): Promise<void> {
  // Taken first: app code in the shutdown can break the `Redactor` binding, and the definition's redactor lacks what `boot()` added.
  const mask = safeRedactor(app);
  const failures = await shutdownFailures(app);

  if (failures.length > 0) hold.shutdowns.push({ failures, mask });
}
