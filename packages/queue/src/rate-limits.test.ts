import { setTimeout as sleep } from 'node:timers/promises';
import { Cache, CacheServiceProvider, Limit } from '@marmeon/cache';
import { Clock, createApplication, Logger, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { gate, setup } from './__fixtures__/concurrency.ts';
import { SpyDriver } from './__fixtures__/heartbeat.ts';
import { migrate, silent } from './__fixtures__/targets.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { JOB_RELEASE_UNCOUNTED } from './locks.ts';
import { JobFailed, JobProcessed, JobReleased, type JobEvent } from './events.ts';
import { Queue, QueueServiceProvider, rateLimited, skipIf, skipUnless, type JobContext, type JobMiddleware, type JobPayload } from './index.ts';
import { MAX_DELAY_SECONDS, QueueError, QueueSetupError } from './registry.ts';
import { QueueConnections } from './connections.ts';

const handled: string[] = [];

afterEach(() => {
  held.wait = async () => {};
  handled.length = 0;
  gate.reset();
});

const schema = v.object({ who: v.optional(v.string(), 'a'), skip: v.optional(v.boolean(), false) });

/** Two attempts a minute per `who`. */
class LimitedJob {
  static readonly job = 'rate.limited';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited<typeof LimitedJob>((payload) => Limit.perMinute(2).by(payload.who))];
  handle(payload: JobPayload<typeof LimitedJob>): void {
    handled.push(payload.who);
  }
}

/** One try only: a limit must not use it up. */
class OneTryJob {
  static readonly job = 'rate.one-try';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('shared'))];
  handle(payload: JobPayload<typeof OneTryJob>): void {
    handled.push(payload.who);
  }
}

/** Waits for a window that ends after its `retryFor`. */
class WindowJob {
  static readonly job = 'rate.window';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly retryFor = 100;
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('window'))];
  handle(): void {
    handled.push('window');
  }
}

/** Counts exceptions: it throws on its first attempt that runs. */
class ExceptionJob {
  static readonly job = 'rate.exceptions';
  static readonly schema = schema;
  static readonly tries = 5;
  static readonly maxExceptions = 2;
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('exceptions'))];
  handle(): void {
    handled.push('exceptions');
    if (handled.filter((name) => name === 'exceptions').length === 1) throw new Error('first run fails');
  }
}

/** A second job that builds the same `by` as `OneTryJob`. */
class TwinJob {
  static readonly job = 'rate.twin';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('shared'))];
  handle(): void {
    handled.push('twin');
  }
}

class NoLimitJob {
  static readonly job = 'rate.no-limit';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(5 as never)];
  handle(): void {
    handled.push('no-limit');
  }
}

class UnlimitedJob {
  static readonly job = 'rate.unlimited';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.none())];
  handle(): void {
    handled.push('unlimited');
  }
}

class TwoLimitsJob {
  static readonly job = 'rate.two-limits';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited([Limit.perMinute(1).by('x'), Limit.perHour(1).by('x')])];
  handle(): void {
    handled.push('two');
  }
}

class SkippingJob {
  static readonly job = 'rate.skipping';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [skipIf<typeof SkippingJob>((payload) => payload.skip)];
  handle(): void {
    handled.push('skipping');
  }
}

class AsyncSkippingJob {
  static readonly job = 'rate.async-skipping';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [skipUnless<typeof AsyncSkippingJob>(async (payload) => !payload.skip)];
  handle(): void {
    handled.push('async-skipping');
  }
}

/** Waits for `held.wait()` (a test steers it) before its limit is looked at. */
const held: { wait: () => Promise<unknown> } = { wait: async () => {} };
const waitingFor: JobMiddleware = { handle: async (context, next) => (await held.wait(), next()) };

class HeartbeatJob {
  static readonly job = 'rate.heartbeat';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [waitingFor, rateLimited(Limit.perMinute(1).by('heartbeat'))];
  handle(): void {
    handled.push('heartbeat');
  }
}

/** A middleware that hands the next layer a copy of the job context, as middleware of your own may. */
const copying = (inner: JobMiddleware): JobMiddleware => ({ handle: (context, next) => inner.handle({ ...context, job: { ...context.job } }, next) });

class CopiedJob {
  static readonly job = 'rate.copied';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [copying(rateLimited(Limit.perMinute(1).by('copied')))];
  handle(): void {
    handled.push('copied');
  }
}

class MultiJob {
  static readonly job = 'rate.multi';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited<typeof MultiJob>(async (payload) => [Limit.perMinute(1).by(payload.who), Limit.perHour(1).by(payload.who)])];
  handle(): void {
    handled.push('multi');
  }
}

class ReversedJob {
  static readonly job = 'rate.reversed';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited<typeof ReversedJob>(async (payload) => [Limit.perHour(1).by(payload.who), Limit.perMinute(1).by(payload.who)])];
  handle(): void {
    handled.push('reversed');
  }
}

class TieJob {
  static readonly job = 'rate.tie';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited([Limit.perMinute(1).by('first'), Limit.perMinute(1).by('second')])];
  handle(): void {
    handled.push('tie');
  }
}

class NoneFirstJob {
  static readonly job = 'rate.none-first';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited([Limit.none(), Limit.perMinute(1).by('n')])];
  handle(): void {
    handled.push('none-first');
  }
}

class ReadAheadJob {
  static readonly job = 'rate.read-ahead';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited([Limit.perMinute(1), Limit.perHour(2)])];
  handle(): void {
    handled.push('read-ahead');
  }
}

class WideJob {
  static readonly job = 'rate.wide';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.perDay(1, 3e7))];
  handle(): void {
    handled.push('wide');
  }
}

/** Ten attempts a minute, for the race. */
class TenJob {
  static readonly job = 'rate.ten';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.perMinute(10))];
  handle(): void {
    handled.push('ten');
  }
}

class MutatedJob {
  static readonly job = 'rate.mutated';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited<typeof MutatedJob>((payload) => Object.assign(Limit.perMinute(1), { maxAttempts: payload.who === 'nan' ? Number.NaN : payload.who === 'string' ? ('1' as never) : 1, decaySeconds: payload.who === 'zero' ? 0 : 60 }))];
  handle(): void {
    handled.push('mutated');
  }
}

/** Calls the private way back from its own `handle()`, after it started. */
class RogueJob {
  static readonly job = 'rate.rogue';
  static readonly schema = schema;
  static readonly tries = 1;
  handle(_payload: unknown, job: JobContext): void {
    handled.push('rogue');
    (job as unknown as { [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: string) => void })[JOB_RELEASE_UNCOUNTED](5, 'rate-limited');
  }
}

/** Gives the attempt back with a reason the events do not know. */
const oddReason: JobMiddleware = { handle: async (context) => (context.job as unknown as { [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: string) => void })[JOB_RELEASE_UNCOUNTED](5, 'throttled') };

class OddReasonJob {
  static readonly job = 'rate.odd-reason';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [oddReason];
  handle(): void {
    handled.push('odd');
  }
}

class EmptyListJob {
  static readonly job = 'rate.empty-list';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited([])];
  handle(): void {
    handled.push('empty');
  }
}

class HalfJob {
  static readonly job = 'rate.half';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [rateLimited(Limit.perMinute(0.5))];
  handle(): void {
    handled.push('half');
  }
}

const jobs = [RogueJob, OddReasonJob, EmptyListJob, HalfJob, HeartbeatJob, CopiedJob, MultiJob, ReversedJob, TieJob, NoneFirstJob, ReadAheadJob, WideJob, TenJob, MutatedJob, LimitedJob, OneTryJob, WindowJob, ExceptionJob, TwinJob, NoLimitJob, UnlimitedJob, TwoLimitsJob, SkippingJob, AsyncSkippingJob];

async function app(env: Record<string, string> = {}, providers: readonly unknown[] = [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider]): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();
  clock.freeze();
  const application = await createApplication(
    { root: tempDir('marmeon-queue-rate-limits-'), discover: false, providers: providers as never, modules: [{ name: 'test', jobs }] },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test', CACHE_DRIVER: 'memory', ...env },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, silent);
      },
    },
  );
  await migrate(application.container.make(Connections));
  return Object.assign(application, { clock });
}

/** A worker over the memory driver and the app's memory cache; the events it emitted are kept. */
async function rig(options: { cache?: () => Promise<Cache>; driver?: MemoryQueueDriver } = {}) {
  const application = await app();
  const events: JobEvent[] = [];
  const driver = options.driver ?? new MemoryQueueDriver({ clock: application.clock });
  const made = setup(application, driver, { clock: application.clock, cache: options.cache ?? (async () => application.container.make(Cache)), events: async (event) => void events.push(event) });
  const run = () => made.worker.run({ queues: ['default'], stopWhenEmpty: true });
  const reasons = () => events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.reason);
  return { ...made, application, driver, events, run, reasons, cache: application.container.make(Cache) };
}

describe('rateLimited()', () => {
  it('lets the limit through and gives the rest back without using a try, then lets more through when the window has passed', async () => {
    const { application, driver, push, run, reasons } = await rig();
    await using _ = application;
    for (let i = 0; i < 5; i++) await push('rate.limited', {}, { tries: 3 });
    expect(await run()).toMatchObject({ released: 3, failed: 0 });
    expect(handled).toHaveLength(2);
    expect(reasons()).toEqual(['rate-limited', 'rate-limited', 'rate-limited']);
    // The three went back at the end of the window, and their attempts were given back.
    expect(driver.entries().map((entry) => entry.attempts)).toEqual([0, 0, 0]);
    expect(driver.entries().every((entry) => entry.availableAt === application.clock.now() + 60_000)).toBe(true);
    application.clock.travel({ seconds: 60 });
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    expect(handled).toHaveLength(4);
  });

  it('reports the wait on JobReleased: the rest of the window, at least one second', async () => {
    const { application, push, run, events } = await rig();
    await using _ = application;
    for (let i = 0; i < 3; i++) await push('rate.limited', {}, { tries: 3 });
    application.clock.travel({ seconds: 0 });
    await run();
    application.clock.travel({ seconds: 20 });
    await push('rate.limited', {}, { tries: 3 });
    await run();
    const released = events.filter((event): event is JobReleased => event instanceof JobReleased);
    expect(released.map((event) => event.delaySeconds)).toEqual([60, 40]);
  });

  it('never fails a job of one try for waiting, however often it waits', async () => {
    const { application, driver, push, run, cache, reasons } = await rig();
    await using _ = application;
    await push('rate.one-try', { who: 'waiting' });
    for (let round = 0; round < 4; round++) {
      // Another worker used the window up before this one looked.
      await cache.increment('queue:rate:rate.one-try/60/shared', 1, 60);
      expect(await run()).toMatchObject({ released: 1, failed: 0 });
      expect(driver.entries()).toMatchObject([{ attempts: 0 }]);
      application.clock.travel({ seconds: 60 });
    }
    expect(reasons()).toEqual(['rate-limited', 'rate-limited', 'rate-limited', 'rate-limited']);
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['waiting']);
  });

  it('fails a job whose retryFor ends before the window does', async () => {
    const { application, push, run, cache, events } = await rig();
    await using _ = application;
    await push('rate.window', {}, { tries: 1, retryFor: 100, dispatchedAt: application.clock.now() });
    await cache.increment('queue:rate:rate.window/60/window', 1, 60);
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    application.clock.travel({ seconds: 60 });
    await cache.increment('queue:rate:rate.window/60/window', 1, 60);
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    const failed = events.find((event): event is JobFailed => event instanceof JobFailed);
    expect(failed?.error.message).toContain('retryFor');
    expect(handled).toEqual([]);
  });

  it('does not count a wait as an exception', async () => {
    const { application, driver, push, run, cache, failed } = await rig();
    await using _ = application;
    await push('rate.exceptions', {}, { tries: 5, maxExceptions: 2 });
    await cache.increment('queue:rate:rate.exceptions/60/exceptions', 1, 60);
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    expect(JSON.parse(driver.entries()[0]!.payload).exceptions).toBeUndefined();
    expect(driver.entries()[0]!.attempts, 'the wait gave its attempt back').toBe(0);
    application.clock.travel({ seconds: 60 });
    // Its one thrown error is the first exception of two: the job retries (and finds the window used up again).
    expect(await run()).toMatchObject({ released: 2, failed: 0 });
    expect(JSON.parse(driver.entries()[0]!.payload).exceptions).toBe(1);
    expect(await failed.all()).toEqual([]);
  });

  it('counts keys apart', async () => {
    const { application, push, run, reasons } = await rig();
    await using _ = application;
    for (const who of ['a', 'a', 'b', 'b']) await push('rate.limited', { who }, { tries: 3 });
    expect(await run()).toMatchObject({ released: 0 })
    expect(handled).toHaveLength(4);
    await push('rate.limited', { who: 'a' }, { tries: 3 });
    await push('rate.limited', { who: 'b' }, { tries: 3 });
    expect(await run()).toMatchObject({ released: 2 });
    expect(handled).toHaveLength(4);
    expect(reasons()).toEqual(['rate-limited', 'rate-limited']);
  });

  it('keeps the counters of two jobs apart even when they build the same key', async () => {
    const { application, push, run } = await rig();
    await using _ = application;
    await push('rate.one-try', {});
    await push('rate.twin', {});
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled.sort()).toEqual(['a', 'twin']);
  });

  it('runs a job with Limit.none() without counting it', async () => {
    const { application, push, run, cache } = await rig();
    await using _ = application;
    for (let i = 0; i < 3; i++) await push('rate.unlimited', {});
    expect(await run()).toMatchObject({ released: 0 })
    expect(handled).toHaveLength(3);
    expect(await cache.get('queue:rate:rate.unlimited/0/')).toBeUndefined();
  });

  it('fails the attempt, without calling handle(), when the cache fails', async () => {
    const broken = { increment: async () => { throw new Error('cache is down'); }, ttlSeconds: async () => undefined } as unknown as Cache;
    const { application, push, run, events } = await rig({ cache: async () => broken });
    await using _ = application;
    await push('rate.one-try', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error.message).toBe('cache is down');
  });

  it('fails the attempt for a value that is no Limit, and for a plain object that looks like one', async () => {
    const { application, push, run, events } = await rig();
    await using _ = application;
    await push('rate.no-limit', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error).toBeInstanceOf(QueueError);
    const middleware = rateLimited({ maxAttempts: 1, decaySeconds: 60, key: '' } as never);
    const context = { payload: {}, job: { name: 'x' }, cache: async () => ({}) } as never;
    await expect(middleware.handle(context, async () => {})).rejects.toThrow('needs a Limit');
  });

  it('fails a job on the sync connection that is over its limit, and runs one that is not', async () => {
    const application = await app({ QUEUE_DRIVER: 'sync' });
    await using _ = application;
    const queue = application.container.make(Queue);
    await queue.dispatch(OneTryJob, {});
    await expect(queue.dispatch(OneTryJob, {})).rejects.toThrow(QueueError);
    await expect(queue.dispatch(OneTryJob, {})).rejects.toThrow('is over its rate limit');
    expect(handled).toEqual(['a']);
  });

  it('gives the job back only after a renewal in flight has ended: no release while it is held, then the renewal ends before the release starts', async () => {
    const application = await app();
    await using _ = application;
    const driver = new SpyDriver({ retryAfterSeconds: 1, clock: application.clock });
    const slow = Promise.withResolvers<void>();
    driver.onExtend = async (n, job) => {
      if (n === 1) await slow.promise;
      return MemoryQueueDriver.prototype.extend.call(driver, job);
    };
    // The middleware waits until the first renewal is out, then finds the limit used up: the release is asked for while it is still in flight.
    held.wait = () => driver.extended(1);
    const made = setup(application, driver, { clock: application.clock, retryAfterSeconds: 1, heartbeat: true, cache: async () => application.container.make(Cache) });
    await made.push('rate.heartbeat', {});
    await application.container.make(Cache).increment('queue:rate:rate.heartbeat/60/heartbeat', 1, 60);
    const run = made.worker.run({ queues: ['default'], stopWhenEmpty: true });
    await driver.extended(1);
    await sleep(200);
    expect(driver.of('release'), 'the release waits for the renewal').toEqual([]);
    slow.resolve();
    expect(await run).toMatchObject({ released: 1, failed: 0 });
    const order = driver.calls.map((call) => `${call.kind}:${call.phase}`);
    expect(order.indexOf('extend:end')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('extend:end')).toBeLessThan(order.indexOf('release:start'));
    expect(order.slice(order.indexOf('release:start'))).toEqual(['release:start', 'release:end']);
    expect(driver.entries()).toMatchObject([{ attempts: 0, reserved: false }]);
  });

  it('still gives the attempt back when a middleware before it hands on a copy of the job context, with one try', async () => {
    const { application, driver, push, run, cache } = await rig();
    await using _ = application;
    await push('rate.copied', {});
    await cache.increment('queue:rate:rate.copied/60/copied', 1, 60);
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    expect(handled).toEqual([]);
    expect(driver.entries()).toMatchObject([{ attempts: 0 }]);
  });

  it('takes a function of the payload that answers asynchronously with a list', async () => {
    const { application, push, run, cache } = await rig();
    await using _ = application;
    await push('rate.multi', { who: 'ada' }, { tries: 3 });
    await run();
    expect(handled).toEqual(['multi']);
    expect(await cache.get('queue:rate:rate.multi/60/ada')).toBe(1);
    expect(await cache.get('queue:rate:rate.multi/3600/ada')).toBe(1);
  });

  it('lets exactly the limit through when 100 attempts run at once against one cache', async () => {
    const { application, cache } = await rig();
    await using _ = application;
    const middleware = rateLimited(Limit.perMinute(10));
    const context = { payload: {}, job: { name: 'rate.race', [JOB_RELEASE_UNCOUNTED]: () => {} }, cache: async () => cache } as never;
    let ran = 0;
    await Promise.all(Array.from({ length: 100 }, () => middleware.handle(context, async () => void ran++)));
    expect(ran).toBe(10);
  });

  it('refuses a window above the longest span, without counting', async () => {
    const { application, push, run, events, cache } = await rig();
    await using _ = application;
    await push('rate.wide', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error.message).toMatch(/a window is at most/);
    expect(handled).toEqual([]);
    expect(await cache.get('queue:rate:rate.wide/2592000000000/')).toBeUndefined();
    expect(MAX_DELAY_SECONDS).toBeLessThan(2_592_000_000_000);
  });

  it.each([
    ['0', 0],
    ['undefined', undefined],
  ])('waits one second at least when the counter has no time left (%s)', async (_name, ttl) => {
    const stub = { increment: async () => 99, ttlSeconds: async () => ttl } as unknown as Cache;
    const release = vi.fn();
    const context = { payload: {}, job: { name: 'rate.floor', [JOB_RELEASE_UNCOUNTED]: release }, cache: async () => stub } as never;
    await rateLimited(Limit.perMinute(1)).handle(context, async () => void handled.push('ran'));
    expect(release).toHaveBeenCalledExactlyOnceWith(1, 'rate-limited');
    expect(handled).toEqual([]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['a text', '1'],
    ['a fraction', 0.5],
    ['zero', 0],
    ['a negative count', -3],
  ])('fails the attempt, without calling handle(), when the cache answers its increment with %s', async (_name, answer) => {
    const stub = { increment: async () => answer, ttlSeconds: async () => 60 } as unknown as Cache;
    const { application, push, run, events } = await rig({ cache: async () => stub });
    await using _ = application;
    await push('rate.one-try', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error).toBeInstanceOf(QueueError);
  });

  it('fails with the setup error that names rateLimited() when the app has no cache provider', async () => {
    const application = await app({}, [DatabaseServiceProvider, QueueServiceProvider]);
    await using _ = application;
    const events: JobEvent[] = [];
    const made = setup(application, new MemoryQueueDriver({ clock: application.clock }), { clock: application.clock, cache: () => application.container.make(QueueConnections).cache(), events: async (event) => void events.push(event) });
    await made.push('rate.one-try', {});
    expect(await made.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    const error = events.find((event): event is JobFailed => event instanceof JobFailed)?.error;
    expect(error).toBeInstanceOf(QueueSetupError);
    expect(error?.message).toContain('rateLimited()');
    expect(error?.message).toContain('CacheServiceProvider');
  });

  it.each(['nan', 'string', 'zero'])('fails the attempt for a Limit changed after it was made (%s), and does not count', async (who) => {
    const { application, push, run, events, cache } = await rig();
    await using _ = application;
    await push('rate.mutated', { who });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error).toBeInstanceOf(QueueError);
    expect(await cache.get('queue:rate:rate.mutated/60/')).toBeUndefined();
  });

  it.each([
    ['an empty list', 'rate.empty-list'],
    ['a limit below one attempt', 'rate.half'],
  ])('fails the attempt for %s, without calling handle(), instead of holding the job for ever', async (_name, job) => {
    const { application, driver, push, run, events } = await rig();
    await using _ = application;
    await push(job, {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    expect(driver.entries()).toEqual([]);
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error).toBeInstanceOf(QueueError);
  });

  it.each([
    ['a function that answers an empty list', () => []],
    ['a list with a hole', () => Object.assign([Limit.perMinute(1)], { length: 2 })],
  ])('fails the attempt for %s', async (_name, answer) => {
    const context = { payload: {}, job: { name: 'x', [JOB_RELEASE_UNCOUNTED]: () => {} }, cache: async () => ({ increment: async () => 1 }) } as never;
    const given = answer();
    await expect(rateLimited(given as never).handle(context, async () => {})).rejects.toThrow(QueueError);
    await expect(rateLimited((() => answer()) as never).handle(context, async () => {})).rejects.toThrow(QueueError);
  });

  it('refuses the way back once the job has started, and for a reason it does not know', async () => {
    const { application, driver, push, run, events } = await rig();
    await using _ = application;
    await push('rate.rogue', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error.message).toContain('has started its job');
    expect(driver.entries()).toEqual([]);
    await push('rate.odd-reason', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(events.filter((event): event is JobFailed => event instanceof JobFailed).at(-1)?.error.message).toContain("'rate-limited' only");
    expect(handled).toEqual(['rogue']);
  });

  it('fails with the message that says so when the job context has no way to give the attempt back', async () => {
    const context = { payload: {}, job: { name: 'rate.bare' }, cache: async () => ({ increment: async () => 99, ttlSeconds: async () => 30 }) } as never;
    const error = await rateLimited(Limit.perMinute(1)).handle(context, async () => {}).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('found no way to give the attempt back');
  });

  it('names the kind of a wrong value in its message, never the value', async () => {
    const context = { payload: {}, job: { name: 'x' }, cache: async () => ({}) } as never;
    const secret = { email: 'ada@example.com' };
    await expect(rateLimited(secret as never).handle(context, async () => {})).rejects.toThrow('not an object.');
    await expect(rateLimited(secret as never).handle(context, async () => {})).rejects.not.toThrow('ada@example.com');
    await expect(rateLimited(10n as never).handle(context, async () => {})).rejects.toThrow('not a bigint.');
    await expect(rateLimited([null] as never).handle(context, async () => {})).rejects.toThrow('not null.');
  });
});

describe('rateLimited() with several limits', () => {
  /** Runs `who`'s jobs of `job` and reports the minute and hour counters and the wait of the last release. */
  async function scene(job: 'rate.multi' | 'rate.reversed') {
    const { application, driver, push, run, cache, events } = await rig();
    const delays = () => events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds);
    const counters = async () => [await cache.get(`queue:rate:${job}/60/w`), await cache.get(`queue:rate:${job}/3600/w`)];
    await push(job, { who: 'w' }, { tries: 3 });
    await push(job, { who: 'w' }, { tries: 3 });
    const first = await run();
    const afterFirst = { counters: await counters(), delays: delays(), first };
    application.clock.travel({ seconds: 60 });
    await push(job, { who: 'w' }, { tries: 3 });
    const second = await run();
    return { application, driver, afterFirst, afterSecond: { counters: await counters(), delays: delays(), second } };
  }

  it('counts the shortest window first and stops at the first that is used up; the wait covers the longer limit that is used up too', async () => {
    const { application, afterFirst, afterSecond } = await scene('rate.multi');
    await using _ = application;
    // The second job is stopped by the minute limit (its counter 2); the hour limit is not counted (still 1), but it is used up, so the wait is the hour.
    expect(afterFirst.first).toMatchObject({ released: 1, failed: 0 });
    expect(afterFirst.counters).toEqual([2, 1]);
    expect(afterFirst.delays).toEqual([3600]);
    // A minute later a third job passes the new minute window and is stopped by the hour limit: 3540 s are left of it.
    expect(afterSecond.counters).toEqual([1, 2]);
    expect(afterSecond.delays).toEqual([3600, 3540]);
  });

  it('gives identical results when the list is written the other way round', async () => {
    const forward = await scene('rate.multi');
    const reversed = await scene('rate.reversed');
    await using _a = forward.application;
    await using _b = reversed.application;
    expect(reversed.afterFirst.counters).toEqual(forward.afterFirst.counters);
    expect(reversed.afterFirst.delays).toEqual(forward.afterFirst.delays);
    expect(reversed.afterSecond.counters).toEqual(forward.afterSecond.counters);
    expect(reversed.afterSecond.delays).toEqual(forward.afterSecond.delays);
  });

  it('waits for just the short window when the longer one has room: the minute', async () => {
    const { application, push, run, events, cache } = await rig();
    await using _ = application;
    await push('rate.read-ahead', {}, { tries: 3 });
    await push('rate.read-ahead', {}, { tries: 3 });
    await run();
    expect(handled).toEqual(['read-ahead']);
    expect(events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds)).toEqual([60]);
    expect(await cache.get('queue:rate:rate.read-ahead/3600/')).toBe(1);
  });

  it('reads the longer counter without counting it: used up at the read, the wait is its remaining time', async () => {
    const { application, push, run, events, cache } = await rig();
    await using _ = application;
    await push('rate.read-ahead', {}, { tries: 3 });
    await run();
    application.clock.travel({ seconds: 60 });
    await push('rate.read-ahead', {}, { tries: 3 });
    await run();
    // The third job is stopped by the minute limit; the hour counter stands at 2, its maximum.
    await push('rate.read-ahead', {}, { tries: 3 });
    await run();
    expect(handled).toEqual(['read-ahead', 'read-ahead']);
    const released = events.filter((event): event is JobReleased => event instanceof JobReleased);
    expect(released.at(-1)?.delaySeconds).toBe(3540);
    expect(await cache.get('queue:rate:rate.read-ahead/3600/')).toBe(2);
  });

  it('stops at the first of two limits with the same window, in list order, and never counts the second', async () => {
    const { application, push, run, cache } = await rig();
    await using _ = application;
    await push('rate.tie', {}, { tries: 3 });
    await run();
    await push('rate.tie', {}, { tries: 3 });
    await run();
    expect(await cache.get('queue:rate:rate.tie/60/first')).toBe(2);
    expect(await cache.get('queue:rate:rate.tie/60/second')).toBe(1);
  });

  it('stops a job at the first of two equal windows when that one is used up, and leaves the second counter absent', async () => {
    const { application, push, run, cache } = await rig();
    await using _ = application;
    await cache.increment('queue:rate:rate.tie/60/first', 1, 60);
    await push('rate.tie', {}, { tries: 3 });
    await run();
    expect(handled).toEqual([]);
    expect(await cache.get('queue:rate:rate.tie/60/first')).toBe(2);
    expect(await cache.get('queue:rate:rate.tie/60/second')).toBeUndefined();
  });

  it.each([
    ['two equal limits', () => [Limit.perMinute(1).by('k'), Limit.perMinute(1).by('k')]],
    ['two limits a payload made the same, the stricter one first', (payload: { who: string }) => [Limit.perMinute(1).by(payload.who), Limit.perMinute(3).by(payload.who)]],
    ['two limits a payload made the same, the stricter one second', (payload: { who: string }) => [Limit.perMinute(3).by(payload.who), Limit.perMinute(1).by(payload.who)]],
  ])('counts a shared counter once per attempt, against the smallest maximum, when %s share it', async (_name, limits) => {
    const { application, cache } = await rig();
    await using _ = application;
    const middleware = rateLimited<{ readonly schema: typeof schema }>(limits as never);
    const release = vi.fn();
    const context = { payload: { who: 'k', skip: false }, job: { name: 'rate.shared', [JOB_RELEASE_UNCOUNTED]: release }, cache: async () => cache } as never;
    let ran = 0;
    // The first attempt in an empty window runs: one attempt, one count.
    await middleware.handle(context, async () => void ran++);
    expect(ran).toBe(1);
    expect(release).not.toHaveBeenCalled();
    expect(await cache.get('queue:rate:rate.shared/60/k')).toBe(1);
    // The second is over the stricter maximum of 1.
    await middleware.handle(context, async () => void ran++);
    expect(ran).toBe(1);
    expect(release).toHaveBeenCalledExactlyOnceWith(60, 'rate-limited');
    expect(await cache.get('queue:rate:rate.shared/60/k')).toBe(2);
  });

  it('reads a shared longer counter against the smallest maximum: the wait is what is left of it', async () => {
    const { application, cache } = await rig();
    await using _ = application;
    const middleware = rateLimited([Limit.perMinute(1).by('k'), Limit.perHour(1).by('k'), Limit.perHour(3).by('k')]);
    const release = vi.fn();
    const context = { payload: {}, job: { name: 'rate.shared-hour', [JOB_RELEASE_UNCOUNTED]: release }, cache: async () => cache } as never;
    let ran = 0;
    await middleware.handle(context, async () => void ran++);
    expect(ran).toBe(1);
    expect(await cache.get('queue:rate:rate.shared-hour/3600/k')).toBe(1);
    application.clock.travel({ seconds: 30 });
    // The minute limit stops the second attempt; the hour counter (1) is at the smallest of its maximums (1, not 3), so the wait is the hour's rest.
    await middleware.handle(context, async () => void ran++);
    expect(ran).toBe(1);
    expect(release).toHaveBeenCalledExactlyOnceWith(3570, 'rate-limited');
    expect(await cache.get('queue:rate:rate.shared-hour/3600/k')).toBe(1);
  });

  it('lets Limit.none() count nothing and stop nothing: the other limit still limits, and no key is written for the endless one', async () => {
    const { application, push, run, cache, events } = await rig();
    await using _ = application;
    await push('rate.none-first', {}, { tries: 3 });
    await push('rate.none-first', {}, { tries: 3 });
    await run();
    expect(handled).toEqual(['none-first']);
    expect(events.filter((event): event is JobReleased => event instanceof JobReleased)).toHaveLength(1);
    expect(await cache.get('queue:rate:rate.none-first/0/')).toBeUndefined();
    expect(await cache.get('queue:rate:rate.none-first/60/n')).toBe(2);
  });
});

describe('skipIf() and skipUnless()', () => {
  it('discards a job without running it when the condition holds', async () => {
    const { application, push, run, events } = await rig();
    await using _ = application;
    await push('rate.skipping', { skip: true });
    await push('rate.skipping', { skip: false });
    expect(await run()).toMatchObject({ failed: 0 });
    expect(handled).toEqual(['skipping']);
    expect(events.filter((event): event is JobProcessed => event instanceof JobProcessed).map((event) => event.discarded)).toEqual([true, false]);
  });

  it('takes an async condition, and skipUnless skips on false', async () => {
    const { application, push, run, events } = await rig();
    await using _ = application;
    await push('rate.async-skipping', { skip: true });
    await push('rate.async-skipping', { skip: false });
    expect(await run()).toMatchObject({ failed: 0 });
    expect(handled).toEqual(['async-skipping']);
    expect(events.filter((event): event is JobProcessed => event instanceof JobProcessed).map((event) => event.discarded)).toEqual([true, false]);
  });

  it('says why in its discard reason', async () => {
    const reasons: string[] = [];
    const spy = vi.fn();
    const context = { payload: { skip: true }, job: { name: 'x', discard: (reason: string) => reasons.push(reason) } } as never;
    await skipIf(() => true).handle(context, spy);
    await skipUnless(() => false).handle(context, spy);
    expect(reasons).toEqual(['skipped by skipIf()', 'skipped by skipUnless()']);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([true, 'yes', undefined, null, {}])('refuses a condition that is not a function (%s) when it is made', (condition) => {
    expect(() => skipIf(condition as never)).toThrow(QueueError);
    expect(() => skipUnless(condition as never)).toThrow('takes a function of the payload');
  });

  it.each([undefined, 'false', 1, null])('fails the attempt for a condition that answers %s: neither skipped nor run', async (answer) => {
    const discard = vi.fn();
    const next = vi.fn();
    const context = { payload: {}, job: { name: 'x', discard } } as never;
    await expect(skipIf((() => answer) as never).handle(context, next)).rejects.toThrow(QueueError);
    await expect(skipUnless((async () => answer) as never).handle(context, next)).rejects.toThrow('must return true or false');
    expect(discard).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
