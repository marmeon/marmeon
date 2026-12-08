import { Cache, CacheServiceProvider } from '@marmeon/cache';
import { Clock, createApplication, Logger, type Application, type Duration } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import * as v from 'valibot';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { exponentialBackoff, retryDelayOf } from './backoff.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider, withoutOverlapping, type JobContext } from './index.ts';
import { JobOnceBusyError, ONCE_BUSY_DELAY } from './locks.ts';
import type { JobRecord } from './driver.ts';
import { checkJobClass, QueueError, QueueSetupError } from './registry.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

afterEach(() => vi.restoreAllMocks());

/** Fails every attempt with a secret in the message; how it waits depends on the statics a test gives the subclass. */
class FailingJob {
  static readonly job: string = 'test.failing';
  static readonly schema = v.object({ how: v.optional(v.picklist(['release', 'busy', 'string'])) });
  static readonly tries = 4;
  static readonly backoff: readonly Duration[] = [10, 20];

  handle(payload: { how?: 'release' | 'busy' | 'string' }, job: JobContext): void {
    if (payload.how === 'release') return job.release(10);
    if (payload.how === 'string') throw 'boom';
    if (payload.how === 'busy') throw new JobOnceBusyError('another attempt runs it');
    throw new Error('mail refused (password=hunter2)');
  }
}

const calls: [number, string][] = [];

class DelayedJob extends FailingJob {
  static override readonly job: string = 'test.delayed';
  static retryDelay(attempt: number, error: Error): number {
    calls.push([attempt, error.message]);

    return attempt * 100;
  }
}

class AbstainingJob extends FailingJob {
  static override readonly job = 'test.abstaining';
  static retryDelay(): undefined {
    return undefined;
  }
}

class ThrowingJob extends FailingJob {
  static override readonly job = 'test.throwing';
  static retryDelay(): number {
    throw new Error('lookup failed, password=hunter2');
  }
}

/** Waits what `GivenJob.give()` makes of the attempt's error. */
class GivenJob extends FailingJob {
  static override readonly job = 'test.given';
  static give: () => unknown = () => undefined;
  static retryDelay(): never {
    return GivenJob.give() as never;
  }
}

/** Takes a shared lock around its handle, and has both jitter and retryDelay. */
class OverlappingJob extends FailingJob {
  static override readonly job = 'test.overlapping';
  static readonly jitter = 0.5;
  static readonly middleware = [withoutOverlapping('shared-key', { shared: true, releaseAfter: 30 })];
  static retryDelay(attempt: number, error: Error): number {
    calls.push([attempt, error.message]);

    return 99;
  }
}

class JitteredJob extends FailingJob {
  static override readonly job = 'test.jittered';
  static readonly jitter = 0.5;
}

class JitteredDelayJob extends DelayedJob {
  static override readonly job = 'test.jittered-delay';
  static readonly jitter = 0.5;
}

class ListedJob extends FailingJob {
  static override readonly job = 'test.listed';
  static override readonly backoff = exponentialBackoff(5, { max: 60 });
}

const jobs = [
  FailingJob,
  DelayedJob,
  AbstainingJob,
  ThrowingJob,
  GivenJob,
  OverlappingJob,
  JitteredJob,
  JitteredDelayJob,
  ListedJob,
];

async function app(warnings: string[] = []): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();

  clock.freeze();
  const capture: Logger = { ...silent, warn: (message) => void warnings.push(message), child: () => capture };
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-backoff-'),
      discover: false,
      providers: [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider],
      modules: [{ name: 'test', jobs }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test', CACHE_DRIVER: 'memory' },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, capture);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

/** Dispatches the job, runs it once, and returns the wait it got — seconds from the frozen clock. */
async function wait(
  application: Application & { clock: TestClock },
  job: (typeof jobs)[number],
  payload: { how?: 'release' | 'busy' | 'string' } = {},
): Promise<number> {
  await application.container.make(Queue).dispatch(job, payload);
  const queue = application.container.make(QueueConnections);

  await queue.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 1 });
  const { rows } = await sql<{ available_at: number | string }>`select available_at from jobs`.execute(
    application.container.make(Connections).get(),
  );

  return (Number(rows[0]!.available_at) - application.clock.now()) / 1000;
}

describe('exponentialBackoff', () => {
  it('doubles from the first wait up to one hour by default', () => {
    expect(exponentialBackoff(10)).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600]);
  });

  it('multiplies by factor and takes durations', () => {
    expect(exponentialBackoff({ seconds: 1 }, { factor: 3, max: { minutes: 1 } })).toEqual([1, 3, 9, 27, 60]);
    expect(exponentialBackoff(1.5, { factor: 1.5, max: 5 })).toEqual([1.5, 2.25, 3.375, 5]);
  });

  it('ends at max, cut to it, or at the first wait when that is max already', () => {
    expect(exponentialBackoff(5, { max: 60 })).toEqual([5, 10, 20, 40, 60]);
    expect(exponentialBackoff(60, { max: 60 })).toEqual([60]);
  });

  it('lists at most 32 entries', () => {
    const list = exponentialBackoff(1, { factor: 1, max: 100 });

    expect(list).toHaveLength(32);
    expect(new Set(list)).toEqual(new Set([1]));
    expect(exponentialBackoff(1, { factor: 1.01, max: 3600 })).toHaveLength(32);
  });

  it('names the default max for a first wait above one hour without a max', () => {
    expect(() => exponentialBackoff({ hours: 2 })).toThrow(
      'exponentialBackoff(): a first wait above one hour, the default max, needs a max of its own: exponentialBackoff(first, { max }).',
    );
    expect(exponentialBackoff({ hours: 2 }, { max: { hours: 4 } })).toEqual([7200, 14400]);
  });

  it('throws a QueueError for a first wait ≤ 0, a factor < 1 and a max below the first wait', () => {
    for (const call of [
      () => exponentialBackoff(0),
      () => exponentialBackoff(-5),
      () => exponentialBackoff(Number.NaN),
      () => exponentialBackoff('x' as never),
      () => exponentialBackoff(10, { factor: 0.5 }),
      () => exponentialBackoff(10, { factor: Number.NaN }),
      () => exponentialBackoff(10, { max: 5 }),
      () => exponentialBackoff(10, { max: 'x' as never }),
    ]) {
      expect(call).toThrow(QueueError);
    }
  });
});

describe('the retry wait of a worker', () => {
  it('stores the expanded list in the record at the dispatch', async () => {
    await using application = await app();
    await application.container.make(Queue).dispatch(ListedJob, {});
    const { rows } = await sql<{ payload: string }>`select payload from jobs`.execute(
      application.container.make(Connections).get(),
    );

    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ backoff: [5, 10, 20, 40, 60] });
  });

  it('waits as the record says without retryDelay and jitter', async () => {
    await using application = await app();
    expect(await wait(application, FailingJob)).toBe(10);
  });

  it('asks retryDelay with the attempt and the error, and waits what it returns', async () => {
    calls.length = 0;
    await using application = await app();
    expect(await wait(application, DelayedJob)).toBe(100);
    expect(calls).toEqual([[1, 'mail refused (password=hunter2)']]);
  });

  it('uses the record when retryDelay returns undefined', async () => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    expect(await wait(application, AbstainingJob)).toBe(10);
    expect(warnings.filter((line) => line.startsWith('Retry delay'))).toEqual([]);
  });

  it('uses the record and warns once, masked, when retryDelay throws', async () => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    expect(await wait(application, ThrowingJob)).toBe(10);
    expect(warnings.filter((line) => line.startsWith('Retry delay'))).toEqual([
      'Retry delay of test.throwing: retryDelay() threw; the job waits as its backoff says: lookup failed, password=[redacted]',
    ]);
  });

  const warned = (warnings: string[]) => warnings.filter((line) => line.startsWith('Retry delay'));
  const ignored =
    'Retry delay of test.given: retryDelay() returned something that is no span of seconds ≥ 0; the job waits as its backoff says';

  it.each([
    ['-1', () => -1],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ["'x'", () => 'x'],
    ['a Date', () => new Date()],
    ['a Map', () => new Map()],
    ['a Set', () => new Set([5])],
    ['an instance without parts', () => new (class {})()],
    [
      'an instance whose part is no number',
      () =>
        new (class {
          get seconds() {
            return '30';
          }
        })(),
    ],
    ['an array', () => [5]],
    ['null', () => null],
  ])('uses the record and warns exactly once when retryDelay returns %s', async (_name, give) => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    GivenJob.give = give;
    expect(await wait(application, GivenJob)).toBe(10);
    expect(warned(warnings)).toEqual([ignored]);
  });

  it('refuses a promise: uses the record and warns exactly once', async () => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    GivenJob.give = async () => 5;
    expect(await wait(application, GivenJob)).toBe(10);
    GivenJob.give = () => Promise.resolve(5);
    expect(await wait(application, GivenJob)).toBe(10);
    expect(warned(warnings)).toEqual(
      Array(2).fill(
        'Retry delay of test.given: retryDelay() returned a promise; it must return the wait at once, so the job waits as its backoff says',
      ),
    );
  });

  it('survives a rejected promise from retryDelay: no unhandled rejection, the record wait, the secret not logged', async () => {
    const warnings: string[] = [];
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);

    process.on('unhandledRejection', listener);
    try {
      await using application = await app(warnings);
      GivenJob.give = () => Promise.reject(new Error('token=hunter2'));
      expect(await wait(application, GivenJob)).toBe(10);
      await sleep(50);
    } finally {
      process.off('unhandledRejection', listener);
    }

    expect(unhandled).toEqual([]);
    expect(warned(warnings)).toHaveLength(1);
    expect(warnings.join('\n')).not.toContain('hunter2');
  });

  it('handles a rejected promise whose own then does nothing, and never calls the then of another thenable', async () => {
    const warnings: string[] = [];
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => void unhandled.push(reason);

    process.on('unhandledRejection', listener);
    let started = 0;

    try {
      await using application = await app(warnings);
      // oxlint-disable-next-line unicorn/no-thenable -- the test hands retryDelay a promise whose own then does nothing
      GivenJob.give = () => Object.assign(Promise.reject(new Error('token=hunter2')), { then: () => undefined });
      expect(await wait(application, GivenJob)).toBe(10);
      // oxlint-disable-next-line unicorn/no-thenable -- the test hands retryDelay a thenable that must never be called
      GivenJob.give = () => ({ then: () => void started++ });
      expect(await wait(application, GivenJob)).toBe(10);
      await sleep(50);
    } finally {
      process.off('unhandledRejection', listener);
    }

    expect(unhandled).toEqual([]);
    expect(started).toBe(0);
    expect(warned(warnings)).toHaveLength(2);
  });

  it.each([
    ['a number', () => 7, 7],
    ['an empty plain object, which the Duration type allows', () => ({}), 0],
    ['a duration object', () => ({ seconds: 1, milliseconds: 500 }), 1.5],
    ['an object without a prototype', () => Object.assign(Object.create(null) as object, { minutes: 1 }), 60],
    [
      'a class instance with a getter',
      () =>
        new (class Cooldown {
          get seconds() {
            return 30;
          }
        })(),
      30,
    ],
    [
      'a class instance with an own field',
      () =>
        new (class Pause {
          seconds = 7;
        })(),
      7,
    ],
    [
      'a Temporal.Duration',
      () =>
        (globalThis as unknown as { Temporal: { Duration: { from(parts: object): unknown } } }).Temporal.Duration.from({
          seconds: 3,
        }),
      3,
    ],
  ])('waits what retryDelay returns as %s', async (_name, give, expected) => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    GivenJob.give = give;
    expect(await wait(application, GivenJob)).toBe(expected);
    expect(warned(warnings)).toEqual([]);
  });

  it('waits 0 when retryDelay returns 0, without a warning', async () => {
    const warnings: string[] = [];

    await using application = await app(warnings);
    GivenJob.give = () => 0;
    expect(await wait(application, GivenJob)).toBe(0);
    expect(warned(warnings)).toEqual([]);
  });

  it('gives retryDelay an Error when the job threw a string', async () => {
    calls.length = 0;
    await using application = await app();
    expect(await wait(application, DelayedJob, { how: 'string' })).toBe(100);
    expect(calls).toEqual([[1, 'boom']]);
  });

  it('takes the jitter share off the record wait, with Math.random stubbed', async () => {
    await using application = await app();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(await wait(application, JitteredJob)).toBe(7.5);
  });

  it('applies jitter to what retryDelay returns', async () => {
    calls.length = 0;
    await using application = await app();
    vi.spyOn(Math, 'random').mockReturnValue(0.25);
    expect(await wait(application, JitteredDelayJob)).toBe(87.5);
  });

  it('applies neither retryDelay nor jitter to job.release()', async () => {
    calls.length = 0;
    await using application = await app();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);

    expect(await wait(application, JitteredDelayJob, { how: 'release' })).toBe(10);
    expect(calls).toEqual([]);
    expect(random).not.toHaveBeenCalled();
  });

  it('applies neither retryDelay nor jitter when a job finds its job.once key busy', async () => {
    calls.length = 0;
    await using application = await app();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);

    expect(await wait(application, JitteredDelayJob, { how: 'busy' })).toBe(ONCE_BUSY_DELAY);
    expect(calls).toEqual([]);
    expect(random).not.toHaveBeenCalled();
  });
});

describe('jitter and the retry wait', () => {
  it('rounds the jittered wait to milliseconds', async () => {
    await using application = await app();
    // 10 × (1 − 0.5 × 0.123456) = 9.3827…
    vi.spyOn(Math, 'random').mockReturnValue(0.123456);
    expect(await wait(application, JitteredJob)).toBe(9.383);
    // The worker rounds available_at itself; the wait it reports (event, log) comes from here.
    expect(retryDelayOf({ jitter: 0.5 } as never, { backoff: [10] } as unknown as JobRecord, 1, new Error('x'), () => {})).toBe(
      9.383,
    );
  });

  it('leaves a wait alone for a jitter outside (0, 1], which the start refuses anyway', () => {
    const record = { backoff: [10] } as unknown as JobRecord;

    expect(retryDelayOf({ jitter: 2 } as never, record, 1, new Error('x'), () => {})).toBe(10);
    expect(retryDelayOf({ jitter: 0 } as never, record, 1, new Error('x'), () => {})).toBe(10);
  });

  it('releases a job that finds its withoutOverlapping key taken after exactly releaseAfter: no retryDelay, no jitter', async () => {
    calls.length = 0;
    await using application = await app();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const held = application.container.make(Cache).lock('queue:overlap:shared-key', 600);

    expect(await held.get()).toBe(true);
    expect(await wait(application, OverlappingJob)).toBe(30);
    expect(calls).toEqual([]);
    expect(random).not.toHaveBeenCalled();
  });
});

describe('checkJobClass', () => {
  const check = (statics: object) => () =>
    checkJobClass(Object.assign(class extends FailingJob {}, { job: 'test.checked' }, statics) as never, 'test');

  it('accepts a jitter in (0, 1] and a retryDelay function', () => {
    expect(check({ jitter: 1, retryDelay: () => undefined })).not.toThrow();
    expect(check({ jitter: 0.01 })).not.toThrow();
  });

  it.each([
    [0, '0'],
    [1.5, '1.5'],
    [-0.1, '-0.1'],
    [Number.NaN, 'NaN'],
    [Infinity, 'Infinity'],
  ])('rejects jitter %s', (jitter, shown) => {
    expect(check({ jitter })).toThrow(QueueSetupError);
    expect(check({ jitter })).toThrow(`static jitter must be a number above 0 and at most 1, not ${shown}.`);
  });

  it('names the type of a jitter that is no number', () => {
    expect(check({ jitter: '0.5' })).toThrow('static jitter must be a number above 0 and at most 1, not a value of type string.');
  });

  it('rejects a retryDelay that is no function', () => {
    expect(check({ retryDelay: 'x' })).toThrow(QueueSetupError);
    expect(check({ retryDelay: 'x' })).toThrow(
      'static retryDelay must be a function (attempt, error) returning seconds or a duration, not a value of type string.',
    );
  });
});
