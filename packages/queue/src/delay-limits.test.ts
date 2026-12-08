import { Clock, createApplication, Logger, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { exponentialBackoff } from './backoff.ts';
import { availableAtOf } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueServiceProvider, type JobContext } from './index.ts';
import { runOnce, uniqueRecord, withoutOverlapping } from './locks.ts';
import { QueueManager } from './queue.ts';
import { JobRegistry, MAX_DELAY_SECONDS, QueueError, QueueSetupError } from './registry.ts';
import { JobRunner } from './runner.ts';
import { Worker } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What an app can hand the queue as a wait: nothing above 2147483647 seconds reaches a driver, which would refuse it.

/** Releases itself for a wait no queue can hold. */
class FarReleaseJob {
  static readonly job = 'test.far-release';
  static readonly schema = v.object({});
  static readonly tries = 3;
  static readonly backoff = [10];

  handle(_payload: unknown, job: JobContext): void {
    return job.release({ days: 30_000 });
  }
}

/** Fails, and asks for a wait no queue can hold. */
class FarRetryJob {
  static readonly job = 'test.far-retry';
  static readonly schema = v.object({});
  static readonly tries = 3;
  static readonly backoff = [10];

  static retryDelay(): number {
    return MAX_DELAY_SECONDS + 1;
  }

  handle(): void {
    throw new Error('again');
  }
}

/** Fails; its stored backoff is whatever a test writes into the record. */
class PlainFailingJob {
  static readonly job = 'test.plain-failing';
  static readonly schema = v.object({});
  static readonly tries = 3;

  handle(): void {
    throw new Error('again');
  }
}

/** Does its work. */
class FineJob {
  static readonly job = 'test.fine';
  static readonly schema = v.object({});

  handle(): void {}
}

const jobs = [FarReleaseJob, FarRetryJob, PlainFailingJob, FineJob];

async function app(): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-delay-limits-'),
      discover: false,
      providers: [DatabaseServiceProvider, QueueServiceProvider],
      modules: [{ name: 'test', jobs }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test' },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, silent);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

function workerOf(application: Application & { clock: TestClock }, logger: Logger) {
  const container = application.container;
  const driver = new MemoryQueueDriver({ clock: application.clock });
  const runner = new JobRunner(container, container.make(JobRegistry), () => Promise.reject(new Error('no cipher')));

  return {
    driver,
    worker: new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: application.clock,
      logger,
    }),
  };
}

async function pushRecord(
  application: Application,
  driver: MemoryQueueDriver,
  job: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const uuid = crypto.randomUUID();

  await driver.push(
    'default',
    JSON.stringify({
      v: 1,
      uuid,
      job,
      data: {},
      tries: 3,
      backoff: [10],
      dispatchedAt: application.container.make(Clock).now(),
      ...extra,
    }),
    0,
  );

  return uuid;
}

const run = (worker: Worker) => worker.run({ queues: ['default'], stopWhenEmpty: true });

describe('a wait above what a queue holds', () => {
  it('fails the attempt of job.release({ days: 30000 }); the job retries with its backoff and the worker goes on', async () => {
    await using application = await app();
    const { driver, worker } = workerOf(application, silent);

    await pushRecord(application, driver, 'test.far-release');
    await pushRecord(application, driver, 'test.fine');
    expect(await run(worker)).toMatchObject({ processed: 2, released: 1 });
    expect(driver.entries()).toMatchObject([{ attempts: 1, reserved: false, availableAt: application.clock.now() + 10_000 }]);
  });

  it('stops the start with Q4 for a static backoff above the longest wait', () => {
    class Far {
      static readonly job = 'test.far-backoff';
      static readonly schema = v.object({});
      static readonly backoff = [10, { days: 30_000 }];
      handle(): void {}
    }
    class Longest {
      static readonly job = 'test.longest-backoff';
      static readonly schema = v.object({});
      static readonly backoff = MAX_DELAY_SECONDS;
      handle(): void {}
    }
    expect(() => new JobRegistry().add([Far], 'module test')).toThrow(QueueSetupError);
    expect(() => new JobRegistry().add([Far], 'module test')).toThrow('at most 2147483647');
    expect(() => new JobRegistry().add([Longest], 'module test')).not.toThrow();
  });

  it('warns and falls back to backoff when retryDelay returns more; the worker goes on', async () => {
    const warnings: string[] = [];

    await using application = await app();
    const capture: Logger = { ...silent, warn: (message) => void warnings.push(message), child: () => capture };
    const { driver, worker } = workerOf(application, capture);

    await pushRecord(application, driver, 'test.far-retry');
    await pushRecord(application, driver, 'test.fine');
    expect(await run(worker)).toMatchObject({ processed: 2, released: 1 });
    expect(driver.entries()).toMatchObject([{ availableAt: application.clock.now() + 10_000 }]);
    expect(warnings.filter((line) => line.startsWith('Retry delay of test.far-retry'))).toEqual([
      'Retry delay of test.far-retry: retryDelay() returned more than 2147483647 seconds, the longest a queue holds; the job waits as its backoff says',
    ]);
  });

  it('cuts a stored backoff above the longest wait to it, with one warning per job', async () => {
    const warnings: string[] = [];

    await using application = await app();
    const capture: Logger = { ...silent, warn: (message) => void warnings.push(message), child: () => capture };
    const { driver, worker } = workerOf(application, capture);

    await pushRecord(application, driver, 'test.plain-failing', { backoff: [1e12] });
    await pushRecord(application, driver, 'test.fine');
    expect(await run(worker)).toMatchObject({ processed: 2, released: 1 });
    expect(driver.entries()).toMatchObject([{ availableAt: application.clock.now() + MAX_DELAY_SECONDS * 1000 }]);
    application.clock.travel({ seconds: MAX_DELAY_SECONDS });
    expect(await run(worker)).toMatchObject({ processed: 1, released: 1 });
    expect(driver.entries()).toMatchObject([{ attempts: 2, availableAt: application.clock.now() + MAX_DELAY_SECONDS * 1000 }]);
    expect(warnings.filter((line) => line.startsWith('Retry delay of test.plain-failing'))).toEqual([
      'Retry delay of test.plain-failing: the stored backoff of the job is more than 2147483647 seconds, the longest a queue holds; the job waits 2147483647 seconds',
    ]);
  });

  it.each([
    ['one second above the longest wait', MAX_DELAY_SECONDS + 1],
    ['a duration of 30000 days', { days: 30_000 }],
  ])('refuses a dispatch delayed by %s and queues nothing', async (_label, delay) => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await expect(queue.dispatch(FarRetryJob, {}, { delay })).rejects.toBeInstanceOf(QueueError);
    await expect(queue.dispatch(FarRetryJob, {}, { delay })).rejects.toThrow(
      'A delay must be seconds from 0 to 2147483647 (or a duration), not',
    );
    await expect(
      queue.bulk(
        [
          [FarRetryJob, {}],
          [FarRetryJob, {}],
        ],
        { delay },
      ),
    ).rejects.toBeInstanceOf(QueueError);
    await expect(
      queue.chain(
        [
          [FarRetryJob, {}],
          [FarRetryJob, {}],
        ],
        { delay },
      ),
    ).rejects.toBeInstanceOf(QueueError);
    expect(await queue.size()).toBe(0);
    await queue.dispatch(FarRetryJob, {}, { delay: MAX_DELAY_SECONDS });
    expect(await queue.size()).toBe(1);
  });

  it('refuses a delayed dispatch inside a transaction at the call, for a driver that waits for the commit', async () => {
    await using application = await app();
    const container = application.container;
    const memory = new MemoryQueueDriver({ clock: container.make(Clock) });
    const queue = new QueueManager({
      connection: (name) =>
        name === 'outside' ? { driver: 'database', queue: 'default', connection: 'default', retryAfterSeconds: 90 } : undefined,
      connectionNames: () => ['outside'],
      default: 'outside',
      registry: container.make(JobRegistry),
      driver: () => memory,
      runner: () => new JobRunner(container, container.make(JobRegistry), () => Promise.reject(new Error('no cipher'))),
      cipher: () => Promise.reject(new Error('no cipher')),
      clock: container.make(Clock),
      logger: silent,
    });
    let refused: unknown;

    await container.make(Connections).transaction(async () => {
      refused = await queue.dispatch(FarRetryJob, {}, { delay: { days: 30_000 } }).catch((error: unknown) => error);
    });
    expect(refused).toBeInstanceOf(QueueError);
    expect(await memory.size('default')).toBe(0);
  });

  it('refuses a delay on QueueFake and records nothing', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);

    await expect(fake.dispatch(FarRetryJob, {}, { delay: MAX_DELAY_SECONDS + 1 })).rejects.toBeInstanceOf(QueueError);
    fake.assertNothingDispatched();
    expect(fake.pending()).toEqual([]);
  });
});

describe('availableAtOf', () => {
  it('counts a negative delay as none, however far below zero', () => {
    expect(availableAtOf(1000, -5)).toBe(1000);
    expect(availableAtOf(1000, -1e20)).toBe(1000);
    expect(availableAtOf(1000, 1.5)).toBe(2500);
  });
});

describe('a span of the queue above the longest wait', () => {
  it('refuses an exponentialBackoff() list whose waits reach more than the longest wait, at the definition', () => {
    const reach = (last: number) =>
      `exponentialBackoff(): the waits reach ${last} seconds, more than 2147483647 — give a shorter first wait, a smaller max or a smaller factor.`;

    expect(() => exponentialBackoff(MAX_DELAY_SECONDS + 1, { max: MAX_DELAY_SECONDS + 1 })).toThrow(reach(MAX_DELAY_SECONDS + 1));
    expect(() => exponentialBackoff({ days: 30_000 }, { max: { days: 30_001 } })).toThrow(QueueError);
    expect(() => exponentialBackoff(1, { max: MAX_DELAY_SECONDS + 1, factor: 1e6 })).toThrow(reach(MAX_DELAY_SECONDS + 1));
    expect(exponentialBackoff(MAX_DELAY_SECONDS, { max: MAX_DELAY_SECONDS })).toEqual([MAX_DELAY_SECONDS]);
    expect(exponentialBackoff(1, { max: MAX_DELAY_SECONDS }).at(-1)).toBe(MAX_DELAY_SECONDS);
  });

  it('accepts an exponentialBackoff() whose max is above the longest wait but never reached', () => {
    expect(exponentialBackoff(10, { factor: 1, max: { days: 30_000 } })).toHaveLength(32);
    expect(exponentialBackoff(10, { factor: 1, max: { days: 30_000 } }).every((wait) => wait === 10)).toBe(true);
    expect(Math.max(...(exponentialBackoff(10, { factor: 1.5, max: { days: 36_500 } }) as number[]))).toBeLessThanOrEqual(
      MAX_DELAY_SECONDS,
    );
  });

  it.each([
    ['one second above', MAX_DELAY_SECONDS + 1],
    ['30000 days', { days: 30_000 }],
  ])('refuses a unique dispatch whose uniqueFor is %s, and queues nothing', async (_label, uniqueFor) => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await expect(queue.dispatch(FineJob, {}, { unique: 'k', uniqueFor })).rejects.toThrow(
      `uniqueFor must be seconds > 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not`,
    );
    expect(await queue.size()).toBe(0);
    expect(
      uniqueRecord(FineJob, { unique: 'k', uniqueFor: MAX_DELAY_SECONDS }, application.container.make(JobRegistry)).for,
    ).toBe(MAX_DELAY_SECONDS);
  });

  it('refuses job.once({ for }) above the longest span before it touches the cache', async () => {
    const cache = () => Promise.reject(new Error('the cache must not be asked'));

    await expect(runOnce(cache, 'k', () => {}, { for: MAX_DELAY_SECONDS + 1, lockSeconds: 60 })).rejects.toThrow(
      `job.once(): { for } must be seconds > 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not ${MAX_DELAY_SECONDS + 1}.`,
    );
    await expect(runOnce(cache, 'k', () => {}, { for: { days: 30_000 }, lockSeconds: 60 })).rejects.toBeInstanceOf(QueueError);
  });

  it('refuses withoutOverlapping() with a releaseAfter or expiresAfter above the longest span when it is called', () => {
    expect(() => withoutOverlapping('k', { releaseAfter: MAX_DELAY_SECONDS + 1 })).toThrow(
      `withoutOverlapping(): releaseAfter must be seconds ≥ 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not ${MAX_DELAY_SECONDS + 1}.`,
    );
    expect(() => withoutOverlapping('k', { releaseAfter: { days: 30_000 } })).toThrow(QueueError);
    expect(() => withoutOverlapping('k', { expiresAfter: MAX_DELAY_SECONDS + 1 })).toThrow(
      `withoutOverlapping(): expiresAfter must be seconds > 0 and at most ${MAX_DELAY_SECONDS} (or a duration), not ${MAX_DELAY_SECONDS + 1}.`,
    );
    expect(() => withoutOverlapping('k', { releaseAfter: MAX_DELAY_SECONDS, expiresAfter: MAX_DELAY_SECONDS })).not.toThrow();
  });
});
