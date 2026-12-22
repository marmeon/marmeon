import type { Application } from '@marmeon/core';

/** How long after the shutdown a command is cut off when a provider timed out. */
export const FORCED_EXIT_DELAY_MS = 2000;

/**
 * Forces the exit shortly after, should an open handle keep the process alive: with the command's own code, or 1 when that is 0,
 * so cron, CI or a supervisor notices the work left behind.
 */
export function forceExit(exit: (code: number) => void = process.exit): void {
  setTimeout(() => exit(Number(process.exitCode) || 1), FORCED_EXIT_DELAY_MS).unref();
}

/**
 * Shuts the app down. A provider whose `shutdown()` outlasted its limit may still hold a handle (a socket, a timer) that
 * keeps the process from ending on its own, so the exit is forced ({@link forceExit}).
 */
export async function shutDown(app: Application | undefined, exit: (code: number) => void = process.exit): Promise<void> {
  try {
    await app?.shutdown();
  } finally {
    if (app && app.stuckProviders.length > 0) forceExit(exit);
  }
}
