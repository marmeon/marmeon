import type { Cache } from '@marmeon/cache';
import type { Logger } from '@marmeon/core';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, gate, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import { QueueConnections } from './connections.ts';
import type { JobContext, JobPayload } from './index.ts';
import { QueueError } from './registry.ts';

// The worker looks at the cache about once a second of `performance.now()`: the tests move that clock instead of waiting for it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  gate.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Waits for `check` while moving the clock a second at a time, so every look at the cache comes due. */
const until = (check: () => unknown) =>
  vi.waitFor(
    () => {
      vi.advanceTimersByTime(1000);
      expect(check()).toBeTruthy();
    },
    { timeout: 10_000 },
  );

/** Lets everything that can run without a timer run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** What the signal job saw when it ended. */
const outcomes: { label: string; how: 'done' | 'aborted'; aborted: boolean }[] = [];

/** Waits for its latch or for `job.signal` to abort, and says which came first. */
class SignalJob {
  static readonly job = 'rs.signal';
  static readonly schema = v.object({ label: v.string() });

  async handle({ label }: JobPayload<typeof SignalJob>, job: JobContext): Promise<void> {
    gate.enter(label);
    try {
      const how = await Promise.race([
        gate.latch(label).promise.then(() => 'done' as const),
        new Promise<'aborted'>((resolve) => job.signal.addEventListener('abort', () => resolve('aborted'), { once: true })),
      ]);

      outcomes.push({ label, how, aborted: job.signal.aborted });
    } finally {
      gate.running--;
    }
  }
}

/** A cache of one process whose reads a test counts, and which fails when told to. */
function fakeCache() {
  const values = new Map<string, unknown>();
  const state = { reads: 0, failing: false };
  const cache = {
    async get(key: string) {
      state.reads++;
      if (state.failing) throw new Error('cache down');

      return values.get(key);
    },
  } as unknown as Cache;

  return { cache, values, state, source: async () => cache };
}

/** The cache as the restart tests want it: the worker's reads of the paused queues (`pause.test.ts` covers them) answer at once and are not counted, so a failing or hanging cache is about `queue:restart` alone. */
const restartOnly = (cache: Cache): Cache =>
  ({ get: (key: string) => (key.startsWith('queue:paused:') ? Promise.resolve(undefined) : cache.get(key)) }) as unknown as Cache;

function spyLogger() {
  const warn = vi.fn();
  const info = vi.fn();
  const debug = vi.fn();
  const logger: Logger = { debug, info, warn, error() {}, child: () => logger };

  return { logger, warn, info, debug };
}

async function workerWith(options: { cache?: ReturnType<typeof fakeCache>; source?: () => Promise<Cache> } = {}) {
  const application = await app([SignalJob]);
  const fake = options.cache ?? fakeCache();
  const logs = spyLogger();
  const driver = new ProbeDriver();
  const { worker, push } = setup(application, driver, {
    logger: logs.logger,
    cache: async () => restartOnly(await (options.source ?? fake.source)()),
  });

  return { application, fake, logs, driver, worker, push };
}

/** Tracks when a run settled, to wait for it with the clock moving. */
function tracked<T>(run: Promise<T>) {
  const state = { settled: false };

  void run.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );

  return state;
}

const asked = (info: ReturnType<typeof vi.fn>) =>
  until(() => info.mock.calls.some(([line]) => String(line).includes('queue:restart was asked for')));

describe('a worker that stops on restart', () => {
  it('lets the running jobs end normally after the signal, claims no more, never aborts job.signal, then ends with "restart"', async () => {
    outcomes.length = 0;
    const { application, fake, logs, driver, worker, push } = await workerWith();

    await using _application = application;
    await push('rs.signal', { label: 'a' });
    const run = worker.run({ queues: ['default'], stopOnRestart: true, concurrency: 2, sleep: 0.01, stopTimeout: 0.05 });

    await gate.reached(1);
    await until(() => fake.state.reads >= 1);
    fake.values.set('queue:restart', 1);
    await asked(logs.info);
    await push('rs.signal', { label: 'late' });
    // Far past the stop timeout: a worker that treated the signal as a stop request has aborted the job's signal by now.
    vi.advanceTimersByTime(10_000);
    gate.release('a');
    expect(await run).toEqual({ processed: 1, failed: 0, released: 0, reason: 'restart' });
    expect(outcomes).toEqual([{ label: 'a', how: 'done', aborted: false }]);
    expect(gate.entered, 'a job pushed after the signal is not claimed').toEqual(['a']);
    expect(driver.releases, 'nothing is given back').toEqual([]);
    expect(driver.entries()).toHaveLength(1);
    expect(driver.entries()[0]!.payload).toContain('late');
  });

  it('with concurrency 2 lets both running jobs finish', async () => {
    const { application, fake, logs, driver, worker, push } = await workerWith();

    await using _application = application;
    await push('rs.signal', { label: 'a' });
    await push('rs.signal', { label: 'b' });
    const run = worker.run({ queues: ['default'], stopOnRestart: true, concurrency: 2, sleep: 0.01 });
    const done = tracked(run);

    await gate.reached(2);
    await until(() => fake.state.reads >= 1);
    fake.values.set('queue:restart', 1);
    // Both slots are busy: the loop looks again when one ends.
    gate.release('a');
    await asked(logs.info);
    expect(done.settled, 'b still runs').toBe(false);
    gate.release('b');
    expect(await run).toMatchObject({ processed: 2, released: 0, reason: 'restart' });
    expect(driver.releases).toEqual([]);
    expect(driver.entries()).toEqual([]);
  });

  it('with one slot, a signal that came while the job ran is known when the slot frees up: the next job is not claimed', async () => {
    const { application, fake, logs, driver, worker, push } = await workerWith();

    await using _application = application;
    await push('rs.signal', { label: 'a' });
    await push('rs.signal', { label: 'next' });
    const run = worker.run({ queues: ['default'], stopOnRestart: true, concurrency: 1, sleep: 0.01 });

    await gate.reached(1);
    await until(() => fake.state.reads >= 1);
    fake.values.set('queue:restart', 1);
    // The only slot is busy, so the loop is not claiming: it still looks.
    await asked(logs.info);
    gate.release('a');
    expect(await run).toMatchObject({ processed: 1, reason: 'restart' });
    expect(gate.entered).toEqual(['a']);
    expect(driver.entries()).toHaveLength(1);
  });

  it('is not stopped by a signal that was there before it started (the base)', async () => {
    const { application, fake, worker, push, driver } = await workerWith();

    await using _application = application;
    fake.values.set('queue:restart', 1_700_000_000_000);
    await push('cc.hold', { label: 'a', free: true });
    expect(await worker.run({ queues: ['default'], stopOnRestart: true, stopWhenEmpty: true, sleep: 0.01 })).toMatchObject({
      processed: 1,
      reason: 'empty',
    });
    expect(driver.entries()).toEqual([]);
    expect(fake.state.reads, 'the value was read at start').toBeGreaterThanOrEqual(1);
  });

  it('stops on a value smaller than the base too — the clock of the machine that wrote it may be behind', async () => {
    const { application, fake, worker } = await workerWith();

    await using _application = application;
    fake.values.set('queue:restart', 5000);
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01 });
    const done = tracked(run);

    await until(() => fake.state.reads >= 2);
    fake.values.set('queue:restart', 1000);
    await until(() => done.settled);
    expect(await run).toMatchObject({ processed: 0, reason: 'restart' });
  });

  it('stops when the key is removed after the base was read', async () => {
    const { application, fake, worker } = await workerWith();

    await using _application = application;
    fake.values.set('queue:restart', 5000);
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01 });
    const done = tracked(run);

    await until(() => fake.state.reads >= 2);
    fake.values.delete('queue:restart');
    await until(() => done.settled);
    expect(await run).toMatchObject({ reason: 'restart' });
  });

  it('ignores the cache without stopOnRestart', async () => {
    const { application, fake, worker, push } = await workerWith();

    await using _application = application;
    fake.values.set('queue:restart', 1);
    await push('cc.hold', { label: 'a', free: true });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true, sleep: 0.01 });

    fake.values.set('queue:restart', 2);
    expect(await run).toMatchObject({ processed: 1, reason: 'empty' });
    expect(fake.state.reads).toBe(0);
  });

  it('warns once when the cache cannot be read, however often it looks, and keeps working', async () => {
    const { application, fake, logs, worker, push, driver } = await workerWith();

    await using _application = application;
    fake.state.failing = true;
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });

    for (const label of ['a', 'b', 'c']) await push('cc.hold', { label, free: true });
    await until(() => fake.state.reads >= 4 && driver.entries().length === 0);
    stop.abort();
    expect(await run).toMatchObject({ processed: 3, reason: 'stopped' });
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('Could not read queue:restart from the cache: cache down'));
  });

  it("does not warn, and stops watching, in an app without the cache package or provider (the error the app's own cache lookup throws)", async () => {
    const application = await app([SignalJob]);

    await using _application = application;
    const logs = spyLogger();
    const source = vi.fn(() => application.container.make(QueueConnections).cache());
    const { worker, push } = setup(application, new ProbeDriver(), { logger: logs.logger, cache: source });

    await push('cc.hold', { label: 'a', free: true });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });

    await until(() => logs.debug.mock.calls.length > 0);
    // More rounds: no second look.
    for (let round = 0; round < 5; round++) vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(gate.entered).toEqual(['a']));
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
    // One look per watched key (the restart signal, the paused queues), none again.
    expect(source).toHaveBeenCalledTimes(2);
    expect(logs.warn).not.toHaveBeenCalled();
    expect(logs.debug).toHaveBeenCalledTimes(2);
    expect(logs.debug).toHaveBeenCalledWith(expect.stringContaining('CacheServiceProvider'));
    expect(logs.debug).toHaveBeenCalledWith(expect.stringContaining('queue:restart is not watched'));
  });

  it('warns once for a cache source that fails with anything but a missing setup', async () => {
    const source = vi.fn(async (): Promise<Cache> => {
      throw new QueueError('boom');
    });
    const { application, logs, worker, push } = await workerWith({ source });

    await using _application = application;
    await push('cc.hold', { label: 'a', free: true });
    expect(await worker.run({ queues: ['default'], stopOnRestart: true, stopWhenEmpty: true, sleep: 0.01 })).toMatchObject({
      processed: 1,
      reason: 'empty',
    });
    // One warning for each key the worker watches: the source fails for both.
    expect(logs.warn).toHaveBeenCalledTimes(2);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('Could not read queue:restart from the cache: boom'));
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('Could not read queue:paused:memory from the cache: boom'));
  });

  it('takes the first value it can read as the base when the read at start failed — an old signal does not stop it', async () => {
    const { application, fake, logs, worker } = await workerWith();

    await using _application = application;
    fake.state.failing = true;
    fake.values.set('queue:restart', 7);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });
    const done = tracked(run);

    await until(() => logs.warn.mock.calls.length === 1);
    fake.state.failing = false;
    const reads = fake.state.reads;

    await until(() => fake.state.reads > reads + 1);
    expect(done.settled).toBe(false);
    fake.values.set('queue:restart', 8);
    await until(() => done.settled);
    expect(await run).toMatchObject({ reason: 'restart' });
    stop.abort();
  });

  it('ends on a signal written after the start while its cache was down, once the cache answers (a time since the process started is no base)', async () => {
    const { application, fake, logs, worker } = await workerWith();

    await using _application = application;
    fake.state.failing = true;
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01 });
    const done = tracked(run);

    await until(() => logs.warn.mock.calls.length === 1);
    fake.values.set('queue:restart', Date.now());
    fake.state.failing = false;
    await until(() => done.settled);
    expect(await run).toMatchObject({ processed: 0, reason: 'restart' });
  });

  it('takes a time far ahead of this machine as the base, warns once about the clock gap, and keeps working (a writer whose clock runs ahead)', async () => {
    const { application, fake, logs, worker, push, driver } = await workerWith();

    await using _application = application;
    fake.values.set('queue:restart', Date.now() + 60_000);
    for (const label of ['a', 'b']) await push('cc.hold', { label, free: true });
    expect(await worker.run({ queues: ['default'], stopOnRestart: true, stopWhenEmpty: true, sleep: 0.01 })).toMatchObject({
      processed: 2,
      reason: 'empty',
    });
    expect(driver.entries()).toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringMatching(/clock that is ahead of this machine's by about (59|60) s/));
  });

  it('wakes a long nap at once when the signal is found, whatever --sleep says', async () => {
    const { application, fake, logs, worker } = await workerWith();

    await using _application = application;
    const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 3600 });
    const done = tracked(run);

    await vi.waitFor(() => expect(fake.state.reads).toBe(1));
    fake.values.set('queue:restart', Date.now());
    // One read interval of the fake clock: the next look finds the value.
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(logs.info).toHaveBeenCalledWith(expect.stringContaining('queue:restart was asked for')));
    await settle();
    expect(done.settled, 'the hour-long nap ended with the signal, not with the clock').toBe(true);
    expect(await run).toMatchObject({ processed: 0, reason: 'restart' });
  });

  describe('with a cache that does not answer', () => {
    /** The first read answers; the second never does, until the test says; later ones answer `value`. */
    function hanging() {
      const state = { reads: 0, late: undefined as ((value: unknown) => void) | undefined, value: undefined as unknown };
      const cache = {
        get(): Promise<unknown> {
          state.reads++;
          if (state.reads === 2) return new Promise((resolve) => (state.late = resolve));

          return Promise.resolve(state.value);
        },
      } as unknown as Cache;

      return { state, source: async () => cache };
    }

    it('keeps claiming and processing, warns once, starts no second read before the bound, and a stop request still ends the run', async () => {
      const cache = hanging();
      const { application, logs, worker, push, driver } = await workerWith({ source: cache.source });

      await using _application = application;
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });

      await vi.waitFor(() => expect(cache.state.reads).toBe(1));
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(cache.state.reads).toBe(2));
      for (const label of ['a', 'b', 'c']) await push('cc.hold', { label, free: true });
      await vi.waitFor(() => expect(driver.entries()).toHaveLength(0));
      expect(gate.entered).toEqual(['a', 'b', 'c']);
      // The hung read began a second in; its bound is 5 s after that.
      vi.advanceTimersByTime(3000);
      await settle();
      expect(cache.state.reads, 'one read at a time: none starts before the hung one is given up on').toBe(2);
      expect(logs.warn).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3500);
      await vi.waitFor(() => expect(logs.warn).toHaveBeenCalledTimes(1));
      expect(logs.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not read queue:restart from the cache: no answer within 5 s'),
      );
      stop.abort();
      expect(await run).toMatchObject({ processed: 3, reason: 'stopped' });
      expect(logs.warn).toHaveBeenCalledTimes(1);
    });

    it('asks a cache that never answers only a few times: 60 seconds bring no more than three reads and one warning, and the worker keeps working', async () => {
      const reads = { count: 0 };
      const cache = { get: () => (reads.count++, new Promise(() => {})) } as unknown as Cache;
      const { application, logs, worker, push, driver } = await workerWith({ source: async () => cache });

      await using _application = application;
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });

      await push('cc.hold', { label: 'a', free: true });
      await until(() => reads.count === 3);
      for (let second = 0; second < 60; second++) {
        vi.advanceTimersByTime(1000);
        await settle();
      }

      await push('cc.hold', { label: 'b', free: true });
      await vi.waitFor(() => expect(driver.entries()).toHaveLength(0));
      expect(reads.count, 'three given-up reads are pending: no fourth').toBe(3);
      expect(logs.warn).toHaveBeenCalledTimes(1);
      stop.abort();
      expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
    });

    it('ignores what a read answers after it was given up on', async () => {
      const cache = hanging();
      const { application, logs, worker } = await workerWith({ source: cache.source });

      await using _application = application;
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01, signal: stop.signal });
      const done = tracked(run);

      await until(() => cache.state.reads === 2);
      await until(() => logs.warn.mock.calls.length === 1);
      cache.state.late!(Date.now() + 1000);
      // The next read came after the late one and sees no change.
      await until(() => cache.state.reads >= 3);
      await settle();
      expect(done.settled, 'the late answer ended nothing').toBe(false);
      stop.abort();
      expect(await run).toMatchObject({ reason: 'stopped' });
    });

    it('reads again once the hung read is given up on, and honours the answer of the new read', async () => {
      const cache = hanging();
      const { application, logs, worker } = await workerWith({ source: cache.source });

      await using _application = application;
      const run = worker.run({ queues: ['default'], stopOnRestart: true, sleep: 0.01 });
      const done = tracked(run);

      await until(() => cache.state.reads === 2);
      await until(() => logs.warn.mock.calls.length === 1);
      cache.state.value = Date.now();
      await until(() => done.settled);
      expect(await run).toMatchObject({ reason: 'restart' });
      expect(cache.state.reads).toBeGreaterThanOrEqual(3);
    });
  });
});

describe('a worker with a memory limit', () => {
  const MB = 1024 * 1024;

  it('claims nothing once the memory is over the limit, and ends with "memory"', async () => {
    const { application, worker, push, driver, logs } = await workerWith();

    await using _application = application;
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(200 * MB);
    await push('cc.hold', { label: 'a' });
    expect(await worker.run({ queues: ['default'], memory: 100 })).toMatchObject({ processed: 0, reason: 'memory' });
    expect(driver.entries()).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('(limit 100 MB)'));
  });

  it('lets a running job finish normally, its signal untouched, when the limit is reached meanwhile', async () => {
    outcomes.length = 0;
    const { application, worker, push, driver, logs } = await workerWith();

    await using _application = application;
    const rss = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(50 * MB);

    await push('rs.signal', { label: 'a' });
    const run = worker.run({ queues: ['default'], memory: 100, concurrency: 2, sleep: 0.01, stopTimeout: 0.05 });

    await gate.reached(1);
    rss.mockReturnValue(200 * MB);
    await vi.waitFor(() => expect(logs.warn).toHaveBeenCalled());
    vi.advanceTimersByTime(10_000);
    gate.release('a');
    expect(await run).toEqual({ processed: 1, failed: 0, released: 0, reason: 'memory' });
    expect(outcomes).toEqual([{ label: 'a', how: 'done', aborted: false }]);
    expect(driver.entries()).toEqual([]);
    expect(driver.releases).toEqual([]);
  });

  it('stays "memory" when a slow read of the signal lands after the limit was reached', async () => {
    outcomes.length = 0;
    const slow = Promise.withResolvers<unknown>();
    const reads = { count: 0 };
    const cache = { get: () => (reads.count++, slow.promise) } as unknown as Cache;
    const { application, worker, push, logs } = await workerWith({ source: async () => cache });

    await using _application = application;
    const rss = vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(50 * MB);

    await push('rs.signal', { label: 'a' });
    const run = worker.run({ queues: ['default'], stopOnRestart: true, memory: 100, concurrency: 2, sleep: 0.01 });

    await gate.reached(1);
    rss.mockReturnValue(200 * MB);
    await vi.waitFor(() => expect(logs.warn).toHaveBeenCalledTimes(1));
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining('(limit 100 MB)'));
    // The read is still the first one: it was not given up on, so its answer counts — and loses against the reason that is set.
    expect(reads.count).toBe(1);
    slow.resolve(Date.now());
    await settle();
    gate.release('a');
    expect(await run).toMatchObject({ processed: 1, reason: 'memory' });
    expect(logs.info.mock.calls.some(([line]) => String(line).includes('was asked for'))).toBe(false);
  });

  it('works while the memory stays under the limit', async () => {
    const { application, worker, push } = await workerWith();

    await using _application = application;
    vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(50 * MB);
    await push('cc.hold', { label: 'a', free: true });
    expect(await worker.run({ queues: ['default'], memory: 100, stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      reason: 'empty',
    });
  });

  it.each([
    [0, 'memory must be a number of megabytes > 0, not 0.'],
    [-1, 'memory must be a number of megabytes > 0, not -1.'],
    [Number.NaN, 'memory must be a number of megabytes > 0, not NaN.'],
    [Number.POSITIVE_INFINITY, 'memory must be a number of megabytes > 0, not Infinity.'],
    ['5', 'memory must be a number of megabytes > 0, not "5".'],
  ])('refuses memory %j with a QueueError', async (memory, message) => {
    const { application, worker } = await workerWith();

    await using _application = application;
    await expect(worker.run({ memory: memory as number, stopWhenEmpty: true })).rejects.toThrow(new QueueError(message));
  });
});
