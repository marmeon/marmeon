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
import {
  JobOnceBusyError,
  Queue,
  QueueServiceProvider,
  rateLimited,
  skipIf,
  skipUnless,
  throttleExceptions,
  withoutOverlapping,
  type JobContext,
  type JobMiddleware,
  type JobPayload,
} from './index.ts';
import { MAX_DELAY_SECONDS, QueueError, QueueSetupError } from './registry.ts';
import { QueueConnections } from './connections.ts';

const handled: string[] = [];

afterEach(() => {
  held.wait = async () => {};

  mode.fail = false;
  mode.error = new Error('service down');
  mode.act = undefined;
  mode.value = undefined;
  settled.current = Promise.withResolvers<void>();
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
const copying = (inner: JobMiddleware): JobMiddleware => ({
  handle: (context, next) => inner.handle({ ...context, job: { ...context.job } }, next),
});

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
  static readonly middleware = [
    rateLimited<typeof MultiJob>(async (payload) => [Limit.perMinute(1).by(payload.who), Limit.perHour(1).by(payload.who)]),
  ];

  handle(): void {
    handled.push('multi');
  }
}

class ReversedJob {
  static readonly job = 'rate.reversed';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [
    rateLimited<typeof ReversedJob>(async (payload) => [Limit.perHour(1).by(payload.who), Limit.perMinute(1).by(payload.who)]),
  ];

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
  static readonly middleware = [
    rateLimited<typeof MutatedJob>((payload) =>
      Object.assign(Limit.perMinute(1), {
        maxAttempts: payload.who === 'nan' ? Number.NaN : payload.who === 'string' ? ('1' as never) : 1,
        decaySeconds: payload.who === 'zero' ? 0 : 60,
      }),
    ),
  ];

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
    (job as unknown as { [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: string) => void })[JOB_RELEASE_UNCOUNTED](
      5,
      'rate-limited',
    );
  }
}

/** Gives the attempt back with a reason the events do not know. */
const oddReason: JobMiddleware = {
  handle: async (context) =>
    (context.job as unknown as { [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: string) => void })[JOB_RELEASE_UNCOUNTED](
      5,
      'busy',
    ),
};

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
  // `Limit` refuses fewer than 1 attempt when it is made; one changed afterwards must not hold the job for ever either.
  static readonly middleware = [rateLimited(Object.assign(Limit.perMinute(1), { maxAttempts: 0.5 }))];
  handle(): void {
    handled.push('half');
  }
}

/** What the breaker jobs do when `handle()` runs: fail with `error`, or first ask the job context for an outcome (`act`). */
const mode: { fail: boolean; error: Error; value: unknown; act: ((job: JobContext) => void) | undefined } = {
  fail: false,
  error: new Error('service down'),
  value: undefined,
  act: undefined,
};

function behave(name: string, job: JobContext): void {
  handled.push(name);
  mode.act?.(job);
  if (mode.fail) throw mode.value ?? mode.error;
}

/** Two errors a minute, then it waits. */
class BreakerJob {
  static readonly job = 'breaker.basic';
  static readonly schema = schema;
  static readonly tries = 5;
  static readonly maxExceptions = 3;
  static readonly middleware = [throttleExceptions({ allow: 2, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('basic', job);
  }
}

class BreakerOneTryJob {
  static readonly job = 'breaker.one-try';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('one-try', job);
  }
}

class BreakerWindowJob {
  static readonly job = 'breaker.window';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly retryFor = 100;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('window', job);
  }
}

class BreakerFilterJob {
  static readonly job = 'breaker.filter';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60, when: (error) => !(error instanceof RangeError) })];
  handle(_payload: unknown, job: JobContext): void {
    behave('filter', job);
  }
}

class BreakerThrowingFilterJob {
  static readonly job = 'breaker.throwing-filter';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [
    throttleExceptions({
      allow: 1,
      decay: 60,
      when: () => {
        throw new Error('filter broke');
      },
    }),
  ];

  handle(_payload: unknown, job: JobContext): void {
    behave('throwing-filter', job);
  }
}

class BreakerByJob {
  static readonly job = 'breaker.by';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions<typeof BreakerByJob>({ allow: 1, decay: 60, by: (payload) => payload.who })];
  handle(payload: JobPayload<typeof BreakerByJob>, job: JobContext): void {
    behave(payload.who, job);
  }
}

class BreakerBlankByJob {
  static readonly job = 'breaker.blank-by';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60, by: (() => '') as never })];
  handle(_payload: unknown, job: JobContext): void {
    behave('blank-by', job);
  }
}

/** Two breakers of one window and key: the smaller maximum decides, and one error counts once. */
class TwoBreakersJob {
  static readonly job = 'breaker.two';
  static readonly schema = schema;
  static readonly tries = 5;
  static readonly middleware = [throttleExceptions({ allow: 3, decay: 60 }), throttleExceptions({ allow: 2, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('two', job);
  }
}

class BreakerBehindRateJob {
  static readonly job = 'breaker.behind-rate';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 }), rateLimited(Limit.perMinute(1).by('inner'))];
  handle(_payload: unknown, job: JobContext): void {
    behave('behind-rate', job);
  }
}

class BreakerBehindSkipJob {
  static readonly job = 'breaker.behind-skip';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 }), skipIf(() => true)];
  handle(_payload: unknown, job: JobContext): void {
    behave('behind-skip', job);
  }
}

class BreakerUniqueJob {
  static readonly job = 'breaker.unique';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('unique', job);
  }
}

class BreakerOptionsJob {
  static readonly job = 'breaker.sync';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    behave('sync', job);
  }
}

class BreakerCopyJob {
  static readonly job = 'breaker.copy';
  static readonly schema = schema;
  static readonly tries = 1;
  // The outer breaker hands its inner twin a copy of the job context: one error still counts once.
  static readonly middleware = [
    copying(throttleExceptions({ allow: 5, decay: 60 })),
    throttleExceptions({ allow: 5, decay: 60 }),
  ];

  handle(_payload: unknown, job: JobContext): void {
    behave('copy', job);
  }
}

class BreakerOnceJob {
  static readonly job = 'breaker.once';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    handled.push('once');
    await job.once('breaker-once', () => {});
  }
}

class BreakerBusyJob {
  static readonly job = 'breaker.busy';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 1, decay: 60 })];
  handle(): void {
    handled.push('busy');
    throw new JobOnceBusyError('job.once() is busy');
  }
}

/** A `by` that answers what a JavaScript caller might: nothing, a number, an object, a promise, a blank. */
class BreakerBadByJob {
  static readonly job = 'breaker.bad-by';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [
    throttleExceptions<typeof BreakerBadByJob>({
      allow: 1,
      decay: 60,
      by: ((payload: { who: string }) =>
        ({ undef: undefined, num: 7, obj: {}, promise: Promise.resolve('x'), blank: '' })[payload.who as 'undef']) as never,
    }),
  ];

  handle(_payload: unknown, job: JobContext): void {
    behave('bad-by', job);
  }
}

class BreakerNoNextJob {
  static readonly job = 'breaker.no-next';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 }), { handle: async () => {} } satisfies JobMiddleware];
  handle(_payload: unknown, job: JobContext): void {
    behave('no-next', job);
  }
}

class BreakerBehindOverlapJob {
  static readonly job = 'breaker.behind-overlap';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 }), withoutOverlapping('k')];
  handle(_payload: unknown, job: JobContext): void {
    behave('behind-overlap', job);
  }
}

/** Calls the way back of the breaker from its own `handle()`: the job has started, so it is refused. */
class BreakerRogueJob {
  static readonly job = 'breaker.rogue';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 })];
  handle(_payload: unknown, job: JobContext): void {
    handled.push('rogue');
    (job as unknown as { [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: string) => void })[JOB_RELEASE_UNCOUNTED](
      5,
      'throttled',
    );
  }
}

/** Resolves when the attempt of a long job has left every layer, the breaker's counting included: a test waits for it, not for a time. */
const settled: { current: PromiseWithResolvers<void> } = { current: Promise.withResolvers<void>() };
const observing: JobMiddleware = {
  handle: async (_context, next) => {
    try {
      await next();
    } finally {
      settled.current.resolve();
    }
  },
};

/** Waits at the gate of its label until it is released or its signal aborts, then fails with the reason (or, for a wrapping job, with an error of its own). */
async function waitAtGate(label: string, job: JobContext, wrap: boolean): Promise<void> {
  gate.enter(label, job.attempt);
  const aborted = new Promise<never>((_, reject) =>
    job.signal.addEventListener('abort', () => reject(wrap ? new Error('wrapped') : (job.signal.reason as Error)), {
      once: true,
    }),
  );

  try {
    await Promise.race([gate.latch(label).promise, aborted]);
  } finally {
    gate.running--;
  }
}

class BreakerLongJob {
  static readonly job = 'breaker.long';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly timeout = 60;
  static readonly middleware = [observing, throttleExceptions({ allow: 1, decay: 600 })];
  handle(payload: JobPayload<typeof BreakerLongJob>, job: JobContext): Promise<void> {
    return waitAtGate(payload.who, job, false);
  }
}

class BreakerLongWrapJob {
  static readonly job = 'breaker.long-wrap';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly timeout = 60;
  static readonly middleware = [observing, throttleExceptions({ allow: 1, decay: 600 })];
  handle(payload: JobPayload<typeof BreakerLongWrapJob>, job: JobContext): Promise<void> {
    return waitAtGate(payload.who, job, true);
  }
}

/** The job's own timeout: its error is the job's, and it counts. */
class BreakerTimeoutJob {
  static readonly job = 'breaker.timeout';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly timeout = 1;
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 600 })];
  handle(payload: JobPayload<typeof BreakerTimeoutJob>, job: JobContext): Promise<void> {
    return waitAtGate(payload.who, job, false);
  }
}

const jobs = [
  BreakerCopyJob,
  BreakerOnceJob,
  BreakerBusyJob,
  BreakerBadByJob,
  BreakerNoNextJob,
  BreakerBehindOverlapJob,
  BreakerRogueJob,
  BreakerLongJob,
  BreakerLongWrapJob,
  BreakerTimeoutJob,
  BreakerJob,
  BreakerOneTryJob,
  BreakerWindowJob,
  BreakerFilterJob,
  BreakerThrowingFilterJob,
  BreakerByJob,
  BreakerBlankByJob,
  TwoBreakersJob,
  BreakerBehindRateJob,
  BreakerBehindSkipJob,
  BreakerUniqueJob,
  BreakerOptionsJob,
  RogueJob,
  OddReasonJob,
  EmptyListJob,
  HalfJob,
  HeartbeatJob,
  CopiedJob,
  MultiJob,
  ReversedJob,
  TieJob,
  NoneFirstJob,
  ReadAheadJob,
  WideJob,
  TenJob,
  MutatedJob,
  LimitedJob,
  OneTryJob,
  WindowJob,
  ExceptionJob,
  TwinJob,
  NoLimitJob,
  UnlimitedJob,
  TwoLimitsJob,
  SkippingJob,
  AsyncSkippingJob,
];

async function app(
  env: Record<string, string> = {},
  providers: readonly unknown[] = [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider],
  logger: Logger = silent,
): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-rate-limits-'),
      discover: false,
      providers: providers as never,
      modules: [{ name: 'test', jobs }],
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        NODE_ENV: 'test',
        CACHE_DRIVER: 'memory',
        ...env,
      },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, logger);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

/** A worker over the memory driver and the app's memory cache; the events it emitted are kept. */
async function rig(options: { cache?: () => Promise<Cache>; wrap?: (real: Cache) => Cache; driver?: MemoryQueueDriver } = {}) {
  const application = await app();
  const events: JobEvent[] = [];
  const warned: string[] = [];
  const logged: string[] = [];
  const capture: Logger = {
    ...silent,
    warn: (message: string) => void warned.push(message),
    info: (message: string) => void logged.push(message),
    child: () => capture,
  };
  const driver = options.driver ?? new MemoryQueueDriver({ clock: application.clock });
  const made = setup(application, driver, {
    clock: application.clock,
    logger: capture,
    cache: options.cache ?? (async () => options.wrap?.(application.container.make(Cache)) ?? application.container.make(Cache)),
    events: async (event) => void events.push(event),
  });
  const run = () => made.worker.run({ queues: ['default'], stopWhenEmpty: true });
  const reasons = () => events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.reason);

  return { ...made, application, driver, events, run, reasons, warned, logged, cache: application.container.make(Cache) };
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
    expect(await run()).toMatchObject({ released: 0 });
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
    expect(await run()).toMatchObject({ released: 0 });
    expect(handled).toHaveLength(3);
    expect(await cache.get('queue:rate:rate.unlimited/0/')).toBeUndefined();
  });

  it('fails the attempt, without calling handle(), when the cache fails', async () => {
    const broken = {
      increment: async () => {
        throw new Error('cache is down');
      },
      ttlSeconds: async () => undefined,
    } as unknown as Cache;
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
    const made = setup(application, driver, {
      clock: application.clock,
      retryAfterSeconds: 1,
      heartbeat: true,
      cache: async () => application.container.make(Cache),
    });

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
    const context = {
      payload: {},
      job: { name: 'rate.race', [JOB_RELEASE_UNCOUNTED]: () => {} },
      cache: async () => cache,
    } as never;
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
    const context = {
      payload: {},
      job: { name: 'rate.floor', [JOB_RELEASE_UNCOUNTED]: release },
      cache: async () => stub,
    } as never;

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
    const made = setup(application, new MemoryQueueDriver({ clock: application.clock }), {
      clock: application.clock,
      cache: () => application.container.make(QueueConnections).cache(),
      events: async (event) => void events.push(event),
    });

    await made.push('rate.one-try', {});
    expect(await made.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    const error = events.find((event): event is JobFailed => event instanceof JobFailed)?.error;

    expect(error).toBeInstanceOf(QueueSetupError);
    expect(error?.message).toContain('rateLimited()');
    expect(error?.message).toContain('CacheServiceProvider');
  });

  it.each(['nan', 'string', 'zero'])(
    'fails the attempt for a Limit changed after it was made (%s), and does not count',
    async (who) => {
      const { application, push, run, events, cache } = await rig();

      await using _ = application;
      await push('rate.mutated', { who });
      expect(await run()).toMatchObject({ failed: 1 });
      expect(handled).toEqual([]);
      expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error).toBeInstanceOf(QueueError);
      expect(await cache.get('queue:rate:rate.mutated/60/')).toBeUndefined();
    },
  );

  it.each([
    ['an empty list', 'rate.empty-list', 'needs at least one Limit'],
    ['a limit below one attempt', 'rate.half', 'whose numbers were changed into ones it could not have been made with'],
  ])('fails the attempt for %s, without calling handle(), instead of holding the job for ever', async (_name, job, message) => {
    const { application, driver, push, run, events } = await rig();

    await using _ = application;
    await push(job, {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    expect(driver.entries()).toEqual([]);
    const error = events.find((event): event is JobFailed => event instanceof JobFailed)?.error;

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain(message);
  });

  it.each([
    ['a function that answers an empty list', () => []],
    ['a list with a hole', () => Object.assign([Limit.perMinute(1)], { length: 2 })],
  ])('fails the attempt for %s', async (_name, answer) => {
    const context = {
      payload: {},
      job: { name: 'x', [JOB_RELEASE_UNCOUNTED]: () => {} },
      cache: async () => ({ increment: async () => 1 }),
    } as never;
    const given = answer();

    await expect(rateLimited(given as never).handle(context, async () => {})).rejects.toThrow(QueueError);
    await expect(rateLimited((() => answer()) as never).handle(context, async () => {})).rejects.toThrow(QueueError);
  });

  it('names a Limit changed after it was made as that, not as an object, and does not count', async () => {
    const increment = vi.fn(async () => 1);
    const context = {
      payload: {},
      job: { name: 'x', [JOB_RELEASE_UNCOUNTED]: () => {} },
      cache: async () => ({ increment }),
    } as never;
    const changed = Object.assign(Limit.perMinute(1), { decaySeconds: 0 });
    const error = await rateLimited(changed)
      .handle(context, async () => {})
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('whose numbers were changed into ones it could not have been made with');
    expect(increment).not.toHaveBeenCalled();
  });

  it('fails the attempt for a list in a list, and does not count', async () => {
    const increment = vi.fn(async () => 1);
    const context = {
      payload: {},
      job: { name: 'x', [JOB_RELEASE_UNCOUNTED]: () => {} },
      cache: async () => ({ increment }),
    } as never;
    const error = await rateLimited([[Limit.perMinute(1)]] as never)
      .handle(context, async () => {})
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('not a list.');
    expect(increment).not.toHaveBeenCalled();
  });

  it('refuses the way back once the job has started, and for a reason it does not know', async () => {
    const { application, driver, push, run, events } = await rig();

    await using _ = application;
    await push('rate.rogue', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(events.find((event): event is JobFailed => event instanceof JobFailed)?.error.message).toContain(
      'has started its job',
    );
    expect(driver.entries()).toEqual([]);
    await push('rate.odd-reason', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(events.filter((event): event is JobFailed => event instanceof JobFailed).at(-1)?.error.message).toContain(
      "'rate-limited' or 'throttled' only",
    );
    expect(handled).toEqual(['rogue']);
  });

  it('fails with the message that says so when the job context has no way to give the attempt back', async () => {
    const context = {
      payload: {},
      job: { name: 'rate.bare' },
      cache: async () => ({ increment: async () => 99, ttlSeconds: async () => 30 }),
    } as never;
    const error = await rateLimited(Limit.perMinute(1))
      .handle(context, async () => {})
      .catch((thrown: unknown) => thrown);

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
    const delays = () =>
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds);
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
    expect(
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds),
    ).toEqual([60]);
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
    [
      'two limits a payload made the same, the stricter one first',
      (payload: { who: string }) => [Limit.perMinute(1).by(payload.who), Limit.perMinute(3).by(payload.who)],
    ],
    [
      'two limits a payload made the same, the stricter one second',
      (payload: { who: string }) => [Limit.perMinute(3).by(payload.who), Limit.perMinute(1).by(payload.who)],
    ],
  ])('counts a shared counter once per attempt, against the smallest maximum, when %s share it', async (_name, limits) => {
    const { application, cache } = await rig();

    await using _ = application;
    const middleware = rateLimited<{ readonly schema: typeof schema }>(limits as never);
    const release = vi.fn();
    const context = {
      payload: { who: 'k', skip: false },
      job: { name: 'rate.shared', [JOB_RELEASE_UNCOUNTED]: release },
      cache: async () => cache,
    } as never;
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
    const context = {
      payload: {},
      job: { name: 'rate.shared-hour', [JOB_RELEASE_UNCOUNTED]: release },
      cache: async () => cache,
    } as never;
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
    expect(
      events.filter((event): event is JobProcessed => event instanceof JobProcessed).map((event) => event.discarded),
    ).toEqual([true, false]);
  });

  it('takes an async condition, and skipUnless skips on false', async () => {
    const { application, push, run, events } = await rig();

    await using _ = application;
    await push('rate.async-skipping', { skip: true });
    await push('rate.async-skipping', { skip: false });
    expect(await run()).toMatchObject({ failed: 0 });
    expect(handled).toEqual(['async-skipping']);
    expect(
      events.filter((event): event is JobProcessed => event instanceof JobProcessed).map((event) => event.discarded),
    ).toEqual([true, false]);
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

  it.each([undefined, 'false', 1, null])(
    'fails the attempt for a condition that answers %s: neither skipped nor run',
    async (answer) => {
      const discard = vi.fn();
      const next = vi.fn();
      const context = { payload: {}, job: { name: 'x', discard } } as never;

      await expect(skipIf((() => answer) as never).handle(context, next)).rejects.toThrow(QueueError);
      await expect(skipUnless((async () => answer) as never).handle(context, next)).rejects.toThrow('must return true or false');
      expect(discard).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    },
  );
});

/** The app's cache with some of its answers replaced — the rest is the real one. */
function cacheWith(real: Cache, replaced: Record<string, unknown>): Cache {
  return {
    get: (key: string) => real.get(key),
    increment: (key: string, by?: number, ttl?: number) => real.increment(key, by, ttl),
    ttlSeconds: (key: string) => real.ttlSeconds(key),
    forget: (key: string) => real.forget(key),
    has: (key: string) => real.has(key),
    ...replaced,
  } as unknown as Cache;
}

describe('throttleExceptions()', () => {
  const failures = (events: JobEvent[]) => events.filter((event): event is JobFailed => event instanceof JobFailed);

  it('retries the errors normally, then holds the job back without using a try, and runs it again when the window has passed', async () => {
    const { application, driver, push, run, reasons, cache } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.basic', {}, { tries: 5, maxExceptions: 3 });
    // Two errors: each attempt counts and is retried; the third finds the breaker open and runs nothing.
    expect(await run()).toMatchObject({ released: 3, failed: 0 });
    expect(handled).toEqual(['basic', 'basic']);
    expect(reasons()).toEqual(['error', 'error', 'throttled']);
    expect(driver.entries()).toMatchObject([{ attempts: 2 }]);
    expect(JSON.parse(driver.entries()[0]!.payload).exceptions, 'the wait is no exception').toBe(2);
    expect(await cache.get('queue:exceptions:breaker.basic/60/')).toBe(2);
    expect(driver.entries()[0]!.availableAt).toBe(application.clock.now() + 60_000);
    // Held back again while the window lasts, still without using a try.
    application.clock.travel({ seconds: 30 });
    expect(await run()).toMatchObject({ released: 0 });
    application.clock.travel({ seconds: 30 });
    mode.fail = false;
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['basic', 'basic', 'basic']);
    expect(driver.entries()).toEqual([]);
  });

  it('reports the wait on JobReleased: the rest of the window, at least one second', async () => {
    const { application, push, run, events, cache } = await rig();

    await using _ = application;
    await push('breaker.basic', {}, { tries: 5 });
    await cache.increment('queue:exceptions:breaker.basic/60/', 2, 60);
    await run();
    application.clock.travel({ seconds: 59.5 });
    await push('breaker.basic', {}, { tries: 5 });
    await run();
    const released = events.filter((event): event is JobReleased => event instanceof JobReleased);

    expect(released.map((event) => event.delaySeconds)).toEqual([60, 1]);
  });

  it('clears the count after a clean run', async () => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.basic/60/', 1, 60);
    await push('breaker.basic', {}, { tries: 5 });
    await run();
    expect(handled).toEqual(['basic']);
    expect(await cache.get('queue:exceptions:breaker.basic/60/')).toBeUndefined();
  });

  it('never fails a job of one try for waiting, however often it waits', async () => {
    const { application, driver, push, run, cache, reasons } = await rig();

    await using _ = application;
    await push('breaker.one-try', {});
    for (let round = 0; round < 4; round++) {
      await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
      expect(await run()).toMatchObject({ released: 1, failed: 0 });
      expect(driver.entries()).toMatchObject([{ attempts: 0 }]);
      application.clock.travel({ seconds: 60 });
    }

    expect(reasons()).toEqual(['throttled', 'throttled', 'throttled', 'throttled']);
    expect(handled).toEqual([]);
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['one-try']);
  });

  it('fails a job whose retryFor ends before the window does', async () => {
    const { application, push, run, cache, events } = await rig();

    await using _ = application;
    await push('breaker.window', {}, { tries: 1, retryFor: 100, dispatchedAt: application.clock.now() });
    await cache.increment('queue:exceptions:breaker.window/60/', 1, 60);
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    application.clock.travel({ seconds: 60 });
    await cache.increment('queue:exceptions:breaker.window/60/', 1, 60);
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(failures(events)[0]?.error.message).toContain('retryFor');
    expect(handled).toEqual([]);
  });

  it('counts only the errors `when` accepts: the others are thrown as usual and not counted', async () => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    mode.fail = true;
    mode.error = new RangeError('expected');
    await push('breaker.filter', {}, { tries: 3 });
    expect(await run()).toMatchObject({ released: 2, failed: 1 });
    expect(handled).toEqual(['filter', 'filter', 'filter']);
    expect(reasons()).toEqual(['error', 'error']);
    expect(await cache.get('queue:exceptions:breaker.filter/60/')).toBeUndefined();
    mode.error = new Error('counted');
    await push('breaker.filter', {}, { tries: 3 });
    await run();
    expect(await cache.get('queue:exceptions:breaker.filter/60/')).toBe(1);
  });

  it('counts the error when its `when` filter throws, and still throws the job error', async () => {
    const { application, push, run, cache, events } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.throwing-filter', {}, { tries: 1 });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await cache.get('queue:exceptions:breaker.throwing-filter/60/')).toBe(1);
    expect(failures(events)[0]?.error).toBe(mode.error);
  });

  it('counts keys apart', async () => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.by', { who: 'a' }, { tries: 3 });
    await run();
    expect(await cache.get('queue:exceptions:breaker.by/60/a')).toBe(1);
    mode.fail = false;
    await push('breaker.by', { who: 'b' }, { tries: 3 });
    await run();
    expect(handled).toEqual(['a', 'b']);
    expect(reasons()).toEqual(['error', 'throttled']);
    await push('breaker.by', { who: 'a' }, { tries: 3 });
    await run();
    expect(handled, 'a is still open').toEqual(['a', 'b']);
  });

  it('counts an error of two breakers with the same window and key once, against the smaller maximum', async () => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.two', {}, { tries: 5 });
    expect(await run()).toMatchObject({ released: 3, failed: 0 });
    // Two errors, not four: the smaller maximum (2) opened it after exactly two, and the counter says so.
    expect(handled).toEqual(['two', 'two']);
    expect(reasons()).toEqual(['error', 'error', 'throttled']);
    expect(await cache.get('queue:exceptions:breaker.two/60/')).toBe(2);
  });

  it.each([
    [
      'rateLimited() holds the attempt back',
      'breaker.behind-rate',
      async (cache: Cache) => cache.increment('queue:rate:breaker.behind-rate/60/inner', 1, 60),
      'rate-limited',
    ],
    ['skipIf() discards the job', 'breaker.behind-skip', async () => {}, undefined],
    ['a middleware neither calls next() nor asks for anything', 'breaker.no-next', async () => {}, undefined],
    [
      'withoutOverlapping() finds its key taken',
      'breaker.behind-overlap',
      async (cache: Cache) => void (await cache.lock('queue:overlap:breaker.behind-overlap:k', 60, 'someone else').get()),
      'job',
    ],
  ])('does not clear the count when an inner middleware halts the attempt: %s', async (_name, job, prepare, reason) => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    await cache.increment(`queue:exceptions:${job}/60/`, 1, 60);
    await prepare(cache);
    await push(job, {}, { tries: 3 });
    await run();
    expect(handled).toEqual([]);
    expect(reasons()).toEqual(reason === undefined ? [] : [reason]);
    expect(await cache.get(`queue:exceptions:${job}/60/`)).toBe(1);
  });

  it.each([
    ['job.release()', (job: JobContext) => job.release(1)],
    ['job.fail()', (job: JobContext) => job.fail('gave up')],
    ['job.discard()', (job: JobContext) => job.discard('not needed')],
  ])('does not clear the count when the job ends its attempt with %s', async (_name, act) => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.basic/60/', 1, 60);
    mode.act = act;
    await push('breaker.basic', {}, { tries: 5 });
    await run();
    expect(handled).toEqual(['basic']);
    expect(await cache.get('queue:exceptions:breaker.basic/60/')).toBe(1);
  });

  it('counts the error a job throws after it asked for a release, and does not clear the count', async () => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    mode.fail = true;
    mode.act = (job) => job.release(1);
    await push('breaker.one-try', {});
    await run();
    expect(await cache.get('queue:exceptions:breaker.one-try/60/')).toBe(1);
  });

  it('keeps the job a success when the cache cannot forget the count', async () => {
    const { application, push, run, events, driver } = await rig({
      wrap: (real) =>
        cacheWith(real, {
          forget: async () => {
            throw new Error('forget failed');
          },
        }),
    });

    await using _ = application;
    await push('breaker.basic', {}, { tries: 5 });
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['basic']);
    expect(driver.entries()).toEqual([]);
    expect(failures(events)).toEqual([]);
  });

  it.each([
    ['a text', 'many'],
    ['an object', { count: 3 }],
    ['a fraction', 1.5],
    ['a negative number', -1],
    ['NaN', Number.NaN],
    ['true', true],
  ])('fails the attempt, without calling handle(), when the cache answers its read with %s', async (_name, answer) => {
    const { application, push, run, events } = await rig({ wrap: (real) => cacheWith(real, { get: async () => answer }) });

    await using _ = application;
    await push('breaker.one-try', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    expect(failures(events)[0]?.error).toBeInstanceOf(QueueError);
  });

  it('lets the job run when the cache has no count for its key (undefined or null)', async () => {
    for (const answer of [undefined, null]) {
      const { application, push, run } = await rig({ wrap: (real) => cacheWith(real, { get: async () => answer }) });

      await using _ = application;
      await push('breaker.one-try', {});
      expect(await run()).toMatchObject({ released: 0, failed: 0 });
    }

    expect(handled).toEqual(['one-try', 'one-try']);
  });

  it('fails the attempt, without calling handle(), when the cache fails on the read', async () => {
    const { application, push, run, events } = await rig({
      wrap: (real) =>
        cacheWith(real, {
          get: async () => {
            throw new Error('cache is down');
          },
        }),
    });

    await using _ = application;
    await push('breaker.one-try', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(failures(events)[0]?.error.message).toBe('cache is down');
  });

  const cacheAnswers = [
    [
      'throws',
      async () => {
        throw new Error('cache is down');
      },
      'cache is down',
    ],
    ['answers undefined', async () => undefined, 'did not answer'],
    ['answers zero', async () => 0, 'did not answer'],
    ['answers a text', async () => '1', 'did not answer'],
  ] as const;

  it.each(cacheAnswers)(
    'retries the job as usual, with its own error untouched, when the cache %s on the increment, and logs the cache once',
    async (_name, increment, text) => {
      const { application, push, run, reasons, warned, driver } = await rig({ wrap: (real) => cacheWith(real, { increment }) });

      await using _ = application;
      mode.fail = true;
      const before = Object.getOwnPropertyNames(mode.error).sort();

      await push('breaker.basic', {}, { tries: 3, backoff: [60] });
      expect(await run()).toMatchObject({ released: 1, failed: 0 });
      expect(reasons()).toEqual(['error']);
      expect(driver.entries()).toMatchObject([{ attempts: 1 }]);
      expect('cause' in mode.error, 'the job error got no cause').toBe(false);
      expect(Object.getOwnPropertyNames(mode.error).sort()).toEqual(before);
      expect(warned.filter((line) => line.includes('bookkeeping'))).toHaveLength(1);
      expect(warned.find((line) => line.includes('bookkeeping'))).toContain(text);
    },
  );

  it.each(cacheAnswers)(
    'throws the job error itself, not the cache error, when the cache %s on the increment',
    async (_name, increment) => {
      const { application, push, run, events } = await rig({ wrap: (real) => cacheWith(real, { increment }) });

      await using _ = application;
      mode.fail = true;
      await push('breaker.one-try', {});
      expect(await run()).toMatchObject({ failed: 1 });
      expect(failures(events)[0]?.error).toBe(mode.error);
    },
  );

  it.each([
    ['a frozen error', () => Object.freeze(new Error('frozen')), true],
    ['an error with a cause of its own', () => new Error('with cause', { cause: new Error('own') }), true],
    ['a text', () => 'plain text', false],
    ['an object that is no error', () => ({ code: 7 }), false],
  ])('logs the cache error and leaves %s as it was', async (_name, make, isError) => {
    const { application, push, run, warned } = await rig({
      wrap: (real) =>
        cacheWith(real, {
          increment: async () => {
            throw new Error('cache is down');
          },
        }),
    });

    await using _ = application;
    const thrown = make();

    if (isError) mode.error = thrown as Error;
    else mode.value = thrown;
    mode.fail = true;
    await push('breaker.basic', {}, { tries: 3, backoff: [60] });
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    expect(thrown).toBe(isError ? mode.error : mode.value);
    if (isError) expect(((thrown as Error).cause as Error | undefined)?.message).not.toBe('cache is down');
    expect(warned.filter((line) => line.includes('bookkeeping') && line.includes('cache is down'))).toHaveLength(1);
  });

  it('hands a text or an object that the job throws to `when` as an Error, and counts it when when says so', async () => {
    const seen: unknown[] = [];
    const { application, cache } = await rig();

    await using _ = application;
    const middleware = throttleExceptions({ allow: 5, decay: 60, when: (error) => (seen.push(error), error instanceof Error) });
    const context = { payload: {}, job: { name: 'rate.text' }, cache: async () => cache } as never;

    await expect(
      middleware.handle(context, async () => {
        throw 'plain text';
      }),
    ).rejects.toBe('plain text');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Error);
    expect((seen[0] as Error).message).toBe('plain text');
    expect(await cache.get('queue:exceptions:rate.text/60/')).toBe(1);
  });

  it('keeps the unique lock of a job held back, until its handle() runs', async () => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    const lock = 'queue:unique:breaker.unique:report';
    const unique = { lock, key: 'report', for: 600, until: 'processing' };
    const record = await push('breaker.unique', {}, { tries: 3, unique });

    expect(await cache.lock(lock, 600, record.uuid).get()).toBe(true);
    await cache.increment('queue:exceptions:breaker.unique/60/', 1, 60);
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    expect(handled).toEqual([]);
    expect(await cache.lock(lock, 600, 'another').get(), 'still held by the job').toBe(false);
    application.clock.travel({ seconds: 60 });
    expect(await run()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['unique']);
    expect(await cache.lock(lock, 600, 'another').get(), 'freed when handle() ran').toBe(true);
  });

  it('fails the attempt for a by that gives no text, without running the job', async () => {
    const { application, push, run, events } = await rig();

    await using _ = application;
    await push('breaker.blank-by', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(failures(events)[0]?.error).toBeInstanceOf(QueueError);
  });

  it('fails a job on the sync connection behind an open breaker', async () => {
    const application = await app({ QUEUE_DRIVER: 'sync' });

    await using _ = application;
    const queue = application.container.make(Queue);

    mode.fail = true;
    await expect(queue.dispatch(BreakerOptionsJob, {})).rejects.toBe(mode.error);
    await expect(queue.dispatch(BreakerOptionsJob, {})).rejects.toThrow(QueueError);
    await expect(queue.dispatch(BreakerOptionsJob, {})).rejects.toThrow('paused after too many errors');
    expect(handled).toEqual(['sync']);
  });

  it('fails with the setup error that names the cache when the app has no cache provider', async () => {
    const application = await app({}, [DatabaseServiceProvider, QueueServiceProvider]);

    await using _ = application;
    const events: JobEvent[] = [];
    const made = setup(application, new MemoryQueueDriver({ clock: application.clock }), {
      clock: application.clock,
      cache: () => application.container.make(QueueConnections).cache(),
      events: async (event) => void events.push(event),
    });

    await made.push('breaker.one-try', {});
    expect(await made.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual([]);
    const error = events.find((event): event is JobFailed => event instanceof JobFailed)?.error;

    expect(error).toBeInstanceOf(QueueSetupError);
    expect(error?.message).toContain('throttleExceptions()');
    expect(error?.message).toContain('CacheServiceProvider');
  });

  it('refuses the way back once handle() has started, whatever its caller says', async () => {
    const { application, push, run, events } = await rig();

    await using _ = application;
    await push('breaker.rogue', {});
    expect(await run()).toMatchObject({ released: 0, failed: 1 });
    expect(handled).toEqual(['rogue']);
    expect(failures(events)[0]?.error.message).toContain('has started its job');
  });

  it('fails outside a worker without a way back', async () => {
    const context = {
      payload: {},
      job: { name: 'x' },
      cache: async () => ({ get: async () => 5, ttlSeconds: async () => 30 }),
    } as never;
    const error = await throttleExceptions({ allow: 1, decay: 60 })
      .handle(context, async () => {})
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('found no way to give the attempt back');
  });

  it.each([
    ['allow 0', { allow: 0, decay: 60 }],
    ['a fractional allow', { allow: 1.5, decay: 60 }],
    ['a text allow', { allow: '2', decay: 60 }],
    ['no allow', { decay: 60 }],
    ['decay 0', { allow: 1, decay: 0 }],
    ['a fractional decay', { allow: 1, decay: 0.5 }],
    ['a negative decay', { allow: 1, decay: -5 }],
    ['a decay above the longest span', { allow: 1, decay: MAX_DELAY_SECONDS + 1 }],
    ['a text decay', { allow: 1, decay: 'soon' }],
    ['no decay', { allow: 1 }],
    ['an empty by', { allow: 1, decay: 60, by: '' }],
    ['a number by', { allow: 1, decay: 60, by: 7 }],
    ['a text when', { allow: 1, decay: 60, when: 'always' }],
    ['no options', undefined],
  ])('refuses %s when the job is defined', (_name, options) => {
    expect(() => throttleExceptions(options as never)).toThrow(QueueError);
  });

  it('accepts a duration for decay, and the longest span', () => {
    expect(() => throttleExceptions({ allow: 1, decay: { minutes: 5 } })).not.toThrow();
    expect(() => throttleExceptions({ allow: 1, decay: MAX_DELAY_SECONDS })).not.toThrow();
  });
});

describe('throttleExceptions() in detail', () => {
  const failures = (events: JobEvent[]) => events.filter((event): event is JobFailed => event instanceof JobFailed);

  it('counts an error once when a middleware hands the next layer a copy of the job context', async () => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.copy', {});
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await cache.get('queue:exceptions:breaker.copy/60/')).toBe(1);
  });

  it('counts an error of an uncopied breaker once as well (control)', async () => {
    const { application, push, run, cache } = await rig();

    await using _ = application;
    mode.fail = true;
    await push('breaker.one-try', {});
    await run();
    expect(await cache.get('queue:exceptions:breaker.one-try/60/')).toBe(1);
  });

  it('never counts a busy job.once() — the attempt goes back as busy and the count stays empty', async () => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    const held = cache.lock('queue:once-lock:breaker-once', 60);

    expect(await held.get()).toBe(true);
    await push('breaker.once', {}, { tries: 3 });
    expect(await run()).toMatchObject({ released: 1, failed: 0 });
    await held.release();
    expect(reasons()).toEqual(['busy']);
    expect(handled).toEqual(['once']);
    expect(await cache.get('queue:exceptions:breaker.once/60/')).toBeUndefined();
  });

  it('never counts a JobOnceBusyError thrown by the job itself', async () => {
    const { application, push, run, cache, reasons } = await rig();

    await using _ = application;
    await push('breaker.busy', {}, { tries: 3 });
    await run();
    expect(reasons()).toEqual(['busy']);
    expect(await cache.get('queue:exceptions:breaker.busy/60/')).toBeUndefined();
  });

  it.each([
    ['undefined', 'undef'],
    ['a number', 'num'],
    ['an object', 'obj'],
    ['a promise', 'promise'],
    ['an empty text', 'blank'],
  ])('fails the attempt, without handle(), when a by function answers %s', async (_name, who) => {
    const { application, push, run, events, cache } = await rig();

    await using _ = application;
    await push('breaker.bad-by', { who });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(handled).toEqual([]);
    expect(failures(events)[0]?.error).toBeInstanceOf(QueueError);
    expect(await cache.get('queue:exceptions:breaker.bad-by/60/')).toBeUndefined();
  });

  it('rounds a duration to the millisecond: four and a tenth minutes are 246 seconds, and the key says so', async () => {
    const { application, cache } = await rig();

    await using _ = application;
    const middleware = throttleExceptions({ allow: 1, decay: { minutes: 4.1 } });
    const context = { payload: {}, job: { name: 'breaker.round' }, cache: async () => cache } as never;

    await expect(
      middleware.handle(context, async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
    expect(await cache.get('queue:exceptions:breaker.round/246/')).toBe(1);
  });

  it('refuses a duration that is not whole seconds after rounding', () => {
    expect(() => throttleExceptions({ allow: 1, decay: 1.5 })).toThrow(QueueError);
    expect(() => throttleExceptions({ allow: 1, decay: { minutes: 4.1 } })).not.toThrow();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['zero', 0],
    ['NaN', Number.NaN],
  ])('waits the whole window when the cache cannot say how long the count has left (%s)', async (_name, ttl) => {
    const { application, push, run, events, cache } = await rig({
      wrap: (real) => cacheWith(real, { ttlSeconds: async () => ttl }),
    });

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
    await push('breaker.one-try', {});
    expect(await run()).toMatchObject({ released: 1 });
    expect(
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds),
    ).toEqual([60]);
  });

  it('waits one second when the count ended since it was read and the cache has no time left for it', async () => {
    const { application, push, run, events, cache } = await rig({
      wrap: (real) => cacheWith(real, { ttlSeconds: async () => undefined }),
    });

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
    await push('breaker.one-try', {});
    // The window ends between the read and the question for its time left.
    const real = cache.get.bind(cache);

    vi.spyOn(cache, 'get').mockImplementation(async (key: string) => {
      const value = await real(key);

      await cache.forget(key);

      return value;
    });
    expect(await run()).toMatchObject({ released: 1 });
    expect(
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds),
    ).toEqual([1]);
  });

  it.each([0.4, 0.001])('waits one second at least when the time left is %s seconds', async (ttl) => {
    const { application, push, run, events, cache } = await rig({
      wrap: (real) => cacheWith(real, { ttlSeconds: async () => ttl }),
    });

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
    await push('breaker.one-try', {});
    await run();
    expect(
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds),
    ).toEqual([1]);
  });

  it('waits the time left as it is, fractions kept, like rateLimited()', async () => {
    const { application, push, run, events, cache } = await rig({
      wrap: (real) => cacheWith(real, { ttlSeconds: async () => 2.4 }),
    });

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
    await push('breaker.one-try', {});
    await run();
    expect(
      events.filter((event): event is JobReleased => event instanceof JobReleased).map((event) => event.delaySeconds),
    ).toEqual([2.4]);
  });

  it('says in its log line why an attempt went back: rate limited, or paused after errors', async () => {
    const { application, push, run, logged, cache } = await rig();

    await using _ = application;
    await cache.increment('queue:exceptions:breaker.one-try/60/', 1, 60);
    await cache.increment('queue:rate:rate.one-try/60/shared', 1, 60);
    await push('breaker.one-try', {});
    await push('rate.one-try', {});
    await run();
    expect(logged.filter((line) => line.includes('breaker.one-try') && line.includes('paused after errors'))).toHaveLength(1);
    expect(logged.filter((line) => line.includes('rate.one-try') && line.includes('rate limited'))).toHaveLength(1);
    expect(logged.filter((line) => line.includes('breaker.one-try') && line.includes('rate limited'))).toEqual([]);
  });

  it('logs a warning on the sync connection too when the cache cannot count an error, and throws the job error as it was', async () => {
    const warned: string[] = [];
    const capture: Logger = { ...silent, warn: (message: string) => void warned.push(message), child: () => capture };
    const application = await app({ QUEUE_DRIVER: 'sync' }, undefined, capture);

    await using _ = application;
    const real = application.container.make(Cache);

    vi.spyOn(real, 'increment').mockRejectedValue(new Error('cache is down'));
    mode.fail = true;
    await expect(application.container.make(Queue).dispatch(BreakerOptionsJob, {})).rejects.toBe(mode.error);
    expect(warned.filter((line) => line.includes('bookkeeping') && line.includes('cache is down'))).toHaveLength(1);
    expect('cause' in mode.error).toBe(false);
  });

  it('turns a dispatch with the unique key of a held-back job away, and takes it again once the job has run', async () => {
    const application = await app();

    await using _ = application;
    const queue = application.container.make(Queue);
    const cache = application.container.make(Cache);
    const worker = () =>
      application.container
        .make(QueueConnections)
        .worker('database', 10)
        .run({ queues: ['default'], stopWhenEmpty: true });

    expect(await queue.dispatch(BreakerUniqueJob, {}, { unique: 'report', uniqueUntil: 'processing' })).toEqual(
      expect.any(String),
    );
    await cache.increment('queue:exceptions:breaker.unique/60/', 1, 60);
    expect(await worker()).toMatchObject({ released: 1, failed: 0 });
    expect(handled).toEqual([]);
    expect(await queue.dispatch(BreakerUniqueJob, {}, { unique: 'report', uniqueUntil: 'processing' })).toBeUndefined();
    application.clock.travel({ seconds: 60 });
    expect(await worker()).toMatchObject({ released: 0, failed: 0 });
    expect(handled).toEqual(['unique']);
    expect(await queue.dispatch(BreakerUniqueJob, {}, { unique: 'report', uniqueUntil: 'processing' })).toEqual(
      expect.any(String),
    );
  });
});

/** A worker that renews claims every second (a real clock for the renewals), over the app's cache: for attempts that end without the job failing. */
async function interrupting() {
  const application = await app();
  const driver = new SpyDriver({ retryAfterSeconds: 1 });
  const events: JobEvent[] = [];
  const made = setup(application, driver, {
    retryAfterSeconds: 1,
    heartbeat: true,
    cache: async () => application.container.make(Cache),
    events: async (event) => void events.push(event),
  });

  return { ...made, application, driver, events, cache: application.container.make(Cache) };
}

describe('throttleExceptions() when the attempt ends without the job failing', () => {
  /** The wrapped error or the reason itself: the job's value says nothing, the state of the attempt does. */
  it.each([
    ['the job passes the abort on', 'breaker.long'],
    ['the job wraps the abort in an error of its own', 'breaker.long-wrap'],
  ])('does not count an error after the claim was lost, when %s', async (_name, job) => {
    const { application, driver, push, worker, cache } = await interrupting();

    await using _ = application;
    driver.onExtend = () => false;
    await push(job, { who: 'lost' }, { tries: 3 });
    const result = await worker.run({ queues: ['default'], stopWhenEmpty: true });

    expect(result).toMatchObject({ failed: 0, released: 0 });
    await settled.current.promise;
    expect(await cache.get(`queue:exceptions:${job}/600/`)).toBeUndefined();
  });

  it.each([
    ['the job passes the abort on', 'breaker.long'],
    ['the job wraps the abort in an error of its own', 'breaker.long-wrap'],
  ])('does not count an error after the worker was told to stop, when %s', async (_name, job) => {
    const { application, driver, push, worker, cache } = await interrupting();

    await using _ = application;
    await push(job, { who: 'stopped' }, { tries: 3 });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], stopWhenEmpty: false, stopTimeout: 0.05, signal: stop.signal });

    await gate.reached(1);
    stop.abort();
    expect(await run).toMatchObject({ reason: 'interrupted' });
    await settled.current.promise;
    expect(await cache.get(`queue:exceptions:${job}/600/`)).toBeUndefined();
    expect(driver.entries()).toMatchObject([{ attempts: 0 }]);
  });

  it("control: the job's own timeout counts", async () => {
    const { application, push, worker, cache, events } = await interrupting();

    await using _ = application;
    await push('breaker.timeout', { who: 'timeout' });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1 });
    expect(await cache.get('queue:exceptions:breaker.timeout/600/')).toBe(1);
    expect(events.filter((event): event is JobFailed => event instanceof JobFailed)[0]?.error.name).toBe('JobTimeoutError');
  });
});
