import { Clock, createApplication, type Application, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import type { ReleaseOptions, ReservedJob } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider, type JobContext } from './index.ts';
import { JobOnceBusyError } from './locks.ts';
import { checkJobClass, JobRegistry, QueueSetupError } from './registry.ts';
import { JobRunner, parseRecord } from './runner.ts';
import { Worker } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

/** What `handle()` does on each attempt, front to back: `throw`, `busy`, `ok`, `hang`, `abort` (waits for its timeout) or `release:<seconds>`. */
const script: string[] = [];
const finals: { job: string; error: string }[] = [];

class LimitedJob {
  static readonly job: string = 'test.limited';
  static readonly schema = v.object({});
  static readonly tries: number = 10;
  static readonly backoff = [10];
  static readonly retryFor: number | { readonly minutes: number } | undefined = 60;
  static readonly maxExceptions: number | undefined = undefined;
  static readonly timeout: number | undefined = undefined;

  handle(_payload: unknown, job: JobContext): Promise<void> | void {
    const step = script.shift() ?? 'throw';

    if (step === 'busy') throw new JobOnceBusyError('another attempt runs it');
    if (step === 'hang') return new Promise(() => {});
    if (step === 'abort')
      return new Promise((_resolve, reject) =>
        job.signal.addEventListener('abort', () => reject(job.signal.reason as Error), { once: true }),
      );
    if (step.startsWith('release:')) return job.release(Number(step.slice('release:'.length)));
    if (step === 'throw') throw new Error('mail refused');
  }

  failed(_payload: unknown, error: Error, job: JobContext): void {
    finals.push({ job: job.name, error: error.message });
  }
}

class CountedJob extends LimitedJob {
  static override readonly job: string = 'test.counted';
  static override readonly retryFor = undefined;
  static override readonly maxExceptions = 3;
  static override readonly backoff = [1];
}

class PlainJob extends LimitedJob {
  static override readonly job: string = 'test.plain';
  static override readonly retryFor = undefined;
  static override readonly tries = 3;
  static override readonly backoff = [1];
}

class TiedJob extends LimitedJob {
  static override readonly job: string = 'test.tied';
  static override readonly retryFor = undefined;
  static override readonly maxExceptions = 2;
  static override readonly tries = 2;
  static override readonly backoff = [1];
}

class SlowJob extends CountedJob {
  static override readonly job: string = 'test.slow';
  static override readonly timeout = 0.05;
}

class OnceJob extends LimitedJob {
  static override readonly job: string = 'test.once-limit';
  static override readonly retryFor = undefined;
  static override readonly maxExceptions = 1;
  static override readonly tries = 5;
  static override readonly backoff = [1];
}

class BothJob extends LimitedJob {
  static override readonly job: string = 'test.both';
  static override readonly retryFor = undefined;
  static override readonly maxExceptions = 5;
  static override readonly tries = 2;
  static override readonly backoff = [1];
}

const jobs = [LimitedJob, CountedJob, PlainJob, BothJob, TiedJob, SlowJob, OnceJob];

async function app(): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-retry-limits-'),
      discover: false,
      providers: [DatabaseServiceProvider, QueueServiceProvider],
      modules: [{ name: 'test', jobs }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test' },
      override: (container) => {
        container.instance(Clock, clock);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

/** A driver that stores nothing of `exceptions` — one written before the option existed — and records what it was given. */
class ForgetfulDriver extends MemoryQueueDriver {
  readonly given: (number | undefined)[] = [];

  override release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    this.given.push(options.exceptions);
    const { exceptions: _ignored, ...rest } = options;

    return super.release(job, delaySeconds, rest);
  }
}

function setup(
  application: Application & { clock: TestClock },
  driver: MemoryQueueDriver = new MemoryQueueDriver({ clock: application.clock }),
) {
  script.length = 0;
  finals.length = 0;
  const container = application.container;
  const runner = new JobRunner(container, container.make(JobRegistry), async () => {
    throw new Error('no encryption in this test');
  });
  const failed = new MemoryFailedJobStore();
  const lines: string[] = [];
  const logger: Logger = { ...silent, error: (line: string) => void lines.push(line), child: () => logger };
  const worker = new Worker({ driver, connection: 'memory', runner, failed, clock: application.clock, logger });

  return {
    driver,
    failed,
    lines,
    /** Dispatches `job` as the queue would, then returns the record's raw JSON object. */
    async push(
      job: typeof LimitedJob,
      extra: Record<string, unknown> = {},
      dispatchedAt = application.clock.now(),
    ): Promise<void> {
      const record = {
        v: 1,
        uuid: crypto.randomUUID(),
        job: job.job,
        data: {},
        tries: job.tries,
        backoff: job.backoff,
        dispatchedAt,
        ...extra,
      };

      await driver.push('default', JSON.stringify(record), 0);
    },
    /** Claims and runs the next due job once. */
    async step(options: { signal?: AbortSignal; stopTimeout?: number } = {}): Promise<string | undefined> {
      const reserved = await driver.reserve(['default']);

      return reserved ? worker.process(reserved, options) : undefined;
    },
    payload: () => JSON.parse(driver.entries()[0]!.payload) as Record<string, unknown>,
  };
}

describe('retryFor', () => {
  it('retries after an error while the next attempt starts before the deadline, and fails once it would not', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(LimitedJob);
    script.push('throw', 'throw', 'throw');
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 40 });
    // The second failure comes at 40s, its retry at 50s: still before 60s.
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 10 });
    // The third failure comes at 50s: its retry would start at 60s, the deadline.
    expect(await queue.step()).toBe('failed');
    expect(driverIsEmpty(queue.driver)).toBe(true);
    expect(await queue.failed.all()).toHaveLength(1);
    expect((await queue.failed.all())[0]!.exception).toContain('mail refused');
    expect(finals).toEqual([{ job: 'test.limited', error: 'mail refused' }]);
  });

  it('names the deadline in the failure instead of the tries', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(LimitedJob, { backoff: [100] });
    expect(await queue.step()).toBe('failed');
    expect(queue.lines).toEqual(['Failed test.limited (its retryFor of 60s ends before the next attempt): mail refused']);
  });

  it('fails a job that releases itself for a time past the deadline', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(LimitedJob);
    script.push('release:30', 'release:200');
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 30 });
    expect(await queue.step()).toBe('failed');
    expect((await queue.failed.all())[0]!.exception).toContain('released, but its retryFor of 60s ends before the next attempt');
    expect(finals).toHaveLength(1);
  });

  it('fails a release whose next attempt starts exactly when the window ends, and keeps one that starts a second before', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(LimitedJob);
    script.push('release:59');
    expect(await queue.step()).toBe('released');
    const fresh = setup(application);

    await fresh.push(LimitedJob);
    script.push('release:60');
    expect(await fresh.step()).toBe('failed');
    expect((await fresh.failed.all())[0]!.exception).toContain('retryFor of 60s');
  });

  it('keeps tries as the limit as well: the deadline never extends them', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(LimitedJob, { tries: 2, backoff: [1] });
    script.push('throw', 'throw', 'throw');
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('failed');
    expect((await queue.failed.all())[0]!.exception).toContain('mail refused');
    expect(finals).toHaveLength(1);
  });

  it('runs a job whose window is over once, and fails it for good when that attempt throws or releases itself', async () => {
    await using application = await app();
    const queue = setup(application);

    // `queue:retry` keeps dispatchedAt: the deadline is long over at the claim, which does not check it.
    await queue.push(LimitedJob, {}, application.clock.now() - 3_600_000);
    script.push('throw', 'ok');
    expect(await queue.step()).toBe('failed');
    expect(script).toEqual(['ok']);
    await queue.push(LimitedJob, {}, application.clock.now() - 3_600_000);
    expect(await queue.step()).toBe('processed');
    await queue.push(LimitedJob, {}, application.clock.now() - 3_600_000);
    script.push('release:1');
    expect(await queue.step()).toBe('failed');
    expect(queue.driver.entries()).toEqual([]);
  });

  it('counts the delay: a job dispatched with a delay past the window fails at its first error, and so does the link of a chain after it', async () => {
    await using application = await app();
    script.length = 0;
    const queue = application.container.make(Queue);
    const connections = application.container.make(QueueConnections);
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () => {
      throw new Error('no encryption in this test');
    });
    const worker = new Worker({
      driver: connections.driver('database'),
      connection: 'database',
      runner,
      failed: connections.failed(),
      clock: application.clock,
      logger: silent,
    });

    await queue.dispatch(LimitedJob, {}, { delay: 120, connection: 'database' });
    application.clock.travel({ seconds: 120 });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      failed: 1,
      released: 0,
    });
    expect(await connections.failed().all()).toHaveLength(1);
    await connections.failed().flush();
    // A release counts from the dispatch as well: its next attempt lies past the window, though the job became claimable only now.
    script.length = 0;
    script.push('release:1');
    await queue.dispatch(LimitedJob, {}, { delay: 120, connection: 'database' });
    application.clock.travel({ seconds: 120 });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      failed: 1,
      released: 0,
    });
    await connections.failed().flush();
    await queue.chain(
      [
        [LimitedJob, {}],
        [LimitedJob, {}],
      ],
      { connection: 'database' },
    );
    script.push('ok', 'throw');
    application.clock.travel({ seconds: 120 });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 2,
      failed: 1,
      released: 0,
    });
  });
});

describe('maxExceptions', () => {
  it('counts the attempts that threw and fails the job when the limit is reached', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(CountedJob);
    script.push('throw', 'throw', 'throw');
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).toMatchObject({ exceptions: 1 });
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).toMatchObject({ exceptions: 2 });
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('failed');
    expect((await queue.failed.all())[0]!.exception).toContain('mail refused');
    expect(finals).toEqual([{ job: 'test.counted', error: 'mail refused' }]);
    expect(queue.lines).toEqual(['Failed test.counted after it threw 3 times (maxExceptions 3): mail refused']);
  });

  it('does not count job.release(), a busy job.once() or an attempt given back when the worker stops', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(CountedJob, { tries: 20 });
    const stop = new AbortController();

    script.push('release:1', 'busy', 'hang', 'throw', 'throw', 'throw');
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).not.toHaveProperty('exceptions');
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 60 });
    stop.abort();
    expect(await queue.step({ signal: stop.signal, stopTimeout: 0 })).toBe('interrupted');
    expect(queue.payload()).not.toHaveProperty('exceptions');
    // Both the busy attempt and the stopped one were given back.
    expect(queue.driver.entries()[0]!.attempts).toBe(1);
    // Three attempts that threw are still needed.
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('failed');
    expect(script).toEqual([]);
  });

  it('names the tries when the last attempt reaches both limits', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(TiedJob);
    expect(await queue.step()).toBe('released');
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('failed');
    expect(queue.lines).toEqual(['Failed test.tied after 2 attempts: mail refused']);
  });

  it('counts an attempt that stops at its timeout', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(SlowJob);
    script.push('abort');
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).toMatchObject({ exceptions: 1 });
  });

  it('writes no count for a job class without maxExceptions', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(PlainJob);
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).not.toHaveProperty('exceptions');
  });

  it('does not fail a job below the limit before its tries are used up, and tries still end it above the limit', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(BothJob);
    expect(await queue.step()).toBe('released');
    expect(queue.payload()).toMatchObject({ exceptions: 1 });
    application.clock.travel({ seconds: 1 });
    expect(await queue.step()).toBe('failed');
    expect(await queue.failed.all()).toHaveLength(1);
  });

  it('ends a job through its tries, never earlier or later, on a driver that stores no count', async () => {
    await using application = await app();
    const driver = new ForgetfulDriver({ clock: application.clock });
    const queue = setup(application, driver);

    await queue.push(CountedJob, { tries: 5 });
    let attempts = 0;

    for (;;) {
      attempts++;
      const outcome = await queue.step();

      if (outcome === 'failed') break;
      expect(outcome).toBe('released');
      application.clock.travel({ seconds: 1 });
    }

    expect(attempts).toBe(5);
    expect(queue.driver.entries()).toEqual([]);
    // The driver was given a count on every release, and kept none: each attempt started from 0 again.
    expect(driver.given).toEqual([1, 1, 1, 1]);
  });

  it('fails a job with a maxExceptions of 1 at its first thrown error, also on a driver that stores no count', async () => {
    await using application = await app();
    const driver = new ForgetfulDriver({ clock: application.clock });
    const queue = setup(application, driver);

    await queue.push(OnceJob);
    expect(await queue.step()).toBe('failed');
    expect(driver.given).toEqual([]);
    expect(queue.lines).toEqual(['Failed test.once-limit after it threw 1 time (maxExceptions 1): mail refused']);
  });

  it('reads the count from the record a driver stored, as the next attempt of a job that threw before', async () => {
    await using application = await app();
    const queue = setup(application);

    await queue.push(CountedJob, { exceptions: 2 });
    expect(await queue.step()).toBe('failed');
  });
});

describe('the retry limits of a class', () => {
  it('refuses a retryFor that is no span above zero', () => {
    const cyclic: Record<string, unknown> = { secret: 'hunter2' };

    cyclic.self = cyclic;
    for (const retryFor of [10n, () => 1, Symbol('s'), cyclic, 0, -1, Number.NaN, 'x', {}, null]) {
      class Bad extends LimitedJob {
        static override readonly retryFor = retryFor as never;
      }
      const refused = () => checkJobClass(Bad, 'test');

      expect(refused, String(typeof retryFor)).toThrow(QueueSetupError);
      expect(refused, String(typeof retryFor)).toThrow(/static retryFor must be/);
      expect(refused).not.toThrow(/hunter2/);
    }

    class Good extends LimitedJob {
      static override readonly retryFor = { minutes: 5 };
    }
    expect(() => checkJobClass(Good, 'test')).not.toThrow();
  });

  it('refuses a timeout that is no span above zero without throwing anything else', () => {
    for (const timeout of [10n, () => 1, Symbol('s'), 0, 'x', { minutes: -5 }, { hour: 1 }]) {
      class Bad extends LimitedJob {
        static override readonly timeout = timeout as never;
      }
      const refused = () => checkJobClass(Bad, 'test');

      expect(refused, typeof timeout).toThrow(QueueSetupError);
      expect(refused, typeof timeout).toThrow(/static timeout must be seconds > 0/);
    }

    for (const bad of [{ minutes: -5 }, { hour: 1 }]) {
      class Bad extends LimitedJob {
        static override readonly retryFor = bad as never;
        static override readonly timeout = undefined;
      }
      class BadTimeout extends LimitedJob {
        static override readonly timeout = bad as never;
      }
      for (const job of [Bad, BadTimeout]) {
        const message = (() => {
          try {
            checkJobClass(job, 'test');
          } catch (error) {
            return (error as Error).message;
          }

          return '';
        })();

        expect(message).toContain('not a duration with other parts than days, hours, minutes, seconds and milliseconds');
        expect(message).not.toContain('-5');
        expect(message).not.toContain('"hour"');
      }
    }
  });

  it('refuses a maxExceptions that is no whole number of at least 1', () => {
    for (const maxExceptions of [0, -1, 1.5, Number.NaN, '2', null]) {
      class Bad extends LimitedJob {
        static override readonly maxExceptions = maxExceptions as never;
      }
      expect(() => checkJobClass(Bad, 'test'), String(maxExceptions)).toThrow(/static maxExceptions must be a whole number ≥ 1/);
    }

    class Good extends LimitedJob {
      static override readonly maxExceptions = 1;
    }
    expect(() => checkJobClass(Good, 'test')).not.toThrow();
  });

  it('reads the count of a record only as a whole number from 0 up', () => {
    const read = (exceptions: unknown) =>
      parseRecord(JSON.stringify({ v: 1, job: 'a', data: {}, exceptions })) as { record: { exceptions?: number } };

    expect(read(0).record.exceptions).toBe(0);
    expect(read(3).record.exceptions).toBe(3);
    for (const bad of [-1, 1.5, '2', null, true, [2], Number.POSITIVE_INFINITY, 2 ** 60])
      expect(read(bad).record, String(bad)).not.toHaveProperty('exceptions');
  });
});

function driverIsEmpty(driver: MemoryQueueDriver): boolean {
  return driver.entries().length === 0;
}
