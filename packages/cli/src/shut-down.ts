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

/** The limit for one provider when the app cannot tell its own (`APP_SHUTDOWN_TIMEOUT_SECONDS` is invalid). */
const DEFAULT_LIMIT_MS = 10_000;

/** Added to the limit before a shutdown is judged: the error reporters may take 2 s before the first provider, plus slack. */
const HEAD_START_MS = 3_000;

/** Whether `work` settles within `ms`. The timer keeps the loop alive, so it cannot run empty meanwhile. */
async function settles(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The single errors of `error`: an `AggregateError` gives itself when it has a message of its own, then each of its errors. */
function singleErrors(error: unknown, depth = 0): unknown[] {
  try {
    if (depth < 5 && error instanceof AggregateError) {
      const errors: unknown = error.errors;

      if (Array.isArray(errors) && errors.length > 0)
        return [...(error.message ? [error] : []), ...errors.flatMap((one) => singleErrors(one, depth + 1))];
    }
  } catch {
    // An error that cannot be read is said as it is.
  }

  return [error];
}

/** Shuts the app down within a bound and returns what failed, each error on its own and raw: mask it before you print it. Never rejects. */
export async function shutdownFailures(app: Application): Promise<readonly unknown[]> {
  const thrown: unknown[] = [];
  // Through an async function, so a `shutdown` that throws synchronously rejects. Handled at once: it may fail after the bound.
  const work = (async () => app.shutdown())().catch((error: unknown) => void thrown.push(error));
  let limit = DEFAULT_LIMIT_MS;

  try {
    limit = app.shutdownTimeoutMs;
  } catch {
    // The default stands.
  }

  let waited = limit + HEAD_START_MS;
  let settled = await settles(work, waited);

  // The framework's own shutdown limits each provider and ends by itself: an app that is slow within its limits is no failure.
  if (!settled && app.shuttingDown) {
    const more = limit * app.providers.length;

    waited += more;
    settled = await settles(work, more);
  }

  return [
    ...thrown.flatMap((error) => singleErrors(error)),
    ...app.stuckProviders.map(
      (name) => new Error(`${name}.shutdown() did not finish within ${limit / 1000} s (APP_SHUTDOWN_TIMEOUT_SECONDS)`),
    ),
    ...(settled ? [] : [new Error(`app.shutdown() did not finish within ${waited / 1000} s`)]),
  ];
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
