import type { Logger } from '@marmeon/core';
import { onTestFinished } from 'vitest';

/** How a log sink fails: its method throws, or returns a promise that rejects. */
export type SinkFailure = 'throws' | 'rejects';

export const SINK_FAILURES: readonly SinkFailure[] = ['throws', 'rejects'];

type Level = 'info' | 'warn' | 'error';

/** A failing logger and the lines each level was asked to write, in order. */
export type FailingLogger = Logger & { readonly calls: Record<Level, string[]> };

/**
 * A logger whose `levels` fail the way `failure` says, as a sink that is down does; the other levels write nothing.
 * `calls` holds what each level was asked to write, also by a level that failed.
 */
export function failingLogger(failure: SinkFailure, levels: readonly Level[] = ['warn', 'error']): FailingLogger {
  const calls: Record<Level, string[]> = { info: [], warn: [], error: [] };
  const method =
    (level: Level) =>
    (message: string): never | Promise<never> | void => {
      calls[level].push(message);
      if (!levels.includes(level)) return;
      if (failure === 'throws') throw new Error('log sink down');

      return Promise.reject(new Error('log sink down'));
    };
  const logger = { debug() {}, info: method('info'), warn: method('warn'), error: method('error'), child: () => logger, calls };

  return logger as unknown as FailingLogger;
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
