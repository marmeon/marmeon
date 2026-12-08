import type { Cache } from '@marmeon/cache';
import type { Logger } from '@marmeon/core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { app, gate, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import type { QueueWaitOptions } from './driver.ts';
import { QueueError } from './registry.ts';

afterEach(() => gate.reset());

/** A driver that can wait: a call lasts until the test wakes it, its signal aborts or its seconds are over. */
class WaitingDriver extends ProbeDriver {
  /** How often `queues()` was asked. */
  queuesCalls = 0;
  override async queues(): Promise<string[]> {
    this.queuesCalls++;

    return super.queues();
  }

  readonly waits: { queues: readonly string[] | undefined; seconds: number; signal: AbortSignal | undefined }[] = [];
  /** When set, the next waits reject with it. */
  failWith: Error | undefined;
  /** A driver that rejects, instead of resolving, when its signal aborts. */
  rejectOnAbort = false;
  /** A driver that ignores its signal and its seconds: the wait never settles. */
  deaf = false;
  /** A driver that, once its time is over, still listens to the signal (as a blocked pop does until its reply arrives). */
  lingering = false;
  /** Milliseconds past `seconds` at which the wait resolves. */
  lateByMs = 0;
  readonly #wakers = new Set<() => void>();

  async wait(queues: readonly string[] | undefined, { seconds, signal }: QueueWaitOptions): Promise<void> {
    this.waits.push({ queues, seconds, signal });
    if (this.failWith) throw this.failWith;
    if (this.deaf) return new Promise(() => {});
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          clearTimeout(timer);
          if (!this.lingering) signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        seconds * 1000 + this.lateByMs,
      );

      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }

      const onAbort = () => {
        if (!rejects) return done();
        clearTimeout(timer);
        reject(new Error('aborted'));
      };
      const rejects = this.rejectOnAbort;

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      this.#wakers.add(done);
    });
  }

  /** Ends every wait in progress, as a push does. */
  wake(): void {
    for (const done of this.#wakers) done();
    this.#wakers.clear();
  }

  /** Resolves once `count` waits were asked for. */
  waited(count: number): Promise<void> {
    return vi.waitFor(() => expect(this.waits.length).toBeGreaterThanOrEqual(count));
  }
}

function spyLogger() {
  const warn = vi.fn();
  const logger: Logger = { debug() {}, info() {}, warn, error() {}, child: () => logger };

  return { logger, warn };
}

describe('a worker with block', () => {
  it('waits in the driver when idle and never sleeps: a wake claims the next job at once, whatever --sleep says', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker, push } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 30, sleep: 3600, signal: stop.signal });

    await driver.waited(1);
    expect(driver.waits[0]).toMatchObject({ queues: ['default'], seconds: 30 });
    await push('cc.hold', { label: 'a', free: true });
    driver.wake();
    await gate.reached(1);
    // The claim found nothing the second time: it waits again, it does not sleep an hour.
    await driver.waited(2);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
  });

  it('asks for every queue (undefined) without a list and with a * in it', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const first = worker.run({ block: 30, signal: stop.signal });

    await driver.waited(1);
    stop.abort();
    await first;
    const again = new AbortController();
    const second = setup(application, driver).worker.run({ queues: ['mail', '*'], block: 30, signal: again.signal });

    await driver.waited(2);
    again.abort();
    await second;
    expect(driver.waits.map((one) => one.queues)).toEqual([undefined, undefined]);
  });

  it('ends a wait at once on a stop request, and the run with "stopped"', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 3600, signal: stop.signal });

    await driver.waited(1);
    stop.abort();
    expect(await run).toMatchObject({ processed: 0, reason: 'stopped' });
    expect(driver.waits[0]!.signal!.aborted, 'the driver was told to end the wait').toBe(true);
  });

  it('ends a wait at once when a running job ends (a successor may be due)', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'a' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 3600, concurrency: 2, signal: stop.signal });

    await gate.reached(1);
    await driver.waited(1);
    gate.release('a');
    await driver.waited(2);
    expect(driver.waits[0]!.signal!.aborted, 'the first wait ended with the job').toBe(true);
    stop.abort();
    await run;
  });

  it('ends a wait when the restart signal is found, and the run with "restart"', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const values = new Map<string, unknown>();
    const cache = { get: async (key: string) => values.get(key) } as unknown as Cache;
    const { worker } = setup(application, driver, { cache: async () => cache });
    const run = worker.run({ queues: ['default'], block: 3600, stopOnRestart: true });

    await driver.waited(1);
    values.set('queue:restart', Date.now());
    expect(await run).toMatchObject({ processed: 0, reason: 'restart' });
    expect(driver.waits[0]!.signal!.aborted).toBe(true);
  });

  it('warns once when wait throws and sleeps instead; the worker goes on and takes a job pushed later', async () => {
    await using application = await app();
    const driver = new WaitingDriver();

    driver.failWith = new Error('wait down');
    const logs = spyLogger();
    const { worker, push } = setup(application, driver, { logger: logs.logger });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 30, sleep: 0.01, signal: stop.signal });

    await driver.waited(4);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('wait down'));
    await push('cc.hold', { label: 'late', free: true });
    await gate.reached(1);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
    expect(logs.warn).toHaveBeenCalledTimes(1);
  });

  it('refuses a driver without wait with a QueueError, before it claims anything', async () => {
    await using application = await app();
    const driver = new ProbeDriver();
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'a', free: true });
    await expect(worker.run({ queues: ['default'], block: 5, stopWhenEmpty: true })).rejects.toThrow(QueueError);
    await expect(worker.run({ queues: ['default'], block: 5, stopWhenEmpty: true })).rejects.toThrow(
      'block needs a queue driver that can wait for a push, such as redis',
    );
    expect(driver.calls, 'no claim was made').toBe(0);
  });

  it.each([0, -1, Number.NaN, 'soon'])('refuses block %j', async (block) => {
    await using application = await app();
    const { worker } = setup(application, new WaitingDriver());

    await expect(worker.run({ block: block as never, stopWhenEmpty: true })).rejects.toThrow(QueueError);
  });

  it('limits the seconds of a wait to what is left of maxTime, and ends with "max-time"', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker } = setup(application, driver);
    const run = worker.run({ queues: ['default'], block: 30, maxTime: 0.3 });

    expect(await run).toMatchObject({ processed: 0, reason: 'max-time' });
    expect(driver.waits[0]!.seconds).toBeLessThanOrEqual(0.3);
    expect(driver.waits[0]!.seconds).toBeGreaterThan(0);
  });

  it('does not wait with stopWhenEmpty: the empty queue ends the run', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker } = setup(application, driver);

    expect(await worker.run({ queues: ['default'], block: 30, stopWhenEmpty: true })).toMatchObject({ reason: 'empty' });
    expect(driver.waits).toEqual([]);
  });
});

describe('a worker with block, the loop around the wait', () => {
  it('does not abort the signal of a wait that ran out its time (a blocked pop would be unblocked for nothing)', async () => {
    await using application = await app();
    const driver = new WaitingDriver();

    driver.lingering = true;
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 0.05, signal: stop.signal });

    await driver.waited(3);
    expect(driver.waits[0]!.signal!.aborted, 'the first round ended by its time').toBe(false);
    expect(driver.waits[1]!.signal!.aborted).toBe(false);
    stop.abort();
    await run;
  });

  it('lets timers and a stop request run when wait resolves at once', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    let turned = false;

    setImmediate(() => (turned = true));
    let turnedAtLimit: boolean | undefined;

    driver.wait = async (queues, options) => {
      driver.waits.push({ queues, seconds: options.seconds, signal: options.signal });
      // A worker that spins on microtasks never lets the timer phase run: `turned` is still false when the limit is reached.
      if (driver.waits.length === 200) {
        turnedAtLimit = turned;
        stop.abort();
      }
    };

    expect(await worker.run({ queues: ['default'], block: 30, signal: stop.signal })).toMatchObject({ reason: 'stopped' });
    expect(turnedAtLimit).toBe(true);
  });

  it('takes a driver that rejects because its signal aborted as no failure: no warning, "stopped"', async () => {
    await using application = await app();
    const driver = new WaitingDriver();

    driver.rejectOnAbort = true;
    const logs = spyLogger();
    const { worker } = setup(application, driver, { logger: logs.logger });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 3600, signal: stop.signal });

    await driver.waited(1);
    stop.abort();
    expect(await run).toMatchObject({ reason: 'stopped' });
    expect(logs.warn).not.toHaveBeenCalled();
    expect(driver.waits).toHaveLength(1);
  });

  it('ends on a stop request although the driver ignores its signal and never settles', async () => {
    await using application = await app();
    const driver = new WaitingDriver();

    driver.deaf = true;
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 3600, signal: stop.signal });

    await driver.waited(1);
    stop.abort();
    expect(await run).toMatchObject({ processed: 0, reason: 'stopped' });
  });

  it('ends on --memory while it waits', async () => {
    await using application = await app();
    const driver = new WaitingDriver();
    const rss = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(10 * 1024 * 1024);

    try {
      const { worker } = setup(application, driver);
      const run = worker.run({ queues: ['default'], block: 3600, memory: 100 });

      await driver.waited(1);
      rss.mockReturnValue(10 * 1024 * 1024 * 1024);
      expect(await run).toMatchObject({ processed: 0, reason: 'memory' });
      expect(driver.waits[0]!.signal!.aborted).toBe(true);
    } finally {
      rss.mockRestore();
    }
  });

  it('sleeps --sleep for the round after a failing wait: no second wait before it is over', async () => {
    await using application = await app();
    const driver = new WaitingDriver();

    driver.failWith = new Error('wait down');
    const { worker } = setup(application, driver);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], block: 30, sleep: 3600, signal: stop.signal });

    await driver.waited(1);
    for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setImmediate(resolve));
    expect(driver.waits).toHaveLength(1);
    stop.abort();
    expect(await run).toMatchObject({ reason: 'stopped' });
  });

  it('does not wait when maxTime ran out while the queues the worker does not take were looked at', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => void vi.useRealTimers());
    await using application = await app();
    const driver = new WaitingDriver();

    driver.queuesGate = Promise.withResolvers<void>();
    const { worker } = setup(application, driver);
    const run = worker.run({ queues: ['default'], block: 30, maxTime: 0.2, watchOtherQueues: 1 });

    // The look at the other queues hangs on the gate while the clock passes `maxTime`.
    await vi.waitFor(() => expect(driver.queuesCalls).toBe(1));
    vi.advanceTimersByTime(350);
    driver.queuesGate.resolve();
    expect(await run).toMatchObject({ processed: 0, reason: 'max-time' });
    expect(driver.waits, 'no wait with nothing left of maxTime').toEqual([]);
  });

  describe('with a driver whose wait hangs past its time', () => {
    it('gives up on it after a second more, aborts it once, warns once, sleeps, and takes a job pushed meanwhile', async () => {
      await using application = await app();
      const driver = new WaitingDriver();

      driver.deaf = true;
      const logs = spyLogger();
      const { worker, push } = setup(application, driver, { logger: logs.logger });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], block: 0.05, sleep: 0.01, signal: stop.signal });

      await driver.waited(1);
      await push('cc.hold', { label: 'late', free: true });
      await gate.reached(1);
      // A second round hangs too: the warning stays one.
      await driver.waited(2);
      await vi.waitFor(() => expect(driver.waits[1]!.signal!.aborted).toBe(true), { timeout: 5000 });
      expect(driver.waits[0]!.signal!.aborted, 'told to let go').toBe(true);
      expect(logs.warn).toHaveBeenCalledTimes(1);
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('did not end its wait within its time'));
      stop.abort();
      expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
    });

    it('sleeps --sleep for the round it gave up on: no second wait meanwhile', async () => {
      await using application = await app();
      const driver = new WaitingDriver();

      driver.deaf = true;
      const logs = spyLogger();
      const { worker } = setup(application, driver, { logger: logs.logger });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], block: 0.05, sleep: 3600, signal: stop.signal });

      await vi.waitFor(() => expect(logs.warn).toHaveBeenCalledTimes(1), { timeout: 5000 });
      for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setImmediate(resolve));
      expect(driver.waits).toHaveLength(1);
      stop.abort();
      expect(await run).toMatchObject({ reason: 'stopped' });
    });

    it('allows a second past its time: a wait that is 200 ms late is no failure and is not aborted', async () => {
      await using application = await app();
      const driver = new WaitingDriver();

      driver.lateByMs = 200;
      driver.lingering = true;
      const logs = spyLogger();
      const { worker } = setup(application, driver, { logger: logs.logger });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], block: 0.05, signal: stop.signal });

      await driver.waited(2);
      expect(logs.warn).not.toHaveBeenCalled();
      expect(driver.waits[0]!.signal!.aborted).toBe(false);
      stop.abort();
      await run;
    });

    it('counts the seconds of the wait into its limit: a wait that ends at its time is not given up on', async () => {
      await using application = await app();
      const driver = new WaitingDriver();

      driver.lingering = true;
      const logs = spyLogger();
      const { worker } = setup(application, driver, { logger: logs.logger });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], block: 1.5, signal: stop.signal });

      await vi.waitFor(() => expect(driver.waits.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
      expect(logs.warn).not.toHaveBeenCalled();
      expect(driver.waits[0]!.signal!.aborted).toBe(false);
      stop.abort();
      await run;
    });

    it('still ends with "max-time"', async () => {
      await using application = await app();
      const driver = new WaitingDriver();

      driver.deaf = true;
      const logs = spyLogger();
      const { worker } = setup(application, driver, { logger: logs.logger });

      expect(await worker.run({ queues: ['default'], block: 30, maxTime: 0.2, sleep: 0.01 })).toMatchObject({
        processed: 0,
        reason: 'max-time',
      });
      expect(logs.warn).toHaveBeenCalledTimes(1);
    });
  });
});
