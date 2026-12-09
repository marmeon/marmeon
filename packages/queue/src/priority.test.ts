import { CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  createApplication,
  Logger,
  type Application,
  type ModuleDefinition,
  type ServiceProviderClass,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueRetryCommand } from './commands/failed.ts';
import { QueueConnections } from './connections.ts';
import type { QueueDriver, QueueDriverFactory } from './driver.ts';
import { PRIORITY_COLUMN_MISSING } from './drivers/database.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { Queue, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { QueueError } from './registry.ts';
import { parseRecord } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// A job's priority: validated at the dispatch, carried in the record (and in every link of a chain), handed to the driver, and
// kept by a driver that orders by it. Lower runs first.

const handled: string[] = [];

class NoteJob {
  static readonly job = 'test.note';
  static readonly schema = v.object({ text: v.string() });
  handle(payload: JobPayload<typeof NoteJob>): void {
    handled.push(payload.text);
  }
}

/** Fails its first attempt, then does its work: tries 2, a backoff of 10 seconds. */
class FlakyJob {
  static readonly job = 'test.flaky';
  static readonly schema = v.object({ text: v.string() });
  static readonly tries = 2;
  static readonly backoff = [10];
  handle(payload: JobPayload<typeof FlakyJob>, job: JobContext): void {
    if (job.attempt === 1) throw new Error('first attempt');
    handled.push(payload.text);
  }
}

/** The driver as a custom one: only the members every driver has — so no `priorities`. */
function plainDriver(memory: MemoryQueueDriver): QueueDriver {
  return {
    push: (queue, payload, delaySeconds) => memory.push(queue, payload, delaySeconds),
    reserve: (queues) => memory.reserve(queues),
    ack: (job, next) => memory.ack(job, next),
    release: (job, delay, options) => memory.release(job, delay, options),
    fail: (job) => memory.fail(job),
    size: (queue) => memory.size(queue),
    queues: () => memory.queues(),
  };
}

function provider(
  drivers: Record<string, QueueDriverFactory>,
  stores: Record<string, () => MemoryFailedJobStore> = {},
): ServiceProviderClass {
  const Provider = class {
    static queueDrivers = drivers;
    static failedJobDrivers = stores;
  };

  Object.defineProperty(Provider, 'name', { value: 'PriorityPackage' });

  return Provider as unknown as ServiceProviderClass;
}

function boot(providers: ServiceProviderClass[], env: Record<string, string>, clock?: TestClock): Promise<Application> {
  const modules: ModuleDefinition[] = [{ name: 'test', jobs: [NoteJob, FlakyJob] }];

  return createApplication(
    {
      root: tempDir('marmeon-queue-priority-'),
      discover: false,
      providers: [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider, ...providers],
      modules,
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
        container.instance(Logger, silent);
        if (clock) container.instance(Clock, clock);
      },
    },
  );
}

/** An app on a memory driver it hands back, in a connection of its own. */
async function memoryApp(clock?: TestClock) {
  const memory = new MemoryQueueDriver(clock ? { clock } : {});
  const store = new MemoryFailedJobStore();
  const application = await boot(
    [provider({ 'memory-x': () => ({ driver: memory, queue: 'default', retryAfterSeconds: 90 }) }, { 'failed-x': () => store })],
    { QUEUE_DRIVER: 'memory-x', QUEUE_FAILED_DRIVER: 'failed-x' },
    clock,
  );
  const run = () =>
    application.container
      .make(QueueConnections)
      .worker('memory-x', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });

  return {
    application,
    memory,
    store,
    queue: application.container.make(Queue),
    run,
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

const note = (text: string) => ({ text });

describe('dispatch with a priority', () => {
  it('runs the lowest number first', async () => {
    handled.length = 0;
    await using ctx = await memoryApp();
    await ctx.queue.dispatch(NoteJob, note('five'), { priority: 5 });
    await ctx.queue.dispatch(NoteJob, note('zero'));
    await ctx.queue.dispatch(NoteJob, note('minus-five'), { priority: -5 });
    await ctx.run();
    expect(handled).toEqual(['minus-five', 'zero', 'five']);
  });

  it('keeps the order of arrival among equal priorities', async () => {
    handled.length = 0;
    await using ctx = await memoryApp();
    for (const text of ['a', 'b', 'c']) await ctx.queue.dispatch(NoteJob, note(text), { priority: 1 });
    await ctx.queue.dispatch(NoteJob, note('d'));
    await ctx.run();
    expect(handled).toEqual(['d', 'a', 'b', 'c']);
  });

  it('writes the priority into the record only when it is not 0', async () => {
    await using ctx = await memoryApp();
    await ctx.queue.dispatch(NoteJob, note('plain'));
    await ctx.queue.dispatch(NoteJob, note('zero'), { priority: 0 });
    await ctx.queue.dispatch(NoteJob, note('low'), { priority: -2 });
    const records = ctx.memory.entries().map((entry) => JSON.parse(entry.payload) as Record<string, unknown>);

    expect(records.map((record) => record.priority)).toEqual([undefined, undefined, -2]);
    expect(records.map((_, index) => 'priority' in records[index]!)).toEqual([false, false, true]);
    expect(ctx.memory.entries().map((entry) => entry.priority)).toEqual([0, 0, -2]);
  });

  it('keeps a delayed job at its priority once it is due', async () => {
    handled.length = 0;
    const clock = new TestClock();

    clock.freeze();
    await using ctx = await memoryApp(clock);
    await ctx.queue.dispatch(NoteJob, note('plain'));
    await ctx.queue.dispatch(NoteJob, note('urgent'), { priority: -5, delay: 30 });
    clock.travel({ seconds: 30 });
    await ctx.run();
    expect(handled).toEqual(['urgent', 'plain']);
  });

  it('keeps the priority of a job that is put back', async () => {
    await using ctx = await memoryApp();
    await ctx.memory.push('default', 'early', 0);
    await ctx.memory.push('default', 'urgent', 0, { priority: -3 });
    const claimed = await ctx.memory.reserve(['default']);

    expect(claimed?.payload).toBe('urgent');
    await ctx.memory.release(claimed!, 0);
    expect(ctx.memory.entries().find((entry) => entry.payload === 'urgent')?.priority).toBe(-3);
    expect((await ctx.memory.reserve(['default']))?.payload).toBe('urgent');
  });

  it('lets every link of a chain carry the priority, so the next link keeps its place', async () => {
    handled.length = 0;
    await using ctx = await memoryApp();
    await ctx.queue.chain(
      [
        [NoteJob, note('first')],
        [NoteJob, note('second')],
      ],
      { priority: -3 },
    );
    await ctx.queue.dispatch(NoteJob, note('other'), { priority: -1 });
    await ctx.run();
    expect(handled).toEqual(['first', 'second', 'other']);
  });

  it('gives bulk() jobs the priority through pushMany', async () => {
    handled.length = 0;
    await using ctx = await memoryApp();
    await ctx.queue.dispatch(NoteJob, note('plain'));
    await ctx.queue.bulk(
      [
        [NoteJob, note('x')],
        [NoteJob, note('y')],
      ],
      { priority: -1 },
    );
    await ctx.run();
    expect(handled).toEqual(['x', 'y', 'plain']);
  });

  it('queue:retry queues a failed job again with its priority', async () => {
    await using ctx = await memoryApp();
    const record = {
      v: 1,
      uuid: 'retry-me',
      job: 'test.note',
      data: { text: 'again' },
      tries: 1,
      backoff: [],
      dispatchedAt: 1,
      priority: -4,
    };

    await ctx.store.record({
      uuid: 'retry-me',
      connection: 'memory-x',
      queue: 'default',
      job: 'test.note',
      payload: JSON.stringify(record),
      exception: 'x',
      failedAt: 1,
    });
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(`error: ${line}`),
      warn: () => {},
      line: () => {},
    };

    expect(
      await ctx.application.container
        .make(QueueRetryCommand)
        .handle({ root: tempDir('marmeon-queue-priority-'), args: ['retry-me'], options: {}, output } as never),
    ).toBe(0);
    expect(ctx.memory.entries().map((entry) => entry.priority)).toEqual([-4]);
  });

  it('queue:retry refuses a prioritised job on a connection that does not order by priority, and keeps it failed', async () => {
    const memory = new MemoryQueueDriver();
    const store = new MemoryFailedJobStore();
    const record = {
      v: 1,
      uuid: 'retry-me',
      job: 'test.note',
      data: { text: 'again' },
      tries: 1,
      backoff: [],
      dispatchedAt: 1,
      priority: 2,
    };

    await store.record({
      uuid: 'retry-me',
      connection: 'plain-x',
      queue: 'default',
      job: 'test.note',
      payload: JSON.stringify(record),
      exception: 'x',
      failedAt: 1,
    });
    await using app = await boot(
      [
        provider(
          { 'plain-x': () => ({ driver: plainDriver(memory), queue: 'default', retryAfterSeconds: 90 }) },
          { 'failed-x': () => store },
        ),
      ],
      { QUEUE_DRIVER: 'plain-x', QUEUE_FAILED_DRIVER: 'failed-x' },
    );
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(`error: ${line}`),
      warn: () => {},
      line: () => {},
    };

    expect(
      await app.container
        .make(QueueRetryCommand)
        .handle({ root: tempDir('marmeon-queue-priority-'), args: ['retry-me'], options: {}, output } as never),
    ).toBe(1);
    expect(lines.join('\n')).toMatch(/does not order jobs by priority/);
    expect(memory.entries()).toEqual([]);
    expect(await store.find('retry-me')).toBeDefined();
  });
});

describe('a job that is put back', () => {
  it('runs before a job of a higher number once its backoff is over', async () => {
    handled.length = 0;
    const clock = new TestClock();

    clock.freeze();
    await using ctx = await memoryApp(clock);
    await ctx.queue.dispatch(NoteJob, note('plain'), { delay: 10 });
    await ctx.queue.dispatch(FlakyJob, note('flaky'), { priority: -3 });
    expect(await ctx.run()).toMatchObject({ processed: 1, released: 1 });
    expect(handled).toEqual([]);
    clock.travel({ seconds: 10 });
    await ctx.run();
    expect(handled).toEqual(['flaky', 'plain']);
  });
});

describe('a unique job with a priority', () => {
  it('is queued once, with its priority, and runs by it', async () => {
    handled.length = 0;
    await using ctx = await memoryApp();
    await ctx.queue.dispatch(NoteJob, note('plain'));
    const first = await ctx.queue.dispatch(NoteJob, note('unique'), { unique: 'k', priority: -2 });
    const second = await ctx.queue.dispatch(NoteJob, note('again'), { unique: 'k', priority: -2 });

    expect(typeof first).toBe('string');
    expect(second).toBeUndefined();
    expect(ctx.memory.entries().map((entry) => entry.priority)).toEqual([0, -2]);
    await ctx.run();
    expect(handled).toEqual(['unique', 'plain']);
  });

  it('asks the driver before it takes the key: a refused dispatch holds no lock', async () => {
    const memory = new MemoryQueueDriver();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const driver: QueueDriver = {
      ...plainDriver(memory),
      priorities: async () => {
        asked();
        await gate;

        return false;
      },
    };

    await using app = await boot([provider({ 'gate-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }) })], {
      QUEUE_DRIVER: 'gate-x',
    });
    const queue = app.container.make(Queue);
    const refused = queue.dispatch(NoteJob, note('a'), { unique: 'k', priority: 1 }).catch((error: unknown) => error);

    await reached;
    // While the check of the first waits, the key must still be free.
    const second = await queue.dispatch(NoteJob, note('b'), { unique: 'k' });

    expect(typeof second).toBe('string');
    release();
    expect(await refused).toBeInstanceOf(QueueError);
    expect(memory.entries()).toHaveLength(1);
  });
});

describe('a priority that is not allowed', () => {
  it.each([1.5, 1001, -1001, Number.NaN, Number.POSITIVE_INFINITY, 'x', '1', null])(
    'refuses %j in dispatch, bulk and chain and queues nothing',
    async (priority) => {
      await using ctx = await memoryApp();
      const options = { priority: priority as number };

      await expect(ctx.queue.dispatch(NoteJob, note('a'), options)).rejects.toThrow(QueueError);
      await expect(ctx.queue.dispatch(NoteJob, note('a'), options)).rejects.toThrow(
        /priority must be a whole number from -1000 to 1000/,
      );
      await expect(
        ctx.queue.bulk(
          [
            [NoteJob, note('a')],
            [NoteJob, note('b')],
          ],
          options,
        ),
      ).rejects.toThrow(QueueError);
      await expect(
        ctx.queue.chain(
          [
            [NoteJob, note('a')],
            [NoteJob, note('b')],
          ],
          options,
        ),
      ).rejects.toThrow(QueueError);
      expect(ctx.memory.entries()).toEqual([]);
    },
  );

  it('accepts the limits', async () => {
    await using ctx = await memoryApp();
    await ctx.queue.dispatch(NoteJob, note('a'), { priority: 1000 });
    await ctx.queue.dispatch(NoteJob, note('b'), { priority: -1000 });
    expect(ctx.memory.entries().map((entry) => entry.priority)).toEqual([1000, -1000]);
  });

  it('is refused by the fake too, and recorded with its priority when it is allowed', async () => {
    await using app = await boot([], { QUEUE_DRIVER: 'sync' });
    const fake = new QueueFake(app.container);

    await expect(fake.dispatch(NoteJob, note('a'), { priority: 1.5 })).rejects.toBeInstanceOf(QueueError);
    fake.assertNothingDispatched();
    await fake.dispatch(NoteJob, note('b'), { priority: -2 });
    await fake.dispatch(NoteJob, note('c'));
    expect(fake.dispatched(NoteJob).map((entry) => entry.priority)).toEqual([-2, 0]);
  });
});

describe('a driver that does not order by priority', () => {
  it.each([
    ['has no priorities()', plainDriver],
    ['resolves false', (memory: MemoryQueueDriver) => ({ ...plainDriver(memory), priorities: async () => false })],
    [
      'resolves something but true',
      (memory: MemoryQueueDriver) => ({
        ...plainDriver(memory),
        priorities: (async () => 'yes') as unknown as () => Promise<boolean>,
      }),
    ],
  ])('refuses a priority when it %s — and takes a dispatch without one', async (_name, make) => {
    const memory = new MemoryQueueDriver();

    await using app = await boot(
      [provider({ 'plain-x': () => ({ driver: make(memory), queue: 'default', retryAfterSeconds: 90 }) })],
      { QUEUE_DRIVER: 'plain-x' },
    );
    const queue = app.container.make(Queue);
    const refused = await queue.dispatch(NoteJob, note('a'), { priority: 1 }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(QueueError);
    expect((refused as Error).message).toBe('The custom queue connection "plain-x" does not order jobs by priority.');
    await expect(
      queue.bulk(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: -1 },
      ),
    ).rejects.toThrow(/does not order jobs by priority/);
    await expect(
      queue.chain(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: -1 },
      ),
    ).rejects.toThrow(/does not order jobs by priority/);
    expect(memory.entries()).toEqual([]);
    await queue.dispatch(NoteJob, note('b'), { priority: 0 });
    await queue.dispatch(NoteJob, note('c'));
    expect(memory.entries()).toHaveLength(2);
  });

  it('is told the priority, in the entries of pushMany and in the options of push', async () => {
    const seen: unknown[] = [];
    const memory = new MemoryQueueDriver();
    const driver: QueueDriver = {
      ...plainDriver(memory),
      priorities: async () => true,
      push: async (queue, payload, delaySeconds, options) => {
        seen.push(options);

        return memory.push(queue, payload, delaySeconds, options);
      },
      pushMany: async (entries) => {
        seen.push(entries.map((entry) => entry.priority));
      },
    };

    await using app = await boot([provider({ 'spy-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }) })], {
      QUEUE_DRIVER: 'spy-x',
    });
    const queue = app.container.make(Queue);

    await queue.dispatch(NoteJob, note('a'));
    await queue.dispatch(NoteJob, note('b'), { priority: 3 });
    await queue.bulk(
      [
        [NoteJob, note('c')],
        [NoteJob, note('d')],
      ],
      { priority: -3 },
    );
    expect(seen).toEqual([undefined, { priority: 3 }, [-3, -3]]);
  });

  it('is ignored by the sync connection when it is valid, which runs the job at once', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'sync' });
    await app.container.make(Queue).dispatch(NoteJob, note('now'), { priority: 5 });
    expect(handled).toEqual(['now']);
  });

  it('is refused by the sync connection when it is not a whole number in range, and nothing runs', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'sync' });
    const queue = app.container.make(Queue);

    await expect(queue.dispatch(NoteJob, note('never'), { priority: 1.5 })).rejects.toThrow(QueueError);
    await expect(
      queue.bulk(
        [
          [NoteJob, note('never')],
          [NoteJob, note('never')],
        ],
        { priority: 1001 },
      ),
    ).rejects.toThrow(QueueError);
    expect(handled).toEqual([]);
  });

  it('is refused by the database connection, and the jobs table stays empty', async () => {
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    await migrate(app.container.make(Connections), { priorities: false });
    const queue = app.container.make(Queue);
    const name = app.container.make(QueueConnections).default;
    const message = `The jobs table of the "${name}" queue connection ${PRIORITY_COLUMN_MISSING}`;

    await expect(queue.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(message);
    await expect(
      queue.bulk(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: -1 },
      ),
    ).rejects.toThrow(message);
    await expect(
      queue.chain(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: -1 },
      ),
    ).rejects.toThrow(message);
    await expect(queue.dispatch(NoteJob, note('a'), { priority: 1, unique: 'k' })).rejects.toThrow(message);
    await expect(
      queue.dispatch(NoteJob, note('a'), { priority: 1, unique: 'e', uniqueUntil: 'expiry', uniqueFor: 60 }),
    ).rejects.toThrow(message);
    expect(await queue.size()).toBe(0);
    await queue.dispatch(NoteJob, note('b'), { unique: 'k' });
    expect(await queue.size()).toBe(1);
    // Neither refused unique dispatch took its key: an 'expiry' key would otherwise hold for the whole window.
    expect(typeof (await queue.dispatch(NoteJob, note('c'), { unique: 'e', uniqueUntil: 'expiry', uniqueFor: 60 }))).toBe(
      'string',
    );
    expect(await queue.size()).toBe(2);
  });
});

describe('a priority on the database connection', () => {
  it('is taken once the jobs table has the column, and the worker runs the jobs by it', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    await migrate(app.container.make(Connections));
    const queue = app.container.make(Queue);

    await queue.dispatch(NoteJob, note('plain'));
    await queue.dispatch(NoteJob, note('urgent'), { priority: -3 });
    await queue.bulk(
      [
        [NoteJob, note('bulk 1')],
        [NoteJob, note('bulk 2')],
      ],
      { priority: 4 },
    );
    await queue.chain(
      [
        [NoteJob, note('chain 1')],
        [NoteJob, note('chain 2')],
      ],
      { priority: -1 },
    );
    const connections = app.container.make(QueueConnections);

    await connections.worker(connections.default, 10).run({ queues: ['default'], stopWhenEmpty: true });
    expect(handled).toEqual(['urgent', 'chain 1', 'chain 2', 'plain', 'bulk 1', 'bulk 2']);
  });

  it('is refused with what to run while the jobs table lacks the column — and the queue notices a migration only after a restart', async () => {
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    const connections = app.container.make(Connections);

    await migrate(connections, { priorities: false });
    const queue = app.container.make(Queue);

    await expect(queue.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(
      /has no integer column `priority` that this process knows of: run marmeon make:queue-table .*marmeon migrate \(rename a column `priority` of your own first\), then restart the processes that dispatch or work jobs\./,
    );
    await sql`alter table jobs add column priority integer not null default 0`.execute(connections.get());
    // Asked once, kept: this process still counts the table as it found it.
    await expect(queue.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(/has no integer column `priority`/);
    expect(await queue.size()).toBe(0);
  });
});

describe('queue:retry', () => {
  async function retry(driver: QueueDriver, payload: Record<string, unknown>) {
    const store = new MemoryFailedJobStore();

    await store.record({
      uuid: 'retry-me',
      connection: 'x',
      queue: 'default',
      job: 'test.note',
      payload: JSON.stringify({
        v: 1,
        uuid: 'retry-me',
        job: 'test.note',
        data: { text: 'again' },
        tries: 1,
        backoff: [],
        dispatchedAt: 1,
        ...payload,
      }),
      exception: 'x',
      failedAt: 1,
    });
    await using app = await boot(
      [provider({ x: () => ({ driver, queue: 'default', retryAfterSeconds: 90 }) }, { 'failed-x': () => store })],
      { QUEUE_DRIVER: 'x', QUEUE_FAILED_DRIVER: 'failed-x' },
    );
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(`error: ${line}`),
      warn: () => {},
      line: () => {},
    };
    const code = await app.container
      .make(QueueRetryCommand)
      .handle({ root: tempDir('marmeon-queue-priority-'), args: ['retry-me'], options: {}, output } as never);

    return { code, lines, failed: await store.find('retry-me') };
  }

  it('refuses a driver whose priorities() resolves something but true', async () => {
    const memory = new MemoryQueueDriver();
    const { code, lines, failed } = await retry(
      { ...plainDriver(memory), priorities: (async () => 'yes') as unknown as () => Promise<boolean> },
      { priority: 1 },
    );

    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/stays failed: The custom queue connection "x" does not order jobs by priority\./);
    expect(memory.entries()).toEqual([]);
    expect(failed).toBeDefined();
  });

  it('queues a job again without a stored priority that is out of range', async () => {
    const memory = new MemoryQueueDriver();
    const { code, failed } = await retry(memory, { priority: 1e9 });

    expect(code).toBe(0);
    expect(failed).toBeUndefined();
    const [entry] = memory.entries();

    expect(entry?.priority).toBe(0);
    expect(JSON.parse(entry!.payload)).not.toHaveProperty('priority');
  });

  it('queues a job again on a driver that has no priorities when the record has none', async () => {
    const memory = new MemoryQueueDriver();

    expect((await retry(plainDriver(memory), {})).code).toBe(0);
    expect(memory.entries()).toHaveLength(1);
  });
});

describe("a column priority of the app's own", () => {
  it('is not used for ordering: a dispatch with a priority is refused, and jobs without one still run', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    const connections = app.container.make(Connections);

    await migrate(connections, { priorities: false });
    await sql`alter table jobs add column priority varchar(20)`.execute(connections.get());
    const queue = app.container.make(Queue);

    await expect(queue.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(/has no integer column `priority`/);
    await queue.dispatch(NoteJob, note('b'));
    const queues = app.container.make(QueueConnections);

    await queues.worker(queues.default, 10).run({ queues: ['default'], stopWhenEmpty: true });
    expect(handled).toEqual(['b']);
  });
});

describe('a chain on the database connection without the priority column', () => {
  it('runs every link through the worker', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    await migrate(app.container.make(Connections), { priorities: false });
    await app.container.make(Queue).chain([
      [NoteJob, note('link 1')],
      [NoteJob, note('link 2')],
      [NoteJob, note('link 3')],
    ]);
    const connections = app.container.make(QueueConnections);

    await connections.worker(connections.default, 10).run({ queues: ['default'], stopWhenEmpty: true });
    expect(handled).toEqual(['link 1', 'link 2', 'link 3']);
  });
});

describe('queue:retry on the database connection', () => {
  const lines = () => {
    const out: string[] = [];

    return {
      out,
      output: {
        success: (line: string) => out.push(line),
        error: (line: string) => out.push(`error: ${line}`),
        warn: () => {},
        line: () => {},
      },
    };
  };
  const retryOn = async (priorities: boolean) => {
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    await migrate(app.container.make(Connections), { priorities });
    const connections = app.container.make(QueueConnections);
    const record = {
      v: 1,
      uuid: 'retry-me',
      job: 'test.note',
      data: { text: 'again' },
      tries: 1,
      backoff: [],
      dispatchedAt: 1,
      priority: -4,
    };

    await connections.failed().record({
      uuid: 'retry-me',
      connection: connections.default,
      queue: 'default',
      job: 'test.note',
      payload: JSON.stringify(record),
      exception: 'x',
      failedAt: 1,
    });
    const { out, output } = lines();
    const code = await app.container
      .make(QueueRetryCommand)
      .handle({ root: tempDir('marmeon-queue-priority-'), args: ['retry-me'], options: {}, output } as never);
    const rows = await sql<{
      payload: string;
      priority: number | string | null;
    }>`select payload, ${priorities ? sql`priority` : sql`null`} as priority from jobs`.execute(
      app.container.make(Connections).get(),
    );

    return { code, out, rows: rows.rows, failed: await connections.failed().find('retry-me') };
  };

  it('keeps the priority of the job in the table when the jobs table has the column', async () => {
    const { code, rows, failed } = await retryOn(true);

    expect(code).toBe(0);
    expect(failed).toBeUndefined();
    expect(rows.map((row) => Number(row.priority))).toEqual([-4]);
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ priority: -4 });
  });

  it('stays failed, with what to run, when the jobs table has no column', async () => {
    const { code, out, rows, failed } = await retryOn(false);

    expect(code).toBe(1);
    expect(out.join('\n')).toContain(`The jobs table of the "database" queue connection ${PRIORITY_COLUMN_MISSING}`);
    expect(rows).toEqual([]);
    expect(failed).toBeDefined();
  });
});

describe('the queue fake', () => {
  it('refuses a priority on a connection that does not order by it, exactly like the real queue, and records nothing', async () => {
    await using app = await boot([], { QUEUE_DRIVER: 'database' });
    await migrate(app.container.make(Connections), { priorities: false });
    const fake = new QueueFake(app.container);
    const name = app.container.make(QueueConnections).default;
    const message = `The jobs table of the "${name}" queue connection ${PRIORITY_COLUMN_MISSING}`;
    const real = await app.container
      .make(Queue)
      .dispatch(NoteJob, note('a'), { priority: 1 })
      .catch((error: unknown) => error);

    expect((real as Error).message).toBe(message);
    await expect(fake.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(message);
    await expect(
      fake.bulk(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: 1 },
      ),
    ).rejects.toThrow(message);
    await expect(
      fake.chain(
        [
          [NoteJob, note('a')],
          [NoteJob, note('b')],
        ],
        { priority: 1 },
      ),
    ).rejects.toThrow(message);
    await expect(fake.dispatch(NoteJob, note('a'), { priority: 1, unique: 'k' })).rejects.toThrow(message);
    await expect(
      fake.dispatch(NoteJob, note('a'), { priority: 1, unique: 'e', uniqueUntil: 'expiry', uniqueFor: 60 }),
    ).rejects.toThrow(message);
    fake.assertNothingDispatched();
    expect(fake.pending()).toEqual([]);
    // The refused unique dispatches took no key.
    expect(typeof (await fake.dispatch(NoteJob, note('b'), { unique: 'k' }))).toBe('string');
    expect(typeof (await fake.dispatch(NoteJob, note('b'), { unique: 'e', uniqueUntil: 'expiry', uniqueFor: 60 }))).toBe(
      'string',
    );
    await fake.dispatch(NoteJob, note('c'), { priority: 0 });
    expect(fake.pending()).toHaveLength(3);
  });

  it('takes a priority on a connection that orders by it', async () => {
    handled.length = 0;
    const memory = new MemoryQueueDriver();

    await using app = await boot(
      [provider({ 'memory-x': () => ({ driver: memory, queue: 'default', retryAfterSeconds: 90 }) })],
      { QUEUE_DRIVER: 'database' },
    );
    const fake = new QueueFake(app.container);

    await fake.dispatch(NoteJob, note('plain'), { connection: 'memory-x' });
    await fake.dispatch(NoteJob, note('urgent'), { connection: 'memory-x', priority: -1 });
    expect(fake.dispatched(NoteJob).map((entry) => entry.priority)).toEqual([0, -1]);
    await fake.work();
    expect(handled).toEqual(['urgent', 'plain']);
    expect(memory.entries()).toEqual([]);
  });

  it('records the priority of an expiry dispatch next to its key, and keeps the key past work()', async () => {
    handled.length = 0;
    const memory = new MemoryQueueDriver();

    await using app = await boot(
      [provider({ 'memory-x': () => ({ driver: memory, queue: 'default', retryAfterSeconds: 90 }) })],
      { QUEUE_DRIVER: 'database' },
    );
    const fake = new QueueFake(app.container);
    const options = { connection: 'memory-x', priority: 5, unique: 'digest', uniqueUntil: 'expiry', uniqueFor: 60 } as const;

    expect(typeof (await fake.dispatch(NoteJob, note('first'), options))).toBe('string');
    expect(fake.dispatched(NoteJob).map(({ priority, unique }) => ({ priority, unique }))).toEqual([
      { priority: 5, unique: { key: 'digest', forSeconds: 60, until: 'expiry' } },
    ]);
    await fake.work();
    expect(handled).toEqual(['first']);
    expect(await fake.dispatch(NoteJob, note('second'), options)).toBeUndefined();
  });

  it('asks the driver of using(trx), like the real queue', async () => {
    const memory = new MemoryQueueDriver();
    const driver: QueueDriver = {
      ...plainDriver(memory),
      using: () => ({ ...plainDriver(memory), priorities: async () => true }),
    };

    await using app = await boot([provider({ 'trx-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }) })], {
      QUEUE_DRIVER: 'trx-x',
    });
    const fake = new QueueFake(app.container);

    await expect(fake.dispatch(NoteJob, note('a'), { priority: 1 })).rejects.toThrow(/does not order jobs by priority/);
    await fake.using({ selectFrom: () => {}, isTransaction: true } as never).dispatch(NoteJob, note('b'), { priority: 1 });
    expect(fake.dispatched(NoteJob).map((entry) => entry.priority)).toEqual([1]);
  });

  it('records the priority of bulk() and chain() jobs and runs them by it', async () => {
    handled.length = 0;
    await using app = await boot([], { QUEUE_DRIVER: 'sync' });
    const fake = new QueueFake(app.container);

    await fake.dispatch(NoteJob, note('plain'));
    await fake.bulk(
      [
        [NoteJob, note('x')],
        [NoteJob, note('y')],
      ],
      { priority: -1 },
    );
    await fake.chain(
      [
        [NoteJob, note('first')],
        [NoteJob, note('second')],
      ],
      { priority: -2 },
    );
    expect(fake.dispatched(NoteJob).map((entry) => [entry.payload.text, entry.priority])).toEqual([
      ['plain', 0],
      ['x', -1],
      ['y', -1],
      ['first', -2],
    ]);
    await fake.work();
    expect(handled).toEqual(['first', 'second', 'x', 'y', 'plain']);
  });

  it('hands a worker without queues the head that became due first, each queue offering its lowest priority', async () => {
    handled.length = 0;
    const clock = new TestClock();

    clock.freeze();
    await using app = await boot([], { QUEUE_DRIVER: 'sync' }, clock);
    const fake = new QueueFake(app.container);

    await fake.dispatch(NoteJob, note('a1'), { queue: 'a' });
    clock.travel({ seconds: 1 });
    await fake.dispatch(NoteJob, note('b1'), { queue: 'b', priority: -5 });
    await fake.dispatch(NoteJob, note('a2'), { queue: 'a', priority: -9 });
    await fake.work();
    // Heads: `a` offers a2 (-9, due at 1 s), `b` offers b1 (-5, due at 1 s). Both became due together, so the older one (b1) goes first;
    // then a2 is `a`'s head again, and a1 — due earlier, but with a higher number — comes last.
    expect(handled).toEqual(['b1', 'a2', 'a1']);
  });
});

describe('the stored priority', () => {
  const record = (extra: Record<string, unknown>) =>
    JSON.stringify({ v: 1, uuid: 'u', job: 'test.note', data: {}, tries: 1, backoff: [], dispatchedAt: 1, ...extra });
  const priorityOf = (extra: Record<string, unknown>) =>
    (parseRecord(record(extra)) as { record: { priority?: number } }).record.priority;

  it('is read when it is a whole number in range', () => {
    expect(priorityOf({ priority: -1000 })).toBe(-1000);
    expect(priorityOf({ priority: 7 })).toBe(7);
  });

  it.each([1e9, -1001, '1', 1.5, null, true, 0, [1]])('is dropped when it is %j', (priority) => {
    expect(priorityOf({ priority })).toBeUndefined();
    expect(parseRecord(record({ priority }))).toMatchObject({ kind: 'record' });
  });

  it('is dropped from a link of a chain the same way', () => {
    const chain = [
      { v: 1, uuid: 'l', job: 'test.note', data: {}, tries: 1, backoff: [], dispatchedAt: 1, priority: 1e9 },
      { v: 1, uuid: 'm', job: 'test.note', data: {}, tries: 1, backoff: [], dispatchedAt: 1, priority: 4 },
    ];
    const parsed = parseRecord(record({ chain })) as unknown as { record: { chain: { priority?: number }[] } };

    expect(parsed.record.chain.map((link) => link.priority)).toEqual([undefined, 4]);
  });
});

describe('the memory driver with several queues', () => {
  const setup = () => {
    const clock = new TestClock();

    clock.freeze();

    return { clock, driver: new MemoryQueueDriver({ clock, retryAfterSeconds: 90 }) };
  };

  it('takes the lowest priority of one queue in reserveAny', async () => {
    const { driver } = setup();

    await driver.push('a', 'plain', 0);
    await driver.push('a', 'urgent', 0, { priority: -5 });
    await driver.push('a', 'late', 0, { priority: 5 });
    expect((await driver.reserveAny())?.payload).toBe('urgent');
    expect((await driver.reserveAny())?.payload).toBe('plain');
    expect((await driver.reserveAny())?.payload).toBe('late');
  });

  it('still picks the queue of the oldest due job in reserveAny: a priority never jumps another queue', async () => {
    const { clock, driver } = setup();

    await driver.push('a', 'older', 0);
    clock.travel({ seconds: 1 });
    await driver.push('b', 'urgent', 0, { priority: -5 });
    expect((await driver.reserveAny())?.payload).toBe('older');
    expect((await driver.reserveAny())?.payload).toBe('urgent');
  });

  it('hands out heads due at the same time in their order of arrival in reserveAny', async () => {
    const { driver } = setup();

    // Queue a is seen first, but its head arrives after the head of b.
    await driver.push('a', 'a-late', 0, { priority: 5 });
    await driver.push('b', 'b-first', 0);
    await driver.push('a', 'a-urgent', 0, { priority: -5 });
    expect((await driver.reserveAny())?.payload).toBe('b-first');
    expect((await driver.reserveAny())?.payload).toBe('a-urgent');
    expect((await driver.reserveAny())?.payload).toBe('a-late');
  });

  it('takes an expired claim before a due job of any priority in reserveAny', async () => {
    const { clock, driver } = setup();

    await driver.push('a', 'stuck', 0);
    expect((await driver.reserveAny())?.payload).toBe('stuck');
    clock.travel({ seconds: 91 });
    await driver.push('a', 'urgent', 0, { priority: -5 });
    expect((await driver.reserveAny())?.payload).toBe('stuck');
    expect((await driver.reserveAny())?.payload).toBe('urgent');
  });

  it('does not let a job with a high number keep its queue from being asked: the head that became due first goes first', async () => {
    const { clock, driver } = setup();

    await driver.push('reports', 'O', 0, { priority: 10 });
    clock.travel({ seconds: 5 });
    await driver.push('mail', 'M', 0);
    for (const label of ['R1', 'R2', 'R3', 'R4']) {
      clock.travel({ seconds: 1 });
      await driver.push('reports', label, 0);
    }

    clock.travel({ seconds: 10 });
    // reports offers R1 (the lowest number, due at 6 s), mail offers M (due at 5 s): M first, then reports by priority, O last.
    const order: (string | undefined)[] = [];

    for (let index = 0; index < 6; index++) order.push((await driver.reserveAny())?.payload);
    expect(order).toEqual(['M', 'R1', 'R2', 'R3', 'R4', 'O']);
  });

  it('takes the queues of reserve in the order given, whatever the priorities', async () => {
    const { driver } = setup();

    await driver.push('a', 'plain', 0);
    await driver.push('b', 'urgent', 0, { priority: -5 });
    expect((await driver.reserve(['a', 'b']))?.payload).toBe('plain');
    expect((await driver.reserve(['a', 'b']))?.payload).toBe('urgent');
  });

  it('lets an expired claim compete at its own priority in reserve', async () => {
    const { clock, driver } = setup();

    await driver.push('a', 'stuck', 0, { priority: 3 });
    expect((await driver.reserve(['a']))?.payload).toBe('stuck');
    clock.travel({ seconds: 91 });
    await driver.push('a', 'urgent', 0, { priority: -1 });
    expect((await driver.reserve(['a']))?.payload).toBe('urgent');
    expect((await driver.reserve(['a']))?.payload).toBe('stuck');
  });
});
