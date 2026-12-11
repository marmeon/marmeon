import { onTestFinished } from 'vitest';
import type { Logger } from '../logger.ts';

/** How a log sink fails: its method throws, or returns a promise that rejects. */
export type SinkFailure = 'throws' | 'rejects';

export const SINK_FAILURES: readonly SinkFailure[] = ['throws', 'rejects'];

/** The messages each method of a failing logger was called with. */
export type FailingLogger = Logger & { readonly calls: { warn: string[]; error: string[] } };

/**
 * A logger whose `warn` and `error` fail the way `failure` says, as a sink that is down does. Plain functions, not `vi.fn`: a
 * spy handles the rejected promise it returns and hides the unhandled rejection a test looks for.
 */
export function failingLogger(failure: SinkFailure): FailingLogger {
  const calls: FailingLogger['calls'] = { warn: [], error: [] };
  const fail = (): never | Promise<never> => {
    if (failure === 'throws') throw new Error('log sink down');

    return Promise.reject(new Error('log sink down'));
  };
  const logger = {
    calls,
    debug() {},
    info() {},
    warn(message: string) {
      calls.warn.push(message);

      return fail();
    },
    error(message: string) {
      calls.error.push(message);

      return fail();
    },
    child: () => logger,
  } as unknown as FailingLogger;

  return logger;
}

/** Collects the rejections nobody handled until the test ends; read it after `await settle()`. */
export function collectUnhandledRejections(): unknown[] {
  const seen: unknown[] = [];
  const collect = (reason: unknown) => void seen.push(reason);

  process.on('unhandledRejection', collect);
  onTestFinished(() => void process.off('unhandledRejection', collect));

  return seen;
}

/** Lets the microtasks and one macrotask run, so a rejection nobody handled has been reported. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
