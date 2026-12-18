import { Cache, CacheServiceProvider, Limit } from '@marmeon/cache';
import { Clock, createApplication, Logger, type Application } from '@marmeon/core';
import type { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { app, gate, HoldJob, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import { SpyDriver } from './__fixtures__/heartbeat.ts';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { JobProcessed, JobReleased, type JobEvent } from './events.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { QueueSetupError } from './registry.ts';
import { QUEUE_LIMIT_KEY, type QueueLimit } from './worker.ts';

// The worker's windows run on `performance.now()` and its sleeps on timers: the tests move both instead of waiting.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  gate.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Lets everything that can run without a timer run. */
async function settle(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** The counters of a cache of one process, shared by the workers of a test: atomic like the real ones, windows on the (fake) `performance` clock. */
function counters() {
  const entries = new Map<string, { count: number; end: number }>();
  const state = {
    increments: 0,
    reads: 0,
    failIncrement: false,
    failRead: false,
    failTtl: false,
    blindRead: false,
    noTtl: false,
    failReadFor: undefined as string | undefined,
    readValue: undefined as { value: unknown } | undefined,
    answer: undefined as { value: unknown } | undefined,
    hold: {} as { get?: Promise<unknown>; increment?: Promise<unknown>; ttl?: Promise<unknown> },
  };
  const live = (key: string) => {
    const entry = entries.get(key);

    if (entry && entry.end <= performance.now()) {
      entries.delete(key);

      return undefined;
    }

    return entry;
  };
  const cache = {
    async get(key: string) {
      state.reads++;
      await state.hold.get;
      if (state.failRead || (state.failReadFor !== undefined && key.includes(state.failReadFor)))
        throw new Error('cache read down');
      if (state.readValue) return state.readValue.value;

      return state.blindRead ? undefined : live(key)?.count;
    },
    async increment(key: string, by = 1, ttl = 60) {
      state.increments++;
      await state.hold.increment;
      if (state.failIncrement) throw new Error('cache count down');
      if (state.answer) return state.answer.value as number;
      const entry = live(key);

      if (entry) return (entry.count += by);
      entries.set(key, { count: by, end: performance.now() + Number(ttl) * 1000 });

      return by;
    },
    async ttlSeconds(key: string) {
      await state.hold.ttl;
      if (state.failTtl) throw new Error('cache ttl down');
      const entry = live(key);

      if (state.noTtl) return undefined;

      return entry && Math.ceil((entry.end - performance.now()) / 1000);
    },
  } as unknown as Cache;

  return { cache, state, entries };
}

const KEY = QUEUE_LIMIT_KEY + JSON.stringify(['memory', 'default', 60]);

/** What `QueueConnections` resolves for a worker: the queues' limits and the cache. */
const limitsOf = (cache: Cache, queues: Record<string, QueueLimit>) => async () => ({
  queues: new Map(Object.entries(queues)),
  cache,
});

function spyLogger() {
  const warn = vi.fn();
  const debug = vi.fn();
  const logger: Logger = { debug, info() {}, warn, error() {}, child: () => logger };

  return { logger, warn, debug };
}

async function rig(options: { queues?: Record<string, QueueLimit>; driver?: ProbeDriver } = {}) {
  const application = await app();
  const clock = application.container.make(Clock) as TestClock;

  clock.freeze();
  const driver = options.driver ?? new ProbeDriver({ clock });
  const shared = counters();
  const logs = spyLogger();
  const events: JobEvent[] = [];
  const limits = limitsOf(shared.cache, options.queues ?? { default: { maxAttempts: 3, decaySeconds: 60 } });
  const build = () =>
    setup(application, driver, { clock, logger: logs.logger, limits, events: async (event) => void events.push(event) });
  const made = build();
  const stop = new AbortController();
  /** The window passes: the clock of the cache and of the queue, and the timers of the workers. */
  const pass = (seconds: number) => {
    clock.travel({ seconds });
    vi.advanceTimersByTime(seconds * 1000);
  };

  return {
    ...made,
    application,
    clock,
    driver,
    shared,
    logs,
    events,
    build,
    stop,
    pass,
    released: () => events.filter((event) => event instanceof JobReleased),
  };
}

const free = (label: string) => ({ label, free: true });
const attemptsOfWaiting = (driver: ProbeDriver) =>
  driver
    .entries()
    .filter((entry) => !entry.reserved)
    .map((entry) => entry.attempts);

describe('QueueConnections.limit() at work', () => {
  it('starts exactly the limit across two workers that share a cache, and leaves the rest with their attempts untouched', async () => {
    const { application, driver, push, build, worker, shared, stop, pass, released } = await rig();

    await using _ = application;
    for (let i = 0; i < 10; i++) await push('cc.hold', free(`j${i}`));
    const other = build().worker;
    const runs = [worker, other].map((one) => one.run({ queues: ['default'], sleep: 0.01, signal: stop.signal }));

    await settle();
    expect(gate.entered).toHaveLength(3);
    expect(driver.entries()).toHaveLength(7);
    expect(attemptsOfWaiting(driver).every((attempts) => attempts === 0)).toBe(true);
    // At most one claim given back per worker and window; each count is a start or such a claim.
    expect(driver.releases.length).toBeLessThanOrEqual(2);
    expect(driver.releases.every((release) => release.refund === true)).toBe(true);
    expect(shared.state.increments).toBe(3 + driver.releases.length);
    expect(released(), 'a claim given back before the job ran emits no event').toEqual([]);
    pass(60);
    await settle();
    expect(gate.entered, 'the next window lets three more start').toHaveLength(6);
    expect(driver.entries()).toHaveLength(4);
    stop.abort();
    expect((await Promise.all(runs)).map((result) => result.reason)).toEqual(['stopped', 'stopped']);
  });

  it('with concurrency 3 and a limit of 2 never starts a third job in the window, and claims nothing it would have to give back', async () => {
    const { application, driver, push, worker, stop, pass } = await rig({
      queues: { default: { maxAttempts: 2, decaySeconds: 60 } },
    });

    await using _ = application;
    for (let i = 0; i < 5; i++) await push('cc.hold', { label: `j${i}` });
    const run = worker.run({ queues: ['default'], concurrency: 3, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toHaveLength(2);
    expect(gate.running).toBe(2);
    expect(driver.releases, 'the worker that closed its queue with the last start claims no more').toEqual([]);
    gate.releaseAll();
    await settle();
    expect(gate.entered).toHaveLength(2);
    pass(60);
    await settle();
    expect(gate.entered).toHaveLength(4);
    pass(60);
    await settle();
    expect(gate.entered).toHaveLength(5);
    expect(gate.peak).toBeLessThanOrEqual(2);
    stop.abort();
    await run;
  });

  it('does not let a queue with a full window block the next queue of the list', async () => {
    const { application, driver, push, worker, stop } = await rig({ queues: { limited: { maxAttempts: 1, decaySeconds: 60 } } });

    await using _ = application;
    for (let i = 0; i < 3; i++) await push('cc.hold', free(`l${i}`), {}, 'limited');
    for (let i = 0; i < 2; i++) await push('cc.hold', free(`o${i}`), {}, 'other');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    await settle();
    // The limited queue is looked at first (in the background): the other queue is not held up by that.
    expect([...gate.entered].sort()).toEqual(['l0', 'o0', 'o1']);
    expect(driver.releases).toEqual([]);
    stop.abort();
    await run;
  });

  it('keeps taking the queues a limit does not touch when the worker has no list', async () => {
    const { application, driver, push, worker, stop } = await rig({ queues: { limited: { maxAttempts: 1, decaySeconds: 60 } } });

    await using _ = application;
    for (let i = 0; i < 3; i++) await push('cc.hold', free(`l${i}`), {}, 'limited');
    for (let i = 0; i < 2; i++) await push('cc.hold', free(`o${i}`), {}, 'other');
    const run = worker.run({ sleep: 0.01, signal: stop.signal });

    await settle();
    expect([...gate.entered].sort()).toEqual(['l0', 'o0', 'o1']);
    expect(driver.releases).toEqual([]);
    stop.abort();
    await run;
  });

  it('claims nothing while the counter is full (the look before the claim), and takes jobs again in the next window', async () => {
    const { application, driver, push, worker, shared, stop, pass } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.calls, 'not one claim').toBe(0);
    expect(gate.entered).toEqual([]);
    expect(shared.state.increments, 'only the three of the test').toBe(3);
    pass(60);
    await settle();
    expect(gate.entered).toEqual(['a']);
    stop.abort();
    await run;
  });

  it('with --sleep=0 sleeps to the end of the window and does not poll the driver', async () => {
    const { application, driver, push, worker, stop, pass } = await rig({
      queues: { default: { maxAttempts: 1, decaySeconds: 60 } },
    });

    await using _ = application;
    await push('cc.hold', free('a'));
    await push('cc.hold', free('b'));
    const run = worker.run({ queues: ['default'], sleep: 0, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['a']);
    const calls = driver.calls;

    pass(30);
    await settle();
    expect(driver.calls, 'no claim while the window lasts').toBe(calls);
    pass(30);
    await settle();
    expect(gate.entered).toEqual(['a', 'b']);
    stop.abort();
    await run;
  });

  it('gives a claim over the limit back before it runs: refund, the rest of the window as delay, no event, no heartbeat — and claims no more of that queue', async () => {
    const application = await app();
    const clock = application.container.make(Clock) as TestClock;

    clock.freeze();
    const driver = new SpyDriver({ clock, retryAfterSeconds: 1 });
    const shared = counters();
    const events: JobEvent[] = [];
    const { worker, push } = setup(application, driver, {
      clock,
      retryAfterSeconds: 1,
      heartbeat: true,
      limits: limitsOf(shared.cache, { default: { maxAttempts: 3, decaySeconds: 60 } }),
      events: async (event) => void events.push(event),
    });

    await using _ = application;
    // Another worker has used the window up, and this one cannot see it before its claim: the count after the claim decides.
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    vi.advanceTimersByTime(20_000);
    await push('cc.hold', free('a'));
    const stop = new AbortController();
    const releases: { refund: boolean | undefined; delaySeconds: number }[] = [];
    const release = driver.release.bind(driver);

    vi.spyOn(driver, 'release').mockImplementation(async (job, delaySeconds, options) => {
      releases.push({ refund: options?.refund, delaySeconds });

      return release(job, delaySeconds, options);
    });
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal, maxJobs: 1 });

    await settle();
    expect(releases).toEqual([{ refund: true, delaySeconds: 40 }]);
    expect(gate.entered).toEqual([]);
    expect(driver.entries().map((entry) => entry.attempts)).toEqual([0]);
    expect(events).toEqual([]);
    // Past the time a renewal would have come, and the queue stays closed for the window: no second claim, no `extend`.
    vi.advanceTimersByTime(30_000);
    await settle();
    expect(driver.extendCalls).toBe(0);
    expect(releases).toHaveLength(1);
    expect(shared.state.increments).toBe(4);
    // A claim given back does not count for --max-jobs: the job starts in the next window and is the one that ends the run.
    clock.travel({ seconds: 60 });
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(gate.entered).toEqual(['a']);
    expect(await run).toMatchObject({ processed: 1, released: 0, reason: 'max-jobs' });
  });

  it('falls back to the whole window as the delay when the cache cannot say how much of it is left', async () => {
    const { application, driver, push, worker, shared, stop } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    shared.state.failTtl = true;
    vi.advanceTimersByTime(20_000);
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.releases.map((release) => release.delaySeconds)).toEqual([60]);
    stop.abort();
    await run;
  });

  it('starts no job and gives the claim back when the cache cannot count, warns once, and tries again after a sleep', async () => {
    const { application, driver, push, worker, shared, logs, stop, pass } = await rig();

    await using _ = application;
    await push('cc.hold', free('a'));
    shared.state.failIncrement = true;
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual([]);
    expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 1 }]);
    expect(attemptsOfWaiting(driver)).toEqual([0]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(String(logs.warn.mock.calls[0]![0])).toContain('cache count down');
    pass(1);
    await settle();
    expect(driver.releases, 'tried again after the second').toHaveLength(2);
    expect(logs.warn, 'one line per run').toHaveBeenCalledTimes(1);
    // The cache is back: the job runs.
    shared.state.failIncrement = false;
    pass(1);
    await settle();
    expect(gate.entered).toEqual(['a']);
    stop.abort();
    await run;
  });

  it.each([0, Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', undefined, null])(
    'refuses %j as the answer of the counter, as it refuses an error: no start, the claim goes back',
    async (answer) => {
      const { application, driver, push, worker, shared, logs, stop } = await rig();

      await using _ = application;
      await push('cc.hold', free('a'));
      shared.state.answer = { value: answer };
      const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

      await settle();
      expect(gate.entered).toEqual([]);
      expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 1 }]);
      expect(attemptsOfWaiting(driver)).toEqual([0]);
      expect(logs.warn).toHaveBeenCalledTimes(1);
      stop.abort();
      await run;
    },
  );

  it('takes no claim from the queue when the cache cannot be read, and warns once', async () => {
    const { application, driver, push, worker, shared, logs, stop, pass } = await rig();

    await using _ = application;
    await push('cc.hold', free('a'));
    shared.state.failRead = true;
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.calls, 'no claim').toBe(0);
    expect(gate.entered).toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    pass(3);
    await settle();
    expect(driver.calls).toBe(0);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
  });

  it('with stopWhenEmpty waits for the window instead of ending, and ends once the jobs are done and the window is over', async () => {
    const { application, push, worker, pass, driver } = await rig({ queues: { default: { maxAttempts: 1, decaySeconds: 60 } } });

    await using _ = application;
    for (let i = 0; i < 3; i++) await push('cc.hold', free(`j${i}`));
    const state = { settled: false };
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true, sleep: 0.01 }).then((result) => {
      state.settled = true;

      return result;
    });

    await settle();
    expect(gate.entered).toEqual(['j0']);
    pass(30);
    await settle();
    expect(state.settled, 'a limited queue is not empty').toBe(false);
    pass(30);
    await settle();
    expect(gate.entered).toEqual(['j0', 'j1']);
    pass(60);
    await settle();
    expect(gate.entered).toEqual(['j0', 'j1', 'j2']);
    expect(state.settled).toBe(false);
    pass(60);
    await settle();
    expect(await run).toMatchObject({ processed: 3, reason: 'empty' });
    expect(driver.entries()).toEqual([]);
  });

  it('stops sleeping to the end of a window at maxTime', async () => {
    const { application, push, worker } = await rig({ queues: { default: { maxAttempts: 1, decaySeconds: 3600 } } });

    await using _ = application;
    await push('cc.hold', free('a'));
    await push('cc.hold', free('b'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, maxTime: 5 });

    await settle();
    expect(gate.entered).toEqual(['a']);
    vi.advanceTimersByTime(5000);
    expect(await run).toMatchObject({ processed: 1, reason: 'max-time' });
  });

  it('rejects run() before its first claim when the limits cannot be resolved', async () => {
    const application = await app();

    await using _ = application;
    const driver = new ProbeDriver();
    const failing = setup(application, driver, {
      limits: async () => {
        throw new QueueSetupError('no cache');
      },
    });

    await failing.push('cc.hold', free('a'));
    await expect(failing.worker.run({ queues: ['default'], stopWhenEmpty: true })).rejects.toThrow('no cache');
    expect(driver.calls).toBe(0);
  });
});

const keyOf = (queue: string, seconds = 60) => QUEUE_LIMIT_KEY + JSON.stringify(['memory', queue, seconds]);

describe('the look at the counter, in the background', () => {
  it('holds up no other queue while a look hangs, and claims nothing from the queue it waits for', async () => {
    const { application, driver, push, worker, shared, logs, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.hold.get = new Promise(() => {});
    await push('cc.hold', free('l0'), {}, 'limited');
    await push('cc.hold', free('o0'), {}, 'other');
    const reserve = vi.spyOn(driver, 'reserve');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered, 'the other queue started at once').toEqual(['o0']);
    expect(reserve.mock.calls.flatMap(([queues]) => queues)).not.toContain('limited');
    // The look is given up after five seconds: a warning, the queue out for a second — and then claimable again.
    pass(5);
    await settle();
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(String(logs.warn.mock.calls[0]![0])).toContain('no answer within 5 s');
    expect(gate.entered).toEqual(['o0']);
    shared.state.hold = {};
    pass(2);
    await settle();
    expect(gate.entered).toEqual(['o0', 'l0']);
    stop.abort();
    await run;
  });

  it('keeps a queue out for a second when its look fails, warns once, and takes it again after that', async () => {
    const { application, push, worker, shared, logs, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.failRead = true;
    await push('cc.hold', free('l0'), {}, 'limited');
    await push('cc.hold', free('o0'), {}, 'other');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['o0']);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    shared.state.failRead = false;
    pass(1);
    await settle();
    expect(gate.entered).toEqual(['o0', 'l0']);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
  });

  it('keeps a queue whose counter is full out until the window ends, while the other queues go on', async () => {
    const { application, driver, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 1, decaySeconds: 60 } },
    });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    await push('cc.hold', free('o0'), {}, 'other');
    const reserve = vi.spyOn(driver, 'reserve');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['o0']);
    expect(reserve.mock.calls.flatMap(([queues]) => queues)).not.toContain('limited');
    pass(60);
    await settle();
    expect(gate.entered).toEqual(['o0', 'l0']);
    stop.abort();
    await run;
  });

  it('looks at a counter once a second at most, per queue', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { default: { maxAttempts: 100, decaySeconds: 60 } },
    });

    await using _ = application;
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(shared.state.reads).toBe(1);
    pass(0.5);
    await settle();
    expect(shared.state.reads, 'half a second later').toBe(1);
    pass(0.6);
    await settle();
    expect(shared.state.reads, 'a second after the first').toBe(2);
    stop.abort();
    await run;
  });

  it('writes one debug line per queue and window for the claims it gives back', async () => {
    const { application, push, worker, shared, logs, stop, pass } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    await push('cc.hold', free('a'));
    // Only the lines of the limit: the worker also says at debug level that it watches no paused queues (this rig has no app cache).
    const windowLines = () => logs.debug.mock.calls.filter(([message]) => String(message).includes('jobs in this window'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(windowLines()).toHaveLength(1);
    pass(60);
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    await settle();
    expect(windowLines(), 'one more for the next window').toHaveLength(2);
    stop.abort();
    await run;
  });

  it('does not read the counter of a queue the worker does not take, and takes the others without waiting', async () => {
    const { application, push, worker, shared, stop } = await rig({ queues: { limited: { maxAttempts: 1, decaySeconds: 60 } } });

    await using _ = application;
    await push('cc.hold', free('o0'), {}, 'other');
    const run = worker.run({ queues: ['other'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['o0']);
    expect(shared.state.reads).toBe(0);
    expect(shared.state.increments).toBe(0);
    stop.abort();
    await run;
  });

  it('with a list that has a * goes on with the other queues while the limited one is full', async () => {
    const { application, push, worker, shared, stop } = await rig({ queues: { limited: { maxAttempts: 1, decaySeconds: 60 } } });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    await push('cc.hold', free('o0'), {}, 'other');
    const run = worker.run({ queues: ['limited', '*'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['o0']);
    stop.abort();
    await run;
  });

  it('with a * in the list, a full limited queue that the list does not name is read and left alone: no claim, nothing given back', async () => {
    const { application, driver, push, worker, shared, stop } = await rig({
      queues: { b: { maxAttempts: 1, decaySeconds: 60 } },
    });

    await using _ = application;
    await shared.cache.increment(keyOf('b'), 1, 60);
    await push('cc.hold', free('a0'), {}, 'a');
    await push('cc.hold', free('b0'), {}, 'b');
    const reserve = vi.spyOn(driver, 'reserveAny');
    const run = worker.run({ queues: ['a', '*'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['a0']);
    expect(driver.releases, 'nothing was claimed from b to give back').toEqual([]);
    expect(reserve.mock.calls.every(([except]) => except?.includes('b'))).toBe(true);
    stop.abort();
    await run;
  });

  it('claims from a driver that only lists its queues without reserving from a queue that is out', async () => {
    const driver = new ProbeDriver();

    Object.defineProperty(driver, 'reserveAny', { value: undefined });
    const { application, push, worker, shared, stop } = await rig({
      queues: { limited: { maxAttempts: 1, decaySeconds: 60 } },
      driver,
    });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    await push('cc.hold', free('o0'), {}, 'other');
    const reserve = vi.spyOn(driver, 'reserve');
    const run = worker.run({ sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['o0']);
    expect(reserve.mock.calls.length).toBeGreaterThan(0);
    expect(reserve.mock.calls.flatMap(([queues]) => queues)).not.toContain('limited');
    stop.abort();
    await run;
  });
});

describe('when everything the worker takes is out', () => {
  it('parks on a timer with --sleep=0 instead of looping', async () => {
    const { application, driver, push, worker, shared, stop, pass } = await rig({
      queues: { default: { maxAttempts: 1, decaySeconds: 60 } },
    });

    await using _ = application;
    await shared.cache.increment(KEY, 1, 60);
    await push('cc.hold', free('a'));
    const now = vi.spyOn(performance, 'now');
    const run = worker.run({ queues: ['default'], sleep: 0, signal: stop.signal });

    await settle();
    expect(vi.getTimerCount(), 'the nap to the end of the window').toBeGreaterThan(0);
    const before = now.mock.calls.length;

    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(1000);
      await settle(5);
    }

    // A loop that sleeps for --sleep=0 would read the clock on every turn; a parked one wakes for the window only.
    expect(now.mock.calls.length - before).toBeLessThan(20);
    expect(driver.calls).toBe(0);
    pass(30);
    await settle();
    expect(gate.entered).toEqual(['a']);
    stop.abort();
    await run;
  });

  it('with --stop-when-empty and no list does not end before the window of a full queue, then ends empty', async () => {
    const { application, push, worker, shared, pass } = await rig({ queues: { limited: { maxAttempts: 2, decaySeconds: 60 } } });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 2, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    const state = { settled: false };
    const run = worker.run({ stopWhenEmpty: true, sleep: 0.01 }).then((result) => {
      state.settled = true;

      return result;
    });

    await settle();
    pass(30);
    await settle();
    expect(state.settled, 'a full window is not empty').toBe(false);
    expect(gate.entered).toEqual([]);
    pass(30);
    await settle();
    expect(gate.entered).toEqual(['l0']);
    expect(await run).toMatchObject({ processed: 1, reason: 'empty' });
  });

  /** Four jobs behind a limit of three a minute: what a run that stops when empty must not leave behind as if it were done. */
  async function behindLimit(queues: string[] | undefined) {
    const made = await rig({ queues: { default: { maxAttempts: 3, decaySeconds: 60 } } });

    for (let i = 0; i < 4; i++) await made.push('cc.hold', free(`j${i}`));
    const run = () => made.worker.run({ ...(queues ? { queues } : {}), stopWhenEmpty: true, sleep: 0.01 });

    return { ...made, run };
  }

  it.each([
    ['a list', ['default']],
    ['no list', undefined],
  ])(
    'with --stop-when-empty and %s, rejects with the error of the cache when its counter cannot be read — and leaves the four jobs',
    async (_name, queues) => {
      const { application, driver, shared, run } = await behindLimit(queues);

      await using _ = application;
      shared.state.failRead = true;
      await expect(run()).rejects.toThrow(/Could not read the limit counter of the default queue in the cache: cache read down/);
      expect(driver.entries()).toHaveLength(4);
      expect(gate.entered).toEqual([]);
      expect(attemptsOfWaiting(driver)).toEqual([0, 0, 0, 0]);
    },
  );

  it.each([
    ['a list', ['default']],
    ['no list', undefined],
  ])('with --stop-when-empty and %s, gives the claim back and then rejects when the count fails', async (_name, queues) => {
    const { application, driver, shared, run } = await behindLimit(queues);

    await using _ = application;
    shared.state.failIncrement = true;
    await expect(run()).rejects.toThrow(
      /Could not count against the limit counter of the default queue in the cache: cache count down/,
    );
    expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 1 }]);
    expect(driver.entries()).toHaveLength(4);
    expect(attemptsOfWaiting(driver)).toEqual([0, 0, 0, 0]);
    expect(gate.entered).toEqual([]);
  });

  it('with --stop-when-empty rejects when the cache hangs, with the timeout as the error', async () => {
    const { application, driver, shared, run, pass } = await behindLimit(['default']);

    await using _ = application;
    shared.state.hold.get = new Promise(() => {});
    const result = run().then(
      () => 'ended' as const,
      (error: unknown) => error as Error,
    );

    await settle();
    pass(5);
    await settle();
    const error = await result;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      /Could not read the limit counter of the default queue in the cache: no answer within 5 s/,
    );
    expect(driver.entries()).toHaveLength(4);
    expect(attemptsOfWaiting(driver)).toEqual([0, 0, 0, 0]);
    expect(gate.entered).toEqual([]);
  });

  it('lets the jobs that run end as they would, and rejects only afterwards, when the cache fails under --stop-when-empty', async () => {
    const { application, push, worker, shared, events, pass, released } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    await push('cc.polite', { label: 'l0' }, {}, 'limited');
    await push('cc.polite', { label: 'l1' }, {}, 'limited');
    const state = { settled: false };
    const run = worker.run({ queues: ['limited'], concurrency: 3, stopWhenEmpty: true, sleep: 0.01 }).then(
      () => ((state.settled = true), 'ended' as const),
      (error: unknown) => ((state.settled = true), error as Error),
    );

    await settle();
    expect(gate.entered).toEqual(['l0', 'l1']);
    pass(1.5);
    shared.state.failRead = true;
    // The end of one job wakes the loop: it looks at the counter again, the read fails, and the other job still runs.
    gate.release('l0');
    await settle();
    expect(state.settled, 'the running job is not given up for a cache error').toBe(false);
    // Far past the stop timeout: a worker that gave the job up for the error would have aborted it by now.
    pass(15);
    await settle();
    expect(state.settled).toBe(false);
    gate.release('l1');
    await settle();
    const error = await run;

    expect((error as Error).message).toMatch(
      /Could not read the limit counter of the limited queue in the cache: cache read down/,
    );
    expect(events.filter((event) => event instanceof JobProcessed)).toHaveLength(2);
    expect(released(), 'no job was given back as stopping').toEqual([]);
  });

  it('ends empty, after the window, when an old cache error is over and the window is used up', async () => {
    const { application, push, worker, shared, pass } = await rig({ queues: { limited: { maxAttempts: 5, decaySeconds: 60 } } });

    await using _ = application;
    // The first look fails while a job on another queue runs: the worker cannot decide yet and waits for that job.
    shared.state.failRead = true;
    await push('cc.polite', { label: 'h' }, {}, 'other');
    const state = { settled: false };
    const run = worker
      .run({ concurrency: 2, stopWhenEmpty: true, sleep: 0.01 })
      .then((result) => ((state.settled = true), result));

    await settle();
    expect(gate.entered).toEqual(['h']);
    // The cache is back and says the window is used up.
    shared.state.failRead = false;
    for (let i = 0; i < 5; i++) await shared.cache.increment(keyOf('limited'), 1, 60);
    pass(1.5);
    gate.release('h');
    for (let i = 0; i < 3; i++) {
      await settle();
      pass(0.1);
    }

    await settle();
    expect(state.settled, 'a used-up window is waited for, the old error is not the answer').toBe(false);
    pass(60);
    await settle();
    expect(await run).toMatchObject({ reason: 'empty' });
  });

  it('keeps rejecting while three calls still hang, after the second of the last failure is over', async () => {
    const { application, push, worker, shared, pass } = await rig({ queues: { limited: { maxAttempts: 5, decaySeconds: 60 } } });

    await using _ = application;
    shared.state.hold.get = new Promise(() => {});
    await push('cc.polite', { label: 'B' }, {}, 'other');
    await push('cc.polite', { label: 'A1' }, {}, 'other');
    const run = worker.run({ queues: ['limited', 'other'], concurrency: 2, stopWhenEmpty: true, sleep: 0.01 }).then(
      (result) => result,
      (error: unknown) => error as Error,
    );

    await settle();
    // Each job that ends wakes the loop, which starts a look that hangs and is given up after five seconds.
    for (const [ended, next] of [
      ['A1', 'A2'],
      ['A2', 'A3'],
    ] as const) {
      pass(5);
      await settle();
      pass(2);
      await push('cc.polite', { label: next }, {}, 'other');
      gate.release(ended);
      await settle();
    }

    for (let i = 0; i < 2; i++) {
      pass(5);
      await settle();
    }

    pass(2);
    await settle();
    expect(shared.state.reads, 'three looks hang').toBe(3);
    gate.release('A3');
    gate.release('B');
    await settle();
    pass(0.1);
    await settle();
    const error = await run;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/no answer within 5 s/);
  });

  it('with a list, rejects with the error of one queue though another has a used-up window', async () => {
    const { application, driver, shared, worker } = await rig({
      queues: { a: { maxAttempts: 1, decaySeconds: 60 }, b: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    await shared.cache.increment(keyOf('a'), 1, 60);
    shared.state.failReadFor = '"b"';
    await expect(worker.run({ queues: ['a', 'b'], stopWhenEmpty: true, sleep: 0.01 })).rejects.toThrow(
      /Could not read the limit counter of the b queue in the cache: cache read down/,
    );
    expect(driver.entries()).toEqual([]);
  });

  it('with --stop-when-empty and a used-up window rejects with nothing: it waits, then ends empty', async () => {
    const { application, driver, shared, run, pass } = await behindLimit(['default']);

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    const state = { settled: false };
    const running = run().then((result) => {
      state.settled = true;

      return result;
    });

    await settle();
    expect(state.settled).toBe(false);
    pass(60);
    await settle();
    expect(gate.entered, 'three of the four start in the next window').toHaveLength(3);
    pass(60);
    await settle();
    expect(gate.entered).toHaveLength(4);
    pass(60);
    await settle();
    expect(await running).toMatchObject({ reason: 'empty' });
    expect(driver.entries()).toEqual([]);
  });
});

describe('the cache that does not answer', () => {
  it('gives the claim back after five seconds when the count hangs, keeps the queue out, and ignores the late answer', async () => {
    const { application, driver, push, worker, shared, logs, stop, pass } = await rig();

    await using _ = application;
    const late = Promise.withResolvers<unknown>();

    shared.state.hold.increment = late.promise;
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.releases).toEqual([]);
    pass(5);
    await settle();
    expect(gate.entered).toEqual([]);
    expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 1 }]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(String(logs.warn.mock.calls[0]![0])).toContain('no answer within 5 s');
    late.resolve(undefined);
    await settle();
    expect(gate.entered, 'a late answer starts nothing').toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
  });

  it('gives the claim back at once on a stop request while the count hangs, without waiting for the cache', async () => {
    const { application, driver, push, worker, shared, stop } = await rig();

    await using _ = application;
    shared.state.hold.increment = new Promise(() => {});
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, stopTimeout: 2, signal: stop.signal });

    await settle();
    expect(shared.state.increments).toBe(1);
    stop.abort();
    // No time passes: the run ends because the stop request ends the wait for the count.
    expect(await run).toMatchObject({ reason: 'stopped' });
    expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 0 }]);
    expect(attemptsOfWaiting(driver)).toEqual([0]);
    expect(gate.entered).toEqual([]);
  });

  it('gives the claim back for a second on a stop request while the time left of a used-up window is asked', async () => {
    const { application, driver, push, worker, shared, stop } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    shared.state.hold.ttl = new Promise(() => {});
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, stopTimeout: 2, signal: stop.signal });

    await settle();
    expect(driver.releases).toEqual([]);
    stop.abort();
    expect(await run).toMatchObject({ reason: 'stopped' });
    expect(driver.releases).toEqual([{ payload: expect.any(String), refund: true, delaySeconds: 1 }]);
    expect(attemptsOfWaiting(driver)).toEqual([0]);
  });

  it('gives a look up after five seconds, drops its late failure, and warns once', async () => {
    const { application, driver, push, worker, shared, logs, stop, pass } = await rig();

    await using _ = application;
    const late = Promise.withResolvers<unknown>();

    shared.state.hold.get = late.promise;
    shared.state.failRead = true;
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.calls, 'no claim while the look is out').toBe(0);
    pass(5);
    await settle();
    expect(logs.warn).toHaveBeenCalledTimes(1);
    late.resolve(undefined);
    await settle();
    expect(logs.warn, 'the late failure is dropped').toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
  });

  it('gives the whole window as the delay when the time left cannot be asked within five seconds', async () => {
    const { application, driver, push, worker, shared, stop, pass } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    shared.state.hold.ttl = new Promise(() => {});
    vi.advanceTimersByTime(20_000);
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.releases).toEqual([]);
    pass(5);
    await settle();
    expect(driver.releases.map((release) => release.delaySeconds)).toEqual([60]);
    stop.abort();
    await run;
  });

  it('starts the last job of a window at once, without waiting for the time left, and takes no claim from the queue meanwhile', async () => {
    const { application, driver, push, worker, shared, stop } = await rig({
      queues: { default: { maxAttempts: 1, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.hold.ttl = new Promise(() => {});
    await push('cc.hold', free('a'));
    await push('cc.hold', free('b'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['a']);
    expect(driver.releases).toEqual([]);
    expect(driver.calls, 'one claim only: the queue waits for the answer').toBe(1);
    stop.abort();
    await run;
  });

  it('gives one second as the delay when the cache answers without a time left', async () => {
    const { application, driver, push, worker, shared, stop } = await rig();

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.blindRead = true;
    shared.state.noTtl = true;
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.releases.map((release) => release.delaySeconds)).toEqual([1]);
    stop.abort();
    await run;
  });
});

describe('the answers that come late, and a cache that never answers', () => {
  it('drops a late answer that says the counter is full: the queue is claimable after the second of the failed look', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 3, decaySeconds: 60 } },
    });

    await using _ = application;
    const late = Promise.withResolvers<unknown>();

    shared.state.hold.get = late.promise;
    // A counter with a minute left, so a late "full" would shut the queue for that minute.
    await shared.cache.increment(keyOf('limited'), 1, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ queues: ['limited'], sleep: 0.01, signal: stop.signal });

    await settle();
    pass(5);
    await settle();
    // The look is given up and the queue is out for a second. Now the answer comes: full — and is ignored.
    shared.state.readValue = { value: 99 };
    late.resolve(undefined);
    await settle();
    shared.state.readValue = undefined;
    shared.state.hold = {};
    pass(1);
    await settle();
    expect(gate.entered).toEqual(['l0']);
    stop.abort();
    await run;
  });

  it('drops a late failure: it does not keep the queue out any longer', async () => {
    const { application, push, worker, shared, logs, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 3, decaySeconds: 60 } },
    });

    await using _ = application;
    const late = Promise.withResolvers<unknown>();

    shared.state.hold.get = late.promise;
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ queues: ['limited'], sleep: 0.01, signal: stop.signal });

    await settle();
    pass(5);
    await settle();
    pass(0.9);
    await settle();
    shared.state.failRead = true;
    late.resolve(undefined);
    await settle();
    shared.state.failRead = false;
    shared.state.hold = {};
    pass(0.2);
    await settle();
    expect(gate.entered, 'out for the second of the first failure, not for a second after the late one').toEqual(['l0']);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
  });

  it('keeps hanging reads of a cache that never answers to three, and the other queues start at once all the while', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.hold.get = new Promise(() => {});
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    for (let i = 0; i < 12; i++) {
      await push('cc.hold', free(`o${i}`), {}, 'other');
      await settle();
      expect(gate.entered, `other job ${i} started without waiting`).toHaveLength(i + 1);
      pass(5);
    }

    expect(shared.state.reads, 'no new look while three hang').toBe(3);
    expect(gate.entered).not.toContain('l0');
    stop.abort();
    await run;
  });

  it('keeps hanging counts to three: the loop is held five seconds at most three times, then the queue stays out', async () => {
    const { application, driver, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.hold.increment = new Promise(() => {});
    for (let i = 0; i < 6; i++) await push('cc.hold', free(`l${i}`), {}, 'limited');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    for (let i = 0; i < 12; i++) {
      pass(5);
      await settle();
    }

    expect(shared.state.increments).toBe(3);
    expect(driver.releases).toHaveLength(3);
    expect(gate.entered).toEqual([]);
    await push('cc.hold', free('o0'), {}, 'other');
    pass(0.1);
    await settle();
    expect(gate.entered, 'the other queue is not held up').toEqual(['o0']);
    stop.abort();
    await run;
  });

  it('takes the queue again once the hanging reads have ended', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    const answer = Promise.withResolvers<unknown>();

    shared.state.hold.get = answer.promise;
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    for (let i = 0; i < 10; i++) {
      pass(5);
      await settle();
    }

    expect(shared.state.reads).toBe(3);
    expect(gate.entered).toEqual([]);
    shared.state.hold = {};
    answer.resolve(undefined);
    await settle();
    pass(1);
    await settle();
    expect(gate.entered).toEqual(['l0']);
    stop.abort();
    await run;
  });

  it('takes the queue again once the hanging counts have ended', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 9, decaySeconds: 60 } },
    });

    await using _ = application;
    const answer = Promise.withResolvers<unknown>();

    shared.state.hold.increment = answer.promise;
    for (let i = 0; i < 6; i++) await push('cc.hold', free(`l${i}`), {}, 'limited');
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    for (let i = 0; i < 12; i++) {
      pass(5);
      await settle();
    }

    expect(shared.state.increments).toBe(3);
    shared.state.hold = {};
    answer.resolve(undefined);
    await settle();
    pass(2);
    await settle();
    expect(gate.entered.length, 'the queue is claimed from again').toBeGreaterThan(0);
    stop.abort();
    await run;
  });

  it('is held back by a look that hangs for --sleep at most when a push comes to a queue without a limit', async () => {
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
    });

    await using _ = application;
    shared.state.hold.get = new Promise(() => {});
    const run = worker.run({ queues: ['limited', 'other'], sleep: 0.01, signal: stop.signal });

    await settle();
    await push('cc.hold', free('o0'), {}, 'other');
    pass(0.1);
    await settle();
    expect(gate.entered, 'started after the nap, not after the five seconds of the look').toEqual(['o0']);
    stop.abort();
    await run;
  });

  it('keeps a full window shut when a read fails during it, and the worker does not end empty before the window does', async () => {
    const { application, push, worker, shared, pass } = await rig({ queues: { default: { maxAttempts: 3, decaySeconds: 60 } } });

    await using _ = application;
    for (let i = 0; i < 3; i++) await shared.cache.increment(KEY, 1, 60);
    shared.state.hold.ttl = new Promise(() => {});
    await push('cc.hold', free('a'));
    const state = { settled: false };
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true, sleep: 0.01 }).then((result) => {
      state.settled = true;

      return result;
    });

    await settle();
    // The look read a full counter, then could not ask for the time left: it is given up (a failure of a second) and the window is shut for its whole length.
    pass(5);
    await settle();
    pass(2);
    await settle();
    expect(gate.entered).toEqual([]);
    expect(state.settled, 'a used-up window is not empty').toBe(false);
    shared.state.hold = {};
    pass(60);
    await settle();
    expect(gate.entered).toEqual(['a']);
    expect(await run).toMatchObject({ reason: 'empty' });
  });

  it('with --stop-when-empty and no list, sleeps to the end of a window but not past maxTime', async () => {
    const { application, worker, shared } = await rig({ queues: { limited: { maxAttempts: 1, decaySeconds: 3600 } } });

    await using _ = application;
    await shared.cache.increment(keyOf('limited', 3600), 1, 3600);
    const run = worker.run({ stopWhenEmpty: true, sleep: 0.01, maxTime: 5 });

    await settle();
    vi.advanceTimersByTime(5000);
    expect(await run).toMatchObject({ reason: 'max-time' });
  });

  it('counts nothing for a claim that comes back after a stop request', async () => {
    const driver = new ProbeDriver();

    driver.holdOn = 1;
    const { application, push, worker, shared, stop } = await rig({ driver });

    await using _ = application;
    await push('cc.hold', free('a'));
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await driver.claimed(1);
    await settle();
    stop.abort();
    driver.hold.resolve();
    await run;
    await settle();
    expect(shared.state.increments, 'no count for a start that never happens').toBe(0);
    expect(gate.entered).toEqual([]);
    expect(driver.releases).toHaveLength(1);
    expect(attemptsOfWaiting(driver)).toEqual([0]);
  });
});

describe('--block with a limit in the way', () => {
  class WaitingDriver extends ProbeDriver {
    readonly waits: (readonly string[] | undefined)[] = [];
    readonly seconds: number[] = [];
    async wait(
      queues: readonly string[] | undefined,
      options: { readonly seconds: number; readonly signal: AbortSignal },
    ): Promise<void> {
      this.waits.push(queues);
      this.seconds.push(options.seconds);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.seconds * 1000);

        options.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }

  const limited = { limited: { maxAttempts: 1, decaySeconds: 60 } };

  it('waits only on the queues that are open', async () => {
    const driver = new WaitingDriver();
    const { application, worker, shared, stop } = await rig({ queues: limited, driver });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    const run = worker.run({ queues: ['limited', 'other'], block: 5, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.waits).toEqual([['other']]);
    stop.abort();
    await run;
  });

  it('does not wait at all when every queue is out, and does not spin', async () => {
    const driver = new WaitingDriver();
    const { application, worker, shared, stop, pass } = await rig({ queues: limited, driver });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    const run = worker.run({ queues: ['limited'], block: 5, sleep: 0, signal: stop.signal });

    await settle();
    pass(30);
    await settle();
    expect(driver.waits).toEqual([]);
    expect(driver.calls).toBe(0);
    stop.abort();
    await run;
  });

  it('with * waits on the queues the driver lists, less the ones that are out; with none left it sleeps at most --block, not a window', async () => {
    const driver = new WaitingDriver();
    const { application, push, worker, shared, stop, pass } = await rig({ queues: limited, driver });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ block: 5, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.waits, 'the only queue there is is out').toEqual([]);
    // A queue that is new under `*` is claimed within `--block` seconds, not after the window.
    await push('cc.hold', free('n0'), {}, 'new');
    pass(5);
    await settle();
    expect(gate.entered).toEqual(['n0']);
    // Now `new` is listed and open: the wait names it, and not `limited`.
    expect(driver.waits.every((queues) => queues !== undefined && !queues.includes('limited'))).toBe(true);
    stop.abort();
    await run;
  });

  it.each([
    ['a list', ['limited', 'other']],
    ['no list', undefined],
  ])(
    'with %s waits no longer than the window of a queue that is out, and takes its job when the window is over',
    async (_name, queues) => {
      const driver = new WaitingDriver();
      const { application, push, worker, shared, stop, pass } = await rig({
        queues: { limited: { maxAttempts: 1, decaySeconds: 1 } },
        driver,
      });

      await using _ = application;
      await shared.cache.increment(keyOf('limited', 1), 1, 1);
      await push('cc.hold', free('l0'), {}, 'limited');
      // `other` is known to the driver, but holds nothing that is due.
      await driver.push('other', '{}', 3600);
      const run = worker.run({ ...(queues ? { queues } : {}), block: 300, sleep: 0.01, signal: stop.signal });

      await settle();
      expect(driver.seconds.length).toBeGreaterThan(0);
      expect(
        driver.seconds.every((seconds) => seconds <= 1),
        'the wait ends with the window, not with --block',
      ).toBe(true);
      pass(1.1);
      await settle();
      expect(gate.entered).toEqual(['l0']);
      stop.abort();
      await run;
    },
  );

  it('waits at least 50 ms when the window of a queue that is out is about to end', async () => {
    const driver = new WaitingDriver();
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 1, decaySeconds: 1 } },
      driver,
    });

    await using _ = application;
    await shared.cache.increment(keyOf('limited', 1), 1, 1);
    await push('cc.polite', { label: 'h' }, {}, 'other');
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ queues: ['limited', 'other'], concurrency: 2, block: 300, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(gate.entered).toEqual(['h']);
    // Ten milliseconds of the window are left when the end of the running job wakes the loop.
    pass(0.99);
    gate.release('h');
    await settle();
    expect(driver.seconds.length).toBeGreaterThan(1);
    expect(Math.min(...driver.seconds), 'no wait of 0, which would loop').toBeGreaterThanOrEqual(0.05);
    pass(0.1);
    await settle();
    expect(gate.entered).toEqual(['h', 'l0']);
    stop.abort();
    await run;
  });

  it('waits no longer than the second a failed look keeps a queue out', async () => {
    const driver = new WaitingDriver();
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 5, decaySeconds: 60 } },
      driver,
    });

    await using _ = application;
    shared.state.failRead = true;
    await push('cc.hold', free('l0'), {}, 'limited');
    await driver.push('other', '{}', 3600);
    const run = worker.run({ queues: ['limited', 'other'], block: 300, sleep: 0.01, signal: stop.signal });

    await settle();
    shared.state.failRead = false;
    expect(driver.seconds.length).toBeGreaterThan(0);
    expect(driver.seconds.every((seconds) => seconds <= 1)).toBe(true);
    pass(1.1);
    await settle();
    expect(gate.entered).toEqual(['l0']);
    stop.abort();
    await run;
  });

  it('sleeps no longer than the window either when no queue is left to wait on', async () => {
    const driver = new WaitingDriver();
    const { application, push, worker, shared, stop, pass } = await rig({
      queues: { limited: { maxAttempts: 1, decaySeconds: 1 } },
      driver,
    });

    await using _ = application;
    await shared.cache.increment(keyOf('limited', 1), 1, 1);
    await push('cc.hold', free('l0'), {}, 'limited');
    const run = worker.run({ block: 300, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.waits, 'the only queue there is is out: no wait, a sleep').toEqual([]);
    pass(1.1);
    await settle();
    expect(gate.entered).toEqual(['l0']);
    stop.abort();
    await run;
  });

  it('waits on every queue, as before, when no limit is in the way', async () => {
    const driver = new WaitingDriver();
    const { application, worker, stop } = await rig({ queues: { limited: { maxAttempts: 5, decaySeconds: 60 } }, driver });

    await using _ = application;
    const run = worker.run({ block: 5, sleep: 0.01, signal: stop.signal });

    await settle();
    expect(driver.waits).toEqual([undefined]);
    stop.abort();
    await run;
  });

  it('stops waiting for a listing that hangs when the worker is stopped, and after five seconds warns once and sleeps instead', async () => {
    const driver = new WaitingDriver();

    driver.hangingQueues = true;
    const { application, worker, shared, logs, stop, pass } = await rig({ queues: limited, driver });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    const run = worker.run({ block: 5, sleep: 0.01, signal: stop.signal });

    await settle();
    pass(5);
    await settle();
    expect(logs.warn.mock.calls.filter(([line]) => String(line).includes('no answer within 5 s'))).toHaveLength(1);
    pass(3);
    await settle();
    expect(logs.warn.mock.calls.filter(([line]) => String(line).includes('no answer within 5 s'))).toHaveLength(1);
    expect(driver.waits).toEqual([]);
    // Stopped while the next listing hangs: the run ends without any time passing.
    stop.abort();
    expect(await run).toMatchObject({ reason: 'stopped' });
  });

  it('sleeps instead, and says so once, when the driver cannot list its queues', async () => {
    const driver = new WaitingDriver();
    const { application, worker, shared, logs, stop, pass } = await rig({ queues: limited, driver });

    await using _ = application;
    await shared.cache.increment(keyOf('limited'), 1, 60);
    vi.spyOn(driver, 'queues').mockRejectedValue(new Error('driver down'));
    const run = worker.run({ block: 5, sleep: 0, signal: stop.signal });

    await settle();
    for (let i = 0; i < 4; i++) {
      pass(1);
      await settle();
    }

    expect(driver.waits).toEqual([]);
    expect(logs.warn.mock.calls.filter(([line]) => String(line).includes('driver down'))).toHaveLength(1);
    stop.abort();
    await run;
  });
});

describe('QueueConnections.limit() registration', () => {
  /** An app with the queue and, when asked, the cache — the jobs of the fixtures. */
  async function realApp(
    cache: boolean,
    before: readonly unknown[] = [],
    env: Record<string, string> = {},
  ): Promise<Application> {
    vi.useRealTimers();
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-limits-'),
        discover: false,
        providers: [
          DatabaseServiceProvider,
          EncryptionServiceProvider,
          ...(cache ? [CacheServiceProvider] : []),
          ...before,
          QueueServiceProvider,
        ] as never,
        modules: [{ name: 'test', jobs: [HoldJob] as never }],
      },
      {
        env: {
          DB_MANAGED: 'false',
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          APP_KEY: 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=',
          NODE_ENV: 'test',
          CACHE_DRIVER: 'memory',
          ...env,
        },
        override: (container) => void container.instance(Logger, silent),
      },
    );

    await migrate(application.container.make(Connections));

    return application;
  }

  const runOf = (application: Application) =>
    application.container
      .make(QueueConnections)
      .worker('database', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });

  it('starts only the limit of jobs on a real connection and keeps the count under its key', async () => {
    const application = await realApp(true);

    await using _ = application;
    const connections = application.container.make(QueueConnections);

    expect(connections.limit('default', Limit.perMinute(2))).toBe(connections);
    const queue = application.container.make(Queue);

    for (let i = 0; i < 4; i++) await queue.dispatch(HoldJob, free(`r${i}`));
    const stop = new AbortController();
    const run = connections.worker('database', 10).run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await gate.reached(2);
    await settle(200);
    expect(gate.entered).toHaveLength(2);
    expect(await application.container.make(Cache).get(`queue:limit:["database","default",60]`)).toBe(2);
    stop.abort();
    expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
  });

  it('refuses a second limit for the same connection and queue, an unknown connection, sync, and a queue that is no name — each a Q4', async () => {
    const application = await realApp(true);

    await using _ = application;
    const connections = application.container.make(QueueConnections);

    connections.limit('default', Limit.perMinute(1));
    expect(() => connections.limit('default', Limit.perMinute(5))).toThrow(
      /\[marmeon:Q4\].*"default" queue of the database connection has a limit already/,
    );
    expect(() => connections.limit('default', Limit.perMinute(5), { connection: 'nowhere' })).toThrow(
      /\[marmeon:Q4\].*"nowhere" is not configured/,
    );
    expect(() => connections.limit('default', Limit.perMinute(5), { connection: 'sync' })).toThrow(/\[marmeon:Q4\].*sync/);
    expect(() => connections.limit('*', Limit.perMinute(5))).toThrow(/\[marmeon:Q4\]/);
    expect(() => connections.limit('', Limit.perMinute(5))).toThrow(/\[marmeon:Q4\]/);
    expect(() => connections.limit(5 as never, Limit.perMinute(5))).toThrow(/\[marmeon:Q4\].*number/);
  });

  it('rejects run() with a Q4 when the app has no cache provider, before any claim', async () => {
    const application = await realApp(false);

    await using _ = application;
    application.container.make(QueueConnections).limit('default', Limit.perMinute(1));
    await application.container.make(Queue).dispatch(HoldJob, free('a'));
    const error = await runOf(application).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(QueueSetupError);
    expect((error as Error).message).toMatch(
      /\[marmeon:Q4\] A queue limit \(QueueConnections\.limit\(\)\) keeps its counter in the app's cache.*CacheServiceProvider/,
    );
    expect(gate.entered).toEqual([]);
  });

  const bad: [string, unknown, RegExp][] = [
    [
      'a plain object that looks like a limit',
      { maxAttempts: 5, decaySeconds: 60, key: '' },
      /needs a Limit of @marmeon\/cache \(`Limit\.perMinute\(10\)`\), not an object\./,
    ],
    [
      'a Limit changed to fewer than one start',
      Object.assign(Limit.perMinute(5), { maxAttempts: 0.5 }),
      /whose numbers were changed into ones it could not have been made with/,
    ],
    ['a key', Limit.perMinute(5).by('x'), /takes no key.*rateLimited\(\)/],
    ['a window past the longest delay', Limit.perDay(1, 3e7), /a window is at most/],
    [
      'a Limit changed afterwards',
      Object.assign(Limit.perMinute(5), { decaySeconds: 0 }),
      /whose numbers were changed into ones it could not have been made with/,
    ],
    [
      'a Limit changed to Infinity',
      Object.assign(Limit.perMinute(5), { maxAttempts: Number.POSITIVE_INFINITY }),
      /whose numbers were changed into ones it could not have been made with/,
    ],
    ['a list with one limit', [Limit.perMinute(5)], /not a list\./],
    ['a list with Limit.none()', [Limit.none()], /not a list\./],
    ['a list of two limits', [Limit.perMinute(1), Limit.perHour(5)], /not a list\./],
    ['an empty list', [], /not a list\./],
    ['a list in a list', [[Limit.perMinute(5)]], /not a list\./],
  ];

  it.each(bad)('throws a Q4 from limit() itself for %s', async (_name, value, message) => {
    const application = await realApp(true);

    await using _app = application;
    const connections = application.container.make(QueueConnections);

    expect(() => connections.limit('default', value as Limit)).toThrow(message);
    expect(() => connections.limit('default', value as Limit)).toThrow('[marmeon:Q4]');
    // Nothing was kept: a good limit for the same queue is no second one.
    expect(connections.limit('default', Limit.perMinute(5))).toBe(connections);
  });

  /** Registers its limit in `boot()` before the queue's provider has booted, as a provider listed before it may. */
  function earlyProvider(value: unknown) {
    return class EarlyLimitProvider {
      boot(application: Application): void {
        application.container.make(QueueConnections).limit('default', value as Limit);
      }
    };
  }

  it.each(bad)("judges %s when a worker runs, for a provider that boots before the queue's", async (_name, value, message) => {
    const application = await realApp(true, [earlyProvider(value)]);

    await using _app = application;
    await expect(runOf(application)).rejects.toThrow(message);
    await expect(runOf(application)).rejects.toThrow('[marmeon:Q4]');
  });

  it.each([null, 'mail', 5, [], { connection: 5 }, { connection: '' }, { conection: 'x' }])(
    'refuses the options %j with a Q4, not a TypeError, and keeps nothing',
    async (options) => {
      const application = await realApp(true);

      await using _ = application;
      const connections = application.container.make(QueueConnections);
      let error: unknown;

      try {
        connections.limit('mail', Limit.perMinute(1), options as never);
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(QueueSetupError);
      expect((error as Error).message).toContain('[marmeon:Q4]');
      expect(
        connections.limit('mail', Limit.perMinute(1), { connection: undefined }),
        'the refused call left no limit behind',
      ).toBe(connections);
      expect(() => connections.limit('mail', Limit.perMinute(1))).toThrow('has a limit already');
    },
  );

  it('takes Limit.none() of a provider that boots first as the limit of its queue: a second one is refused', async () => {
    await expect(realApp(true, [earlyProvider(Limit.none()), earlyProvider(Limit.none())])).rejects.toThrow(
      /\[marmeon:Q4\].*has a limit already/,
    );
  });

  it('applies a limit of the database connection to its worker when the default connection is sync, and keeps a later limit from a worker built before it', async () => {
    const application = await realApp(true, [], { QUEUE_DRIVER: 'sync' });

    await using _ = application;
    const connections = application.container.make(QueueConnections);
    const queue = application.container.make(Queue);
    const cache = application.container.make(Cache);

    expect(connections.default).toBe('sync');
    // A limit of another connection does not reach the database worker; one of the database connection does, though the default is sync.
    connections.limit('a', Limit.perMinute(1), { connection: 'redis' });
    connections.limit('a', Limit.perMinute(1), { connection: 'database' });
    for (let i = 0; i < 3; i++) await queue.dispatch(HoldJob, free(`a${i}`), { connection: 'database', queue: 'a' });
    const worker = connections.worker('database', 10);

    // Registered after the worker was built: it is not the worker's limit.
    connections.limit('b', Limit.perMinute(1), { connection: 'database' });
    for (let i = 0; i < 3; i++) await queue.dispatch(HoldJob, free(`b${i}`), { connection: 'database', queue: 'b' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['a', 'b'], sleep: 0.01, signal: stop.signal });

    await gate.reached(4);
    await settle(200);
    expect(
      gate.entered.filter((label) => label.startsWith('a')),
      'a is limited to one start',
    ).toHaveLength(1);
    expect(
      gate.entered.filter((label) => label.startsWith('b')),
      'b is not known to this worker',
    ).toHaveLength(3);
    expect(await cache.get('queue:limit:["database","a",60]')).toBe(1);
    expect(await cache.get('queue:limit:["redis","a",60]')).toBeUndefined();
    expect(await cache.get('queue:limit:["database","b",60]')).toBeUndefined();
    stop.abort();
    await run;
  });

  it('takes Limit.none() as no limit: no counter, and no error when it comes twice or next to a real limit', async () => {
    const application = await realApp(true);

    await using _ = application;
    const connections = application.container.make(QueueConnections);

    connections.limit('default', Limit.none());
    connections.limit('default', Limit.none());
    await application.container.make(Queue).dispatch(HoldJob, free('a'));
    expect(await runOf(application)).toMatchObject({ processed: 1, reason: 'empty' });
    expect(gate.entered).toEqual(['a']);
    expect(await application.container.make(Cache).get('queue:limit:["database","default",0]')).toBeUndefined();
    // A real limit after the none ones is the one limit of the queue, and none before or after it changes nothing.
    connections.limit('default', Limit.perMinute(2));
    connections.limit('default', Limit.none());
    expect(() => connections.limit('default', Limit.perMinute(3))).toThrow('has a limit already');
    connections.limit('other', Limit.perMinute(2));
    expect(() => connections.limit('other', Limit.perMinute(2))).toThrow('has a limit already');
    connections.limit('other', Limit.none());
  });

  it('keeps the limits of each connection to its own workers, and a worker built before a limit is not limited by it', async () => {
    const application = await realApp(true);

    await using _ = application;
    const connections = application.container.make(QueueConnections);
    const queue = application.container.make(Queue);
    const cache = application.container.make(Cache);
    const earlier = connections.worker('database', 10);

    // A limit on the other connection never reaches the database worker.
    connections.limit('default', Limit.perMinute(1), { connection: 'redis' });
    for (let i = 0; i < 3; i++) await queue.dispatch(HoldJob, free(`a${i}`));
    expect(await connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 3,
      reason: 'empty',
    });
    expect(await cache.get('queue:limit:["redis","default",60]')).toBeUndefined();
    connections.limit('default', Limit.perMinute(1));
    for (let i = 0; i < 3; i++) await queue.dispatch(HoldJob, free(`b${i}`));
    // The worker built before the limit does not know it.
    expect(await earlier.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 3, reason: 'empty' });
    expect(await cache.get('queue:limit:["database","default",60]')).toBeUndefined();
    // A worker built after it counts under the key of its own connection.
    for (let i = 0; i < 3; i++) await queue.dispatch(HoldJob, free(`c${i}`));
    const stop = new AbortController();
    const run = connections.worker('database', 10).run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await gate.reached(7);
    await settle(200);
    expect(gate.entered).toHaveLength(7);
    expect(await cache.get('queue:limit:["database","default",60]')).toBe(1);
    stop.abort();
    await run;
  });
});
