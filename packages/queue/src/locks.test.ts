import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { freeWithin } from './locks.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A promise settled by hand, so no spy decides when and how it ends. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('freeWithin', () => {
  it('resolves with the answer of a release that answers in time, and leaves no timer', async () => {
    const release = deferred<boolean>();
    const freed = freeWithin(() => release.promise);

    release.resolve(true);
    await expect(freed).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with the error of a release that fails in time', async () => {
    const release = deferred<boolean>();
    const freed = freeWithin(() => release.promise);

    release.reject(new Error('cache down'));
    await expect(freed).rejects.toThrow('cache down');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects after 2000 ms, not before, when the release does not answer', async () => {
    const release = deferred<boolean>();
    let outcome: unknown = 'open';
    const freed = freeWithin(() => release.promise).catch((error: unknown) => {
      outcome = error;
    });

    await vi.advanceTimersByTimeAsync(1999);
    expect(outcome).toBe('open');
    await vi.advanceTimersByTimeAsync(1);
    await freed;
    expect(outcome).toEqual(new Error('the cache did not answer within 2000 ms'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns a release that throws synchronously into a rejection', async () => {
    await expect(
      freeWithin(() => {
        throw new Error('threw at once');
      }),
    ).rejects.toThrow('threw at once');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no unhandled rejection when the release fails after the bound', async () => {
    const unhandled: unknown[] = [];
    const sink = (reason: unknown): void => {
      unhandled.push(reason);
    };

    process.on('unhandledRejection', sink);
    onTestFinished(() => void process.off('unhandledRejection', sink));
    const release = deferred<boolean>();
    const freed = freeWithin(() => release.promise).catch(() => 'expired');

    await vi.advanceTimersByTimeAsync(2000);
    await expect(freed).resolves.toBe('expired');
    release.reject(new Error('cache down, too late'));
    await settle();
    await settle();
    expect(unhandled).toEqual([]);
  });
});
