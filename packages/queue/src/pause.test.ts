import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { Clock, createApplication, Logger, type Logger as LoggerType } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { app, gate, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import { silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { QueueFake } from './fake.ts';
import type { QueueWaitOptions } from './driver.ts';
import { QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { QueueError } from './registry.ts';
import { MAX_PAUSED, PAUSE_LOCK, PAUSED_KEY, type WorkerDependencies } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = PAUSED_KEY('memory');

/** What the signal job saw when it ended. */
const outcomes: { label: string; aborted: boolean }[] = [];

/** Waits for its latch and says whether `job.signal` was aborted when it ended. */
class SignalJob {
  static readonly job = 'ps.signal';
  static readonly schema = v.object({ label: v.string() });

  async handle({ label }: JobPayload<typeof SignalJob>, job: JobContext): Promise<void> {
    gate.enter(label);
    try {
      await gate.latch(label).promise;
      outcomes.push({ label, aborted: job.signal.aborted });
    } finally {
      gate.running--;
    }
  }
}

/** A driver that can wait: a call lasts until its signal aborts. */
class WaitingDriver extends ProbeDriver {
  readonly waits: { queues: readonly string[] | undefined }[] = [];
  async wait(queues: readonly string[] | undefined, { signal }: QueueWaitOptions): Promise<void> {
    this.waits.push({ queues });
    await new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
  }
}

/** A cache of one process: the paused queues a test sets, reads it counts, a read that fails or waits for the test. */
function fakeCache() {
  const values = new Map<string, unknown>();
  const state = { reads: 0, failing: false, hold: undefined as PromiseWithResolvers<void> | undefined };
  const cache = {
    async get(key: string) {
      state.reads++;
      await state.hold?.promise;
      if (state.failing) throw new Error('cache down');

      return values.get(key);
    },
  } as unknown as Cache;

  return { values, state, source: async () => cache };
}

function spyLogger() {
  const warn = vi.fn();
  const info = vi.fn();
  const logger: LoggerType = { debug() {}, info, warn, error() {}, child: () => logger };

  return { logger, warn, info };
}

async function workerWith(
  options: { cache?: ReturnType<typeof fakeCache>; driver?: ProbeDriver; limits?: WorkerDependencies['limits'] } = {},
) {
  const application = await app([SignalJob]);
  const fake = options.cache ?? fakeCache();
  const logs = spyLogger();
  const driver = options.driver ?? new ProbeDriver();
  const { worker, push } = setup(application, driver, {
    logger: logs.logger,
    cache: fake.source,
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const pushTo = (queue: string, label: string) => push('ps.signal', { label }, {}, queue);

  return { application, fake, logs, driver, worker, push, pushTo };
}

describe('a worker and the paused queues', () => {
  // The worker looks at the cache about once a second of `performance.now()`: the tests move that clock instead of waiting for it.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    outcomes.length = 0;
  });

  afterEach(() => {
    gate.reset();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const until = (check: () => unknown) =>
    vi.waitFor(
      () => {
        vi.advanceTimersByTime(1000);
        expect(check()).toBeTruthy();
      },
      { timeout: 10_000 },
    );
  const sawPausedNone = (info: ReturnType<typeof vi.fn>) =>
    vi.waitFor(() => expect(info.mock.calls.some(([line]) => String(line).includes('No queue of memory is paused'))).toBe(true));
  /** Lets promises run, without moving the fake clock (`vi.waitFor` does), until `check` holds. */
  const soon = async (check: () => boolean) => {
    for (let turn = 0; turn < 200 && !check(); turn++) await settle();
    expect(check()).toBe(true);
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const sawPaused = (info: ReturnType<typeof vi.fn>, text: string) =>
    until(() => info.mock.calls.some(([line]) => String(line).includes(text)));

  it('claims no job of a paused queue and takes the others, with a named list and with every queue', async () => {
    for (const queues of [['mail', 'default'], undefined]) {
      gate.reset();
      const { application, fake, driver, worker, pushTo } = await workerWith();

      await using _application = application;
      fake.values.set(KEY, ['mail']);
      gate.releaseAll();
      await pushTo('mail', 'm');
      await pushTo('default', 'd');
      const result = await worker.run({ ...(queues ? { queues } : {}), stopWhenEmpty: true, sleep: 0.01 });

      expect(result, 'a queue that is paused counts as empty').toMatchObject({ processed: 1, reason: 'empty' });
      expect(gate.entered).toEqual(['d']);
      expect(driver.entries().map((entry) => entry.payload)).toEqual([expect.stringContaining('"label":"m"')]);
    }
  });

  it('claims the jobs of a queue again within a look at the cache once it is resumed', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, ['default']);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "default".');
    await pushTo('default', 'a');
    vi.advanceTimersByTime(3000);
    await settle();
    expect(gate.entered, 'paused: nothing is claimed').toEqual([]);
    fake.values.set(KEY, []);
    gate.releaseAll();
    // One look at the cache is due after a second: no more time than that.
    vi.advanceTimersByTime(1100);
    await soon(() => gate.entered.length === 1);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
  });

  it('ends a long nap when a queue is resumed, whatever --sleep says', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    gate.releaseAll();
    fake.values.set(KEY, ['default']);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 3600, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "default".');
    await pushTo('default', 'a');
    fake.values.set(KEY, []);
    vi.advanceTimersByTime(1100);
    await soon(() => gate.entered.length === 1);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1 });
  });

  it('lets a running job end normally after its queue was paused, never aborting job.signal', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    await pushTo('default', 'a');
    await pushTo('default', 'b');
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, concurrency: 2, stopTimeout: 0.05, signal: stop.signal });

    await vi.waitFor(() => expect(gate.entered.length).toBe(2));
    fake.values.set(KEY, ['default']);
    await sawPaused(logs.info, 'Paused queues of memory: "default".');
    await pushTo('default', 'late');
    // Far past the stop timeout: a worker that treated the pause as a stop request has aborted the signal by now.
    vi.advanceTimersByTime(10_000);
    gate.release('a');
    gate.release('b');
    await until(() => outcomes.length === 2);
    expect(outcomes.map((outcome) => outcome.aborted)).toEqual([false, false]);
    await settle();
    expect(gate.entered, 'the job pushed after the pause is not claimed').toEqual(['a', 'b']);
    stop.abort();
    expect(await run).toMatchObject({ processed: 2, released: 0, reason: 'stopped' });
  });

  it('claims nothing before the first look at the paused queues has answered, so a pause set before the start holds', async () => {
    const { application, fake, driver, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, ['default']);
    fake.state.hold = Promise.withResolvers<void>();
    await pushTo('default', 'a');
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, stopWhenEmpty: true, signal: stop.signal });

    // Not `vi.waitFor`: with fake timers it moves the clock, and these tests count milliseconds.
    await settle();
    expect(fake.state.reads).toBe(1);
    vi.advanceTimersByTime(4999);
    await settle();
    expect(driver.calls, 'no claim while the first look is out').toBe(0);
    fake.state.hold.resolve();
    expect(await run).toMatchObject({ processed: 0, reason: 'empty' });
    expect(driver.calls, 'and none after it: the queue is paused').toBe(0);
    expect(driver.entries()).toHaveLength(1);
  });

  it('waits at most five seconds for the first look, then claims: a cache that never answers does not stop the worker for good', async () => {
    const { application, fake, driver, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.state.hold = Promise.withResolvers<void>();
    gate.releaseAll();
    await pushTo('default', 'a');
    const run = worker.run({ queues: ['default'], sleep: 0.01, stopWhenEmpty: true });

    // Not `vi.waitFor`: with fake timers it moves the clock, and these tests count milliseconds.
    await settle();
    expect(fake.state.reads).toBe(1);
    vi.advanceTimersByTime(4999);
    await settle();
    expect(driver.calls, 'still waiting for the first look after 4999 ms').toBe(0);
    vi.advanceTimersByTime(2);
    await soon(() => driver.calls > 0);
    expect(await run).toMatchObject({ processed: 1, reason: 'empty' });
  });

  it('keeps the queues paused that it last read when the cache fails later, with one warning', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, ['default']);
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "default".');
    fake.state.failing = true;
    const reads = fake.state.reads;

    await pushTo('default', 'a');
    await until(() => fake.state.reads >= reads + 4);
    expect(gate.entered, 'the last known state holds').toEqual([]);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not read ${KEY} from the cache: cache down`));
    stop.abort();
    expect(await run).toMatchObject({ processed: 0, reason: 'stopped' });
  });

  it('works when the cache cannot be read from the start: nothing counts as paused, one warning', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.state.failing = true;
    fake.values.set(KEY, ['default']);
    gate.releaseAll();
    await pushTo('default', 'a');
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await until(() => gate.entered.length === 1 && fake.state.reads >= 4);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not read ${KEY}`));
  });

  it('counts a value that is no list of queue names as none, with a warning', async () => {
    for (const value of ['default', [1], { default: true }, [''], Array.from({ length: MAX_PAUSED + 1 }, (_, i) => `q${i}`)]) {
      gate.reset();
      const { application, fake, logs, worker, pushTo } = await workerWith();

      await using _application = application;
      fake.values.set(KEY, value);
      gate.releaseAll();
      await pushTo('default', 'a');
      expect(await worker.run({ queues: ['default'], sleep: 0.01, stopWhenEmpty: true })).toMatchObject({
        processed: 1,
        reason: 'empty',
      });
      expect(logs.warn).toHaveBeenCalledTimes(1);
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`no list of at most ${MAX_PAUSED} queue names at ${KEY}`));
    }
  });

  it('warns about a value that is no list once while it stays, and again when it comes back', async () => {
    const { application, fake, logs, worker } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, 'default');
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.01, signal: stop.signal });

    await until(() => fake.state.reads >= 4);
    expect(logs.warn, 'one warning over several reads').toHaveBeenCalledTimes(1);
    fake.values.set(KEY, ['mail']);
    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    fake.values.set(KEY, [1]);
    const reads = fake.state.reads;

    await until(() => fake.state.reads >= reads + 3);
    expect(logs.warn, 'a second warning once the value is no list again').toHaveBeenCalledTimes(2);
    stop.abort();
    await run;
  });

  it('ends with "empty" when every job that is left is on a paused queue', async () => {
    const { application, fake, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, ['default', 'mail']);
    await pushTo('default', 'a');
    await pushTo('mail', 'b');
    for (const queues of [['default'], ['default', 'mail'], undefined]) {
      expect(await worker.run({ ...(queues ? { queues } : {}), stopWhenEmpty: true, sleep: 0.01 })).toMatchObject({
        processed: 0,
        reason: 'empty',
      });
    }

    expect(gate.entered).toEqual([]);
  });

  it('ends with "empty" when the paused queue has a limit, whether its window is used up or its counter cannot be read', async () => {
    const reads = { 'used up': async () => 3, failing: async () => Promise.reject(new Error('cache read down')) };

    for (const [what, read] of Object.entries(reads)) {
      gate.reset();
      // The limit's own cache: 3 of 3 starts used for another 60 seconds, or a read that fails.
      const cache = { get: read, increment: async () => 4, ttlSeconds: async () => 60 } as unknown as Cache;
      const limits = async () => ({ queues: new Map([['default', { maxAttempts: 3, decaySeconds: 60 }]]), cache });
      const { application, fake, worker, pushTo } = await workerWith({ limits });

      await using _application = application;
      fake.values.set(KEY, ['default']);
      await pushTo('default', 'a');
      // The clock does not move: a worker that waited for the window would never end.
      expect(await worker.run({ queues: ['default'], stopWhenEmpty: true, sleep: 0.01 }), what).toMatchObject({
        processed: 0,
        reason: 'empty',
      });
      expect(gate.entered).toEqual([]);
    }
  });

  it('with stopWhenEmpty, claims a resumed queue at once while it waits for the window of another one', async () => {
    let count = 0;
    // The limit's own cache: one start per 60 seconds on the limited queue.
    const cache = { get: async () => count, increment: async () => ++count, ttlSeconds: async () => 60 } as unknown as Cache;
    const limits = async () => ({ queues: new Map([['limited', { maxAttempts: 1, decaySeconds: 60 }]]), cache });
    const { application, fake, logs, worker, pushTo } = await workerWith({ limits });

    await using _application = application;
    fake.values.set(KEY, ['mail']);
    gate.releaseAll();
    await pushTo('limited', 'l0');
    await pushTo('limited', 'l1');
    await pushTo('mail', 'm');
    const stop = new AbortController();
    const run = worker.run({ queues: ['limited', 'mail'], stopWhenEmpty: true, sleep: 0.01, signal: stop.signal });

    await soon(() => gate.entered.length === 1 && gate.running === 0);
    fake.values.set(KEY, []);
    // Two seconds of the 60-second window: the worker reads the resume about once a second.
    for (let second = 0; second < 2; second++) {
      vi.advanceTimersByTime(1000);
      await settle();
    }

    await soon(() => logs.info.mock.calls.some(([line]) => String(line).includes('No queue of memory is paused')));
    await soon(() => gate.entered.includes('m'));
    expect(gate.entered, 'the resumed queue before the end of the window').toEqual(['l0', 'm']);
    stop.abort();
    expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
  });

  it('with stopWhenEmpty and another queue open, claims a resumed queue at once while a window is used up', async () => {
    for (const queues of [undefined, ['limited', 'mail', 'other']]) {
      gate.reset();
      let count = 0;
      const cache = { get: async () => count, increment: async () => ++count, ttlSeconds: async () => 60 } as unknown as Cache;
      const limits = async () => ({ queues: new Map([['limited', { maxAttempts: 1, decaySeconds: 60 }]]), cache });
      const { application, fake, logs, worker, pushTo } = await workerWith({ limits });

      await using _application = application;
      fake.values.set(KEY, ['mail']);
      gate.releaseAll();
      await pushTo('limited', 'l0');
      await pushTo('limited', 'l1');
      await pushTo('mail', 'm');
      const stop = new AbortController();
      const run = worker.run({ ...(queues ? { queues } : {}), stopWhenEmpty: true, sleep: 0.01, signal: stop.signal });

      await soon(() => gate.entered.length === 1 && gate.running === 0);
      fake.values.set(KEY, []);
      for (let second = 0; second < 2; second++) {
        vi.advanceTimersByTime(1000);
        await settle();
      }

      await soon(() => logs.info.mock.calls.some(([line]) => String(line).includes('No queue of memory is paused')));
      await soon(() => gate.entered.includes('m'));
      expect(
        gate.entered,
        `${queues ? 'a list with an open queue' : 'every queue'}: the resumed queue before the end of the window`,
      ).toEqual(['l0', 'm']);
      stop.abort();
      await run;
    }
  });

  it('does not spin when the paused queues change while every queue it may take is out', async () => {
    let count = 0;
    const cache = { get: async () => count, increment: async () => ++count, ttlSeconds: async () => 60 } as unknown as Cache;
    const limits = async () => ({ queues: new Map([['limited', { maxAttempts: 1, decaySeconds: 60 }]]), cache });
    const { application, fake, logs, driver, worker, pushTo } = await workerWith({ limits });

    await using _application = application;
    fake.values.set(KEY, ['mail']);
    gate.releaseAll();
    await pushTo('limited', 'l0');
    await pushTo('limited', 'l1');
    await pushTo('mail', 'm');
    const stop = new AbortController();
    const run = worker.run({ queues: ['limited', 'mail'], stopWhenEmpty: true, sleep: 0, signal: stop.signal });

    await soon(() => gate.entered.length === 1 && gate.running === 0);
    const reserve = vi.spyOn(driver, 'reserve');
    // A spin would turn on microtasks and never let the test run again: the clock throws instead once it is asked far more often than naps ask it.
    const now = performance.now.bind(performance);
    let asked = 0;

    vi.spyOn(performance, 'now').mockImplementation(() => {
      if (++asked > 10_000) throw new Error('the worker spins');

      return now();
    });
    // A change that leaves `mail` paused: the worker stays out of both queues.
    fake.values.set(KEY, ['mail', 'x']);
    for (let second = 0; second < 3; second++) {
      vi.advanceTimersByTime(1000);
      await settle();
    }

    await soon(() => logs.info.mock.calls.some(([line]) => String(line).includes('Paused queues of memory: "mail", "x".')));
    expect(reserve, 'no claim while every queue is out').not.toHaveBeenCalled();
    expect(gate.entered).toEqual(['l0']);
    stop.abort();
    expect(await run).toMatchObject({ processed: 1, reason: 'stopped' });
  });

  describe('with block', () => {
    it('waits for a push only on the queues that are not paused', async () => {
      const driver = new WaitingDriver();
      const { application, fake, worker, pushTo } = await workerWith({ driver });

      await using _application = application;
      fake.values.set(KEY, ['mail']);
      await pushTo('mail', 'm');
      // A queue that holds a job for later: the driver knows it, and nothing is ready.
      await driver.push('other', '{}', 3600);
      const stop = new AbortController();
      const named = worker.run({ queues: ['default', 'mail'], block: 30, sleep: 0.01, signal: stop.signal });

      await vi.waitFor(() => expect(driver.waits.length).toBe(1));
      expect(driver.waits[0]!.queues, 'a paused queue is not waited for').toEqual(['default']);
      stop.abort();
      await named;
      const again = new AbortController();
      const every = worker.run({ block: 30, sleep: 0.01, signal: again.signal });

      await vi.waitFor(() => expect(driver.waits.length).toBe(2));
      expect(driver.waits[1]!.queues, 'every queue the driver knows, but the paused one').toEqual(['other']);
      again.abort();
      await every;
    });

    it('does not wait when nothing but paused queues is left: the round naps, and a resume ends the nap', async () => {
      class CountingDriver extends WaitingDriver {
        any = 0;
        override async reserveAny(except?: readonly string[]) {
          this.any++;

          return super.reserveAny(except);
        }
      }
      const driver = new CountingDriver();
      const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

      await using _application = application;
      fake.values.set(KEY, ['mail']);
      gate.releaseAll();
      await pushTo('mail', 'm');
      const stop = new AbortController();
      const run = worker.run({ block: 30, sleep: 3600, signal: stop.signal });

      await sawPaused(logs.info, 'Paused queues of memory: "mail".');
      const claims = driver.any;

      for (let second = 0; second < 5; second++) {
        vi.advanceTimersByTime(1000);
        await settle();
      }

      // A wait that ended at once would claim again and again; a nap claims once.
      expect(driver.any - claims, 'no round after round').toBeLessThanOrEqual(2);
      expect(driver.waits, 'no wait: the only queue the driver knows is paused').toEqual([]);
      fake.values.set(KEY, []);
      vi.advanceTimersByTime(1100);
      await soon(() => gate.entered.length === 1);
      stop.abort();
      await run;
    });
  });

  it('ends the nap of a round whose claim was out when the pause changed: a resume answered meanwhile is not waited out', async () => {
    const driver = new ProbeDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    const first = Promise.withResolvers<void>();

    fake.state.hold = first;
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'a');
    driver.holdOn = 1;
    const stop = new AbortController();
    const run = worker.run({ queues: ['default', 'mail'], sleep: 3600, signal: stop.signal });

    await vi.waitFor(() => expect(fake.state.reads).toBe(1));
    // The first look is slow, and the second starts right before the claim and is slow too.
    vi.advanceTimersByTime(2000);
    const second = Promise.withResolvers<void>();

    fake.state.hold = second;
    first.resolve();
    await vi.waitFor(() => expect(driver.calls).toBe(1));
    expect(fake.state.reads).toBe(2);
    // The resume is answered while the claim of the only queue left is out.
    fake.values.set(KEY, []);
    second.resolve();
    await sawPausedNone(logs.info);
    driver.hold.resolve();
    await vi.waitFor(() => expect(gate.entered).toHaveLength(1));
    stop.abort();
    await run;
  });

  it('ends the wait for a push of a round whose claim was out when the pause changed: a resume answered meanwhile is not waited out', async () => {
    const driver = new WaitingDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    const first = Promise.withResolvers<void>();

    fake.state.hold = first;
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'a');
    driver.holdOn = 1;
    const stop = new AbortController();
    const run = worker.run({ queues: ['default', 'mail'], block: 3600, sleep: 3600, signal: stop.signal });

    await vi.waitFor(() => expect(fake.state.reads).toBe(1));
    // The first look is slow, and the second starts right before the claim and is slow too.
    vi.advanceTimersByTime(2000);
    const second = Promise.withResolvers<void>();

    fake.state.hold = second;
    first.resolve();
    await vi.waitFor(() => expect(driver.calls).toBe(1));
    expect(fake.state.reads).toBe(2);
    // The resume is answered while the claim of the only queue left is out.
    fake.values.set(KEY, []);
    second.resolve();
    await sawPausedNone(logs.info);
    driver.hold.resolve();
    await vi.waitFor(() => expect(gate.entered).toHaveLength(1));
    stop.abort();
    await run;
  });

  it('puts a job of a paused queue back, attempt given back and with one warning, when the driver ignores `except`', async () => {
    class IgnoringDriver extends ProbeDriver {
      override reserveAny(): ReturnType<ProbeDriver['reserve']> {
        return this.reserve(['mail']);
      }
    }
    const driver = new IgnoringDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'm');
    await pushTo('mail', 'n');
    const stop = new AbortController();
    const run = worker.run({ sleep: 0.01, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    await until(() => driver.releases.length >= 2);
    // Several rounds: the delay of a second keeps the job from being claimed again at once.
    for (let round = 0; round < 6; round++) {
      vi.advanceTimersByTime(1000);
      await settle();
    }

    stop.abort();
    await run;
    expect(gate.entered, 'the job never runs').toEqual([]);
    expect(driver.releases.length, 'both jobs went back').toBeGreaterThanOrEqual(2);
    for (const release of driver.releases) expect(release).toMatchObject({ refund: true, delaySeconds: expect.any(Number) });
    expect(driver.releases.every((release) => release.delaySeconds >= 1)).toBe(true);
    expect(
      driver.entries().map((entry) => entry.attempts),
      'their attempts are given back',
    ).toEqual([0, 0]);
    expect(logs.warn, 'one warning for two jobs').toHaveBeenCalledTimes(1);
    expect(String(logs.warn.mock.calls[0]![0])).toContain('paused mail queue');
  });

  it('with stopWhenEmpty, a worker keeps handing back the job of a paused queue that the driver hands out, and ends "empty" only after the resume', async () => {
    class IgnoringDriver extends ProbeDriver {
      override reserveAny(): ReturnType<ProbeDriver['reserve']> {
        return this.reserve(['mail']);
      }
    }
    // The driver counts the delay of a release on a clock the test moves: a job that goes back is due again at once, so only the worker's nap spaces the rounds.
    const clock = new TestClock();
    const driver = new IgnoringDriver({ clock });

    driver.onRelease = (delaySeconds) => clock.travel(delaySeconds);
    const { application, fake, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'm');
    let ended = false;
    const run = worker.run({ stopWhenEmpty: true, sleep: 0.01 }).finally(() => void (ended = true));
    const tick = async () => {
      vi.advanceTimersByTime(1000);
      await settle();
    };

    for (let round = 0; round < 40 && driver.releases.length < 3; round++) await tick();
    expect(driver.releases.length, 'claimed and given back again and again').toBeGreaterThanOrEqual(3);
    expect(gate.entered, 'the job has not run').toEqual([]);
    expect(ended, 'the run does not end while the driver hands the job out').toBe(false);
    fake.values.set(KEY, []);
    for (let round = 0; round < 40 && !ended; round++) await tick();
    expect(await run).toMatchObject({ processed: 1, reason: 'empty' });
    expect(gate.entered, 'the job runs once its queue is resumed').toEqual(['m']);
  });

  it('starts no job of a queue after the line that says it is paused, when the pause became known while its claim was out', async () => {
    const driver = new ProbeDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    const first = Promise.withResolvers<void>();

    fake.state.hold = first;
    await pushTo('mail', 'a');
    driver.holdOn = 1;
    const stop = new AbortController();
    const run = worker.run({ queues: ['default', 'mail'], sleep: 3600, signal: stop.signal });

    await vi.waitFor(() => expect(fake.state.reads).toBe(1));
    vi.advanceTimersByTime(2000);
    const second = Promise.withResolvers<void>();

    fake.state.hold = second;
    first.resolve();
    await vi.waitFor(() => expect(driver.calls).toBe(1));
    expect(fake.state.reads).toBe(2);
    // The pause is answered while the claim of the queue is out: the job it returns belongs to a paused queue.
    fake.values.set(KEY, ['mail']);
    second.resolve();
    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    await pushTo('default', 'd');
    driver.hold.resolve();
    // The pause changed while the claim was out: the next claim follows at once, without a nap.
    await soon(() => gate.entered.length === 1);
    expect(driver.releases, 'the job of the paused queue went back').toHaveLength(1);
    expect(gate.entered, 'only the job of the other queue starts').toEqual(['d']);
    expect(driver.releases[0]).toMatchObject({ refund: true });
    expect(logs.warn).toHaveBeenCalledTimes(1);
    stop.abort();
    await run;
    expect(gate.entered).toEqual(['d']);
  });

  it('naps between the jobs of a paused queue that the driver hands out, instead of claiming and giving back at once', async () => {
    class IgnoringDriver extends ProbeDriver {
      override reserveAny(): ReturnType<ProbeDriver['reserve']> {
        return this.reserve(['mail']);
      }
    }
    const driver = new IgnoringDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver });

    await using _application = application;
    gate.releaseAll();
    fake.values.set(KEY, ['mail']);
    for (let job = 0; job < 10; job++) await pushTo('mail', `m${job}`);
    const stop = new AbortController();
    const run = worker.run({ sleep: 0.01, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    // A spin would turn on microtasks and never let the test run again: the clock throws instead once it is asked far more often than naps ask it.
    const now = performance.now.bind(performance);
    let asked = 0;

    vi.spyOn(performance, 'now').mockImplementation(() => {
      if (++asked > 10_000) throw new Error('the worker spins');

      return now();
    });
    await soon(() => driver.releases.length >= 1);
    await settle();
    // Without a nap every job would have gone back within these turns.
    const first = driver.releases.length;

    expect(first, 'one job per nap').toBeLessThanOrEqual(3);
    // The nap lasts a second: nothing more before it ends, one more job right after.
    vi.advanceTimersByTime(900);
    await settle();
    expect(driver.releases.length, 'still napping after 900 ms').toBe(first);
    vi.advanceTimersByTime(100);
    await soon(() => driver.releases.length > first);
    await settle();
    expect(driver.releases.length, 'one release after a nap of a second').toBe(first + 1);
    stop.abort();
    await run;
    expect(gate.entered, 'no job of the paused queue runs').toEqual([]);
  });

  it('does not start the job of a queue whose pause became known while its limit was counted', async () => {
    const counting = Promise.withResolvers<void>();
    const counted = Promise.withResolvers<void>();
    const cache = {
      get: async () => 0,
      increment: async () => {
        counted.resolve();
        await counting.promise;

        return 1;
      },
      ttlSeconds: async () => 60,
    } as unknown as Cache;
    const limits = async () => ({ queues: new Map([['mail', { maxAttempts: 5, decaySeconds: 60 }]]), cache });
    const driver = new ProbeDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver, limits });

    await using _application = application;
    gate.releaseAll();
    const first = Promise.withResolvers<void>();

    fake.state.hold = first;
    await pushTo('mail', 'a');
    const stop = new AbortController();
    const run = worker.run({ queues: ['mail', 'default'], sleep: 3600, signal: stop.signal });

    await vi.waitFor(() => expect(fake.state.reads).toBe(1));
    vi.advanceTimersByTime(2000);
    const second = Promise.withResolvers<void>();

    fake.state.hold = second;
    first.resolve();
    await counted.promise;
    expect(fake.state.reads).toBe(2);
    // The pause is answered while the counter is out.
    fake.values.set(KEY, ['mail']);
    second.resolve();
    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    await pushTo('default', 'd');
    counting.resolve();
    // The pause changed while the counter was out: the next claim follows at once, without a nap.
    await soon(() => gate.entered.length === 1);
    expect(driver.releases, 'the job of the paused queue went back').toHaveLength(1);
    expect(gate.entered, 'only the job of the other queue starts').toEqual(['d']);
    expect(driver.releases[0]).toMatchObject({ refund: true });
    stop.abort();
    await run;
    expect(gate.entered).toEqual(['d']);
  });

  it('hands a paused job back without counting it against its limit', async () => {
    class IgnoringDriver extends ProbeDriver {
      override reserveAny(): ReturnType<ProbeDriver['reserve']> {
        return this.reserve(['mail']);
      }
    }
    let increments = 0;
    const cache = { get: async () => 0, increment: async () => ++increments, ttlSeconds: async () => 60 } as unknown as Cache;
    const limits = async () => ({ queues: new Map([['mail', { maxAttempts: 5, decaySeconds: 60 }]]), cache });
    const driver = new IgnoringDriver();
    const { application, fake, logs, worker, pushTo } = await workerWith({ driver, limits });

    await using _application = application;
    gate.releaseAll();
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'm');
    const stop = new AbortController();
    const run = worker.run({ sleep: 0.01, signal: stop.signal });

    await sawPaused(logs.info, 'Paused queues of memory: "mail".');
    await until(() => driver.releases.length >= 1);
    stop.abort();
    await run;
    expect(driver.releases[0], 'the job went back with its attempt given back').toMatchObject({ refund: true });
    expect(increments, 'a paused job uses no slot of the window').toBe(0);
    expect(gate.entered).toEqual([]);
  });

  it('does not warn about jobs waiting on a queue that is paused, and still does about one that is not', async () => {
    const { application, fake, logs, worker, pushTo } = await workerWith();

    await using _application = application;
    fake.values.set(KEY, ['mail']);
    await pushTo('mail', 'm');
    await pushTo('news', 'n');
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], sleep: 0.005, watchOtherQueues: 1, signal: stop.signal });

    await until(() => logs.warn.mock.calls.some(([line]) => String(line).includes('"news" queue')));
    stop.abort();
    await run;
    expect(logs.warn.mock.calls.filter(([line]) => String(line).includes('"mail" queue'))).toEqual([]);
  });
});

describe('QueueConnections pause, resume and paused', () => {
  async function connections(env: Record<string, string> = {}, logger: LoggerType = silent) {
    const clock = new TestClock();
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-pause-'),
        discover: false,
        providers: [DatabaseServiceProvider, QueueServiceProvider, CacheServiceProvider],
        modules: [{ name: 'test', jobs: [SignalJob] as never }],
      },
      {
        env: {
          DB_MANAGED: 'false',
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          CACHE_DRIVER: 'memory',
          NODE_ENV: 'test',
          ...env,
        },
        override: (container) => {
          container.instance(Clock, clock);
          container.instance(Logger, logger);
        },
      },
    );

    return {
      application,
      queue: application.container.make(QueueConnections),
      clock: application.container.make(Clock) as TestClock,
    };
  }

  it('keeps both queues when two changes run at once', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    await Promise.all([queue.pause('a'), queue.pause('b'), queue.pause(['c', 'a'])]);
    expect(await queue.paused()).toEqual(['a', 'b', 'c']);
    await Promise.all([queue.resume('a'), queue.pause('d')]);
    expect(await queue.paused()).toEqual(['b', 'c', 'd']);
    await queue.resume(['b', 'c', 'd', 'never-paused']);
    expect(await queue.paused()).toEqual([]);
  });

  it('refuses a name that cannot be a queue, and writes nothing', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    for (const name of ['', '*']) await expect(queue.pause(['a', name])).rejects.toThrow(QueueError);
    expect(await queue.paused()).toEqual([]);
  });

  it('refuses the sync connection: it keeps no jobs to pause', async () => {
    const { application, queue } = await connections({ QUEUE_DRIVER: 'sync' });

    await using _application = application;
    await expect(queue.pause('a')).rejects.toThrow('there is nothing to pause');
  });

  it('keeps the paused queues of each connection apart', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    await queue.pause('a', { connection: 'database' });
    expect(await queue.paused({ connection: 'database' })).toEqual(['a']);
    await expect(queue.paused({ connection: 'nowhere' })).rejects.toThrow('"nowhere" is not configured');
  });

  it('keeps the paused queues of two connections apart: a pause on one leaves the other empty', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    await queue.pause('a', { connection: 'redis' });
    expect(await queue.paused({ connection: 'redis' })).toEqual(['a']);
    expect(await queue.paused({ connection: 'database' })).toEqual([]);
    expect(await queue.paused()).toEqual([]);
  });

  it('refuses more than 1000 queue names and writes nothing; 1000 are fine', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    const names = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `q${from + i}`);

    await expect(queue.pause(names(MAX_PAUSED + 1))).rejects.toThrow(`At most ${MAX_PAUSED} queues`);
    expect(await queue.paused()).toEqual([]);
    await queue.pause(names(MAX_PAUSED));
    expect(await queue.paused()).toHaveLength(MAX_PAUSED);
    await expect(queue.pause('one-more')).rejects.toThrow(QueueError);
    expect(await queue.paused(), 'the list is as it was').toHaveLength(MAX_PAUSED);
    await queue.resume('q0');
    await queue.pause('one-more');
    expect(await queue.paused()).toHaveLength(MAX_PAUSED);
  });

  it('counts a stored list of more than 1000 names as none, with a warning', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    const warn = vi.spyOn(application.container.make(Logger), 'warn');

    await application.container.make(Cache).put(
      PAUSED_KEY('database'),
      Array.from({ length: MAX_PAUSED + 1 }, (_, i) => `q${i}`),
    );
    expect(await queue.paused()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no queue counts as paused'));
  });

  describe('when the logger fails on the warning about a stored list that is none', () => {
    /** Rejections nobody handled while a test ran. */
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const unhandled = () => {
      const seen: unknown[] = [];
      const listener = (reason: unknown) => void seen.push(reason);

      process.on('unhandledRejection', listener);
      onTestFinished(() => void process.off('unhandledRejection', listener));

      return async () => {
        await settle();
        await settle();

        return seen;
      };
    };
    const sinks = {
      throws: () => {
        throw new Error('log sink down');
      },
      rejects: () => Promise.reject(new Error('log sink down')) as unknown as void,
    };

    for (const [how, warn] of Object.entries(sinks))
      it(`still answers paused(), pause() and resume() when warn ${how}`, async () => {
        const seen = unhandled();
        let warned = 0;
        // A plain function: a spy that returns a rejecting promise would handle the rejection itself.
        const logger: LoggerType = {
          debug() {},
          info() {},
          error() {},
          warn() {
            warned++;

            return warn();
          },
          child: () => logger,
        };
        const { application, queue } = await connections({}, logger);

        await using _application = application;
        const cache = application.container.make(Cache);
        const broken = () => cache.put(PAUSED_KEY('database'), 'not a list');

        await broken();
        expect(await queue.paused()).toEqual([]);
        await broken();
        await queue.pause('a');
        expect(await queue.paused()).toEqual(['a']);
        await broken();
        await queue.resume('a');
        expect(await queue.paused()).toEqual([]);
        expect(warned, 'the warning was tried on each broken read').toBe(3);
        expect(await seen()).toEqual([]);
      });
  });

  it('refuses what a JavaScript caller can pass that the types do not allow', async () => {
    const { application, queue } = await connections();

    await using _application = application;
    for (const queues of [5, null, undefined, { a: 1 }])
      await expect(queue.pause(queues as never)).rejects.toThrow('as a string or an array of strings');
    for (const name of [5, null, '', '*']) await expect(queue.resume([name] as never)).rejects.toThrow('is not a queue name');
    for (const options of ['redis', 5, null, ['redis']]) {
      await expect(queue.pause('a', options as never)).rejects.toThrow('{ connection }');
      await expect(queue.resume('a', options as never)).rejects.toThrow('{ connection }');
      await expect(queue.paused(options as never)).rejects.toThrow('{ connection }');
    }

    await expect(queue.paused('redis' as never)).rejects.toThrow(
      '`options` is an object { connection }, not a value of type string',
    );
    for (const queues of [10n, [10n]]) await expect(queue.pause(queues as never)).rejects.toThrow(QueueError);
    await expect(queue.pause('a', { connection: 5 } as never)).rejects.toThrow('name of a queue connection');
    await expect(queue.paused({ connection: ['redis'] } as never)).rejects.toThrow('name of a queue connection');
    // A misspelt key from a JavaScript caller or JSON must not change the default connection instead.
    const misspelt = JSON.parse('{"conection":"redis"}') as never;

    await expect(queue.pause('a', misspelt)).rejects.toThrow('`options` has no "conection"; it takes { connection } only.');
    await expect(queue.resume('a', misspelt)).rejects.toThrow('has no "conection"');
    await expect(queue.paused(misspelt)).rejects.toThrow('has no "conection"');
    expect(await queue.paused(), 'nothing was written to the default connection').toEqual([]);
  });

  it('gives up when another change holds the lock for more than five seconds', { timeout: 30_000 }, async () => {
    const { application, queue } = await connections();

    await using _application = application;
    const held = application.container.make(Cache).lock(PAUSE_LOCK('database'), 60);

    expect(await held.get()).toBe(true);
    await expect(queue.pause('a')).rejects.toThrow('held queue:pause-lock:database for more than 5 seconds');
    await held.release();
    expect(await queue.paused()).toEqual([]);
  });

  it('says so when the lock ran out while it wrote: another change may have read the old list', async () => {
    const { application, queue, clock } = await connections();

    await using _application = application;
    const cache = application.container.make(Cache);
    const put = cache.put.bind(cache);

    vi.spyOn(cache, 'put').mockImplementation(async (...args) => {
      await put(...args);
      // The lock lasts 30 seconds.
      clock.travel(31);
    });
    await expect(queue.pause('a')).rejects.toThrow(
      'ran out while the paused queues of database were written, so another change may have run meanwhile',
    );
  });

  it('writes nothing when the lock ran out while it read, so a change that ran meanwhile keeps its queue', async () => {
    const { application, queue, clock } = await connections();

    await using _application = application;
    const cache = application.container.make(Cache);
    const get = cache.get.bind(cache);
    let stalled = false;
    let meanwhile: Promise<void> | undefined;

    vi.spyOn(cache, 'get').mockImplementation(async (...args) => {
      const value = await get(...args);

      if (!stalled && args[0] === PAUSED_KEY('database')) {
        stalled = true;
        // The read stalls past the lock's 30 seconds, and another change takes the lock and writes.
        clock.travel(31);
        meanwhile = queue.pause('b');
        await meanwhile;
      }

      return value;
    });
    await expect(queue.pause('a')).rejects.toThrow(
      'ran out while the paused queues of database were read, so nothing was written',
    );
    await meanwhile;
    expect(await queue.paused()).toEqual(['b']);
  });

  it('the test queue runs its jobs without ever reading the paused queues', async () => {
    const { application } = await connections();

    await using _application = application;
    gate.releaseAll();
    const get = vi.spyOn(application.container.make(Cache), 'get');
    const fake = new QueueFake(application.container);

    await fake.dispatch(SignalJob, { label: 'a' });
    expect(await fake.work()).toMatchObject({ processed: 1, reason: 'empty' });
    expect(gate.entered).toEqual(['a']);
    expect(get.mock.calls.filter(([key]) => String(key).startsWith('queue:paused:'))).toEqual([]);
  });

  it('a worker of one connection ignores what is paused on another', async () => {
    // A worker built by `worker()` for the connection `memory` reads `queue:paused:memory` only.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { application, fake, worker, pushTo } = await workerWith();

      await using _application = application;
      fake.values.set(PAUSED_KEY('other'), ['default']);
      gate.releaseAll();
      await pushTo('default', 'a');
      expect(await worker.run({ queues: ['default'], stopWhenEmpty: true, sleep: 0.01 })).toMatchObject({
        processed: 1,
        reason: 'empty',
      });
    } finally {
      vi.useRealTimers();
      gate.reset();
    }
  });
});
