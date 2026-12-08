/** The optional peer the fakes and providers look for. */
export const QUEUE_PACKAGE = '@marmeon/queue';

/**
 * An optional peer — undefined only when the package `name` itself is not installed. A module missing *inside* an installed package
 * (a broken install of one of its own dependencies) is rethrown, so the message shows the real cause.
 */
export async function importOptional<T>(
  load: () => Promise<T>,
  name: string,
  resolve: (specifier: string) => unknown = (specifier) => import.meta.resolve(specifier),
): Promise<T | undefined> {
  try {
    return await load();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    try {
      resolve(name);
    } catch (resolveError) {
      if ((resolveError as { code?: unknown } | null)?.code === 'ERR_MODULE_NOT_FOUND') return undefined;
    }

    throw error;
  }
}

/** The queue's internal entry point, for the fake's delay check — undefined when @marmeon/queue is not installed. */
export function importQueueInternal(
  load: () => Promise<typeof import('@marmeon/queue/internal')> = () => import('@marmeon/queue/internal'),
  resolve?: (specifier: string) => unknown,
): Promise<typeof import('@marmeon/queue/internal') | undefined> {
  return importOptional(load, QUEUE_PACKAGE, resolve);
}

/** @marmeon/queue is an optional peer: only `mailer.queue()` needs it. */
export function importQueue(
  load: () => Promise<typeof import('@marmeon/queue')> = () => import('@marmeon/queue'),
  resolve?: (specifier: string) => unknown,
): Promise<typeof import('@marmeon/queue') | undefined> {
  return importOptional(load, QUEUE_PACKAGE, resolve);
}
