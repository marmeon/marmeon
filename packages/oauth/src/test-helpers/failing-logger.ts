import type { Logger } from '@marmeon/core';
import { onTestFinished } from 'vitest';

/** How a log sink fails: its method throws, or returns a promise that rejects. */
export type SinkFailure = 'throws' | 'rejects';

export const SINK_FAILURES: readonly SinkFailure[] = ['throws', 'rejects'];

/**
 * A logger whose every level fails the way `failure` says and keeps `"<level> <message>"` of what it was told. Plain
 * functions, not `vi.fn`: a spy handles the rejected promise it returns and hides the unhandled rejection a test looks for.
 */
export function failingLogger(failure: SinkFailure): Logger & { readonly lines: string[] } {
  const lines: string[] = [];
  const fail =
    (level: string) =>
    (message: string): never => {
      lines.push(`${level} ${message}`);
      if (failure === 'throws') throw new Error('log sink down');

      return Promise.reject(new Error('log sink down')) as never;
    };
  const logger = {
    lines,
    debug: fail('debug'),
    info: fail('info'),
    warn: fail('warn'),
    error: fail('error'),
    child: () => logger,
  } as Logger & { readonly lines: string[] };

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
