import { afterEach, describe, expect, it, vi } from 'vitest';
import { guardedLog, guardedWarn } from './log-guard.ts';
import { collectUnhandledRejections, failingLogger, settle } from './test-helpers/failing-logger.ts';

describe('guardedLog', () => {
  it('says it took the call', () => {
    expect(guardedLog(() => undefined)).toBe(true);
  });

  it('says it did not when the call threw', () => {
    expect(
      guardedLog(() => {
        throw new Error('sink down');
      }),
    ).toBe(false);
  });

  it('counts a rejected promise as taken and handles the rejection', async () => {
    const unhandled = collectUnhandledRejections();

    expect(guardedLog(() => Promise.reject(new Error('sink down')))).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  });
});

describe('guardedWarn', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes nothing to the console when the sink takes the line', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls: unknown[][] = [];

    guardedWarn({ warn: (...args) => void calls.push(args) }, 'careful', { driver: 'log' });
    expect(calls).toEqual([['careful', { driver: 'log' }]]);
    expect(error).not.toHaveBeenCalled();
  });

  it('writes the line once to stderr when the sink throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = failingLogger('throws');

    guardedWarn(logger, 'careful', { driver: 'log' });
    expect(logger.calls.warn).toEqual(['careful']);
    expect(error.mock.calls).toEqual([['[warn] careful {"driver":"log"}']]);
  });

  it('writes the line once to stderr when the sink rejects, and leaves no unhandled rejection', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = collectUnhandledRejections();
    const logger = failingLogger('rejects');

    guardedWarn(logger, 'careful');
    await settle();
    expect(logger.calls.warn).toEqual(['careful']);
    expect(error.mock.calls).toEqual([['[warn] careful']]);
    expect(unhandled).toEqual([]);
  });

  it('does not throw or leave a rejection when the sink rejects and the console throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('stderr closed');
    });
    const unhandled = collectUnhandledRejections();

    expect(() => guardedWarn(failingLogger('rejects'), 'careful')).not.toThrow();
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('does not throw when the sink and the console both throw', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('stderr closed');
    });

    expect(() => guardedWarn(failingLogger('throws'), 'careful')).not.toThrow();
  });
});
