import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Application } from '@marmeon/core';
import { shutDown, shutdownFailures } from './shut-down.ts';

const app = (stuck: string[]) => ({ shutdown: async () => {}, stuckProviders: stuck }) as unknown as Application;

describe('shutDown', () => {
  afterEach(() => {
    vi.useRealTimers();
    process.exitCode = undefined;
  });

  it('forces the exit two seconds after a provider timed out, with 1 when the command ended with 0', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();

    await shutDown(app(['Stuck']), exit);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("keeps the command's own failure code", async () => {
    vi.useFakeTimers();
    process.exitCode = 2;
    const exit = vi.fn();

    await shutDown(app(['Stuck']), exit);
    await vi.advanceTimersByTimeAsync(2000);
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('forces nothing when every provider stopped in time', async () => {
    vi.useFakeTimers();
    await shutDown(app([]), () => {
      throw new Error('exited');
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('shutdownFailures', () => {
  afterEach(() => void vi.useRealTimers());

  const fake = (over: Partial<Application> & { shutdown?: () => unknown }) =>
    ({
      shutdown: async () => {},
      shutdownTimeoutMs: 10_000,
      shuttingDown: false,
      providers: [],
      stuckProviders: [],
      ...over,
    }) as unknown as Application;
  const rejecting = (error: unknown) => fake({ shutdown: () => Promise.reject(error) });
  // `setImmediate` stays real: Node reports an unhandled rejection between two turns of the loop.
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('returns nothing for a shutdown that succeeds, and leaves no timer', async () => {
    fakeTimers();

    expect(await shutdownFailures(fake({}))).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns what a shutdown throws synchronously', async () => {
    const error = new Error('sync');
    const app = fake({
      shutdown: () => {
        throw error;
      },
    });

    expect(await shutdownFailures(app)).toEqual([error]);
  });

  it.each([undefined, 'a string'])('returns a rejection with %s as it is', async (value) => {
    expect(await shutdownFailures(rejecting(value))).toStrictEqual([value]);
  });

  it('splits nested AggregateErrors, and keeps the ones with a message of their own', async () => {
    const [one, two, three] = [new Error('one'), new Error('two'), new Error('three')];
    const silent = new AggregateError([two, three]);
    const outer = new AggregateError([one, silent], '2 providers failed to shut down.');

    expect(await shutdownFailures(rejecting(outer))).toEqual([outer, one, two, three]);
    expect(await shutdownFailures(rejecting(silent))).toEqual([two, three]);
  });

  it('stops splitting an AggregateError that holds itself', async () => {
    const loop = new AggregateError([], 'loop');

    loop.errors.push(loop);

    expect(await shutdownFailures(rejecting(loop))).toHaveLength(6);
  });

  it('returns the error itself when its errors cannot be read', async () => {
    const error = new AggregateError([], 'broken');

    Object.defineProperty(error, 'errors', {
      get() {
        throw new Error('no');
      },
    });

    expect(await shutdownFailures(rejecting(error))).toEqual([error]);
  });

  it('names the providers that did not stop in time, after what was thrown', async () => {
    const error = new Error('thrown');
    const app = fake({ shutdown: () => Promise.reject(error), shutdownTimeoutMs: 500, stuckProviders: ['Stuck'] });

    expect(await shutdownFailures(app)).toEqual([
      error,
      new Error('Stuck.shutdown() did not finish within 0.5 s (APP_SHUTDOWN_TIMEOUT_SECONDS)'),
    ]);
  });

  it('gives up on a shutdown that never settles, three seconds after the limit', async () => {
    fakeTimers();
    let failures: readonly unknown[] | undefined;

    void shutdownFailures(fake({ shutdown: () => new Promise<void>(() => {}) })).then((found) => (failures = found));
    await vi.advanceTimersByTimeAsync(12_999);
    expect(failures).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failures).toEqual([new Error('app.shutdown() did not finish within 13 s')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes 10 seconds as the limit when reading it throws', async () => {
    fakeTimers();
    const app = fake({ shutdown: () => new Promise<void>(() => {}) });

    Object.defineProperty(app, 'shutdownTimeoutMs', {
      get() {
        throw new Error('invalid');
      },
    });
    const done = shutdownFailures(app);

    await vi.advanceTimersByTimeAsync(13_000);
    expect(await done).toEqual([new Error('app.shutdown() did not finish within 13 s')]);
  });

  it('waits one limit for each provider more while the shutdown of the app is at work', async () => {
    fakeTimers();
    const app = fake({
      shutdown: () => new Promise<void>((resolve) => setTimeout(resolve, 30_000)),
      shuttingDown: true,
      providers: [class {}, class {}],
    });
    const done = shutdownFailures(app);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(await done).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up after the longer wait too', async () => {
    fakeTimers();
    const app = fake({ shutdown: () => new Promise<void>(() => {}), shuttingDown: true, providers: [class {}] });
    const done = shutdownFailures(app);

    await vi.advanceTimersByTimeAsync(23_000);
    expect(await done).toEqual([new Error('app.shutdown() did not finish within 23 s')]);
  });

  it('handles a rejection that comes after it gave up, and does not change its result', async () => {
    fakeTimers();
    const unhandled: unknown[] = [];
    const listener = (error: unknown) => void unhandled.push(error);

    process.on('unhandledRejection', listener);
    onTestFinished(() => void process.off('unhandledRejection', listener));
    const done = shutdownFailures(
      fake({ shutdown: () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error('late')), 20_000)) }),
    );

    await vi.advanceTimersByTimeAsync(13_000);
    const failures = await done;

    await vi.advanceTimersByTimeAsync(7_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
    expect(failures).toEqual([new Error('app.shutdown() did not finish within 13 s')]);
  });
});
