import { CacheServiceProvider } from '@marmeon/cache';
import {
  createApplication,
  listen,
  Logger,
  type Application,
  type ModuleDefinition,
  type ServiceProviderClass,
} from '@marmeon/core';
import { channels, type QueueDispatchMessage } from '@marmeon/core/diagnostics';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import type { QueueDriver, QueueDriverFactory } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { QueueFake } from './fake.ts';
import { JobQueued, Queue, QueueConfig, QueueServiceProvider, type JobClass, type JobContext, type JobPayload } from './index.ts';
import { checkJobClass, QueueError, QueueSetupError } from './registry.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// A job class's `static queue` and `static connection` are the defaults of its dispatches: the option wins, then the class,
// then the connection's own queue and the default connection.

const queued: { connection: string; queue: string; job: string }[] = [];
/** What the jobs on the sync connection saw of their own context. */
const ran: { job: string; queue: string; connection: string }[] = [];
/** How often the factory of the provider connection `boom-x` ran — the fake runs it only to check a priority and for a dispatch or read through `using(trx)`, as the real queue does. */
const factoryRuns = { boom: 0 };

class QueuedRecorder {
  handle(event: JobQueued): void {
    queued.push({ connection: event.connection, queue: event.queue, job: event.job });
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({ n: v.number() });
  handle(_payload: JobPayload<typeof PlainJob>): void {}
}

class MailJob {
  static readonly job = 'test.mail';
  static readonly schema = v.object({ n: v.number() });
  static readonly queue = 'mail';
  handle(_payload: JobPayload<typeof MailJob>): void {}
}

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ n: v.number() });
  static readonly queue = 'reports';
  handle(_payload: JobPayload<typeof ReportJob>): void {}
}

class RemoteJob {
  static readonly job = 'test.remote';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'remote-x';
  handle(_payload: JobPayload<typeof RemoteJob>): void {}
}

class RemoteMailJob {
  static readonly job = 'test.remote-mail';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'remote-x';
  static readonly queue = 'remote-mail';
  handle(_payload: JobPayload<typeof RemoteMailJob>): void {}
}

class HomeJob {
  static readonly job = 'test.home';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'home-x';
  handle(_payload: JobPayload<typeof HomeJob>): void {}
}

class DatabaseJob {
  static readonly job = 'test.database';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'database';
  handle(_payload: JobPayload<typeof DatabaseJob>): void {}
}

class LostJob {
  static readonly job = 'test.lost';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'nowhere-x';
  handle(_payload: JobPayload<typeof LostJob>): void {}
}

class SyncJob {
  static readonly job = 'test.sync';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'sync';
  static readonly queue = 'inline';
  handle(_payload: JobPayload<typeof SyncJob>, job: JobContext): void {
    ran.push({ job: job.name, queue: job.queue, connection: job.connection });
  }
}

class SyncOtherJob {
  static readonly job = 'test.sync-other';
  static readonly schema = v.object({ n: v.number() });
  static readonly connection = 'sync';
  static readonly queue = 'inline-other';
  handle(_payload: JobPayload<typeof SyncOtherJob>, job: JobContext): void {
    ran.push({ job: job.name, queue: job.queue, connection: job.connection });
  }
}

/** Only the members every driver has — no `priorities`. */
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

function provider(drivers: Record<string, QueueDriverFactory>): ServiceProviderClass {
  const Provider = class {
    static queueDrivers = drivers;
    static failedJobDrivers = { 'failed-x': () => new MemoryFailedJobStore() };
  };

  Object.defineProperty(Provider, 'name', { value: 'StaticsPackage' });

  return Provider as unknown as ServiceProviderClass;
}

/** An app whose default connection `home-x` and a second one `remote-x` keep their jobs in memory. */
async function boot(options: { plainRemote?: boolean; extraEnv?: Record<string, string> } = {}) {
  const home = new MemoryQueueDriver();
  const remote = new MemoryQueueDriver();
  const modules: ModuleDefinition[] = [
    {
      name: 'test',
      jobs: [PlainJob, MailJob, ReportJob, RemoteJob, RemoteMailJob, LostJob, SyncJob, SyncOtherJob, HomeJob, DatabaseJob],
      listeners: [listen(JobQueued, QueuedRecorder)],
    },
  ];
  const application: Application = await createApplication(
    {
      root: tempDir('marmeon-queue-job-statics-'),
      discover: false,
      providers: [
        DatabaseServiceProvider,
        CacheServiceProvider,
        QueueServiceProvider,
        provider({
          'home-x': () => ({ driver: home, queue: 'default', retryAfterSeconds: 90 }),
          'boom-x': () => {
            factoryRuns.boom++;
            throw new Error('the factory of boom-x must not run');
          },
          'remote-x': () => ({
            driver: options.plainRemote ? plainDriver(remote) : remote,
            queue: 'remote-default',
            retryAfterSeconds: 90,
          }),
        }),
      ],
      modules,
    },
    {
      env: {
        DB_MANAGED: 'false',
        DB_DRIVER: 'sqlite',
        DB_DATABASE: ':memory:',
        NODE_ENV: 'test',
        CACHE_DRIVER: 'memory',
        QUEUE_DRIVER: 'home-x',
        QUEUE_FAILED_DRIVER: 'failed-x',
        ...options.extraEnv,
      },
      override: (container) => container.instance(Logger, silent),
    },
  );
  const queuesOf = (driver: MemoryQueueDriver) => driver.entries().map((entry) => entry.queue);

  return {
    application,
    home,
    remote,
    queue: application.container.make(Queue),
    queuesOf,
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

describe('static queue and static connection of a job class', () => {
  it('queues a dispatch without options on the queue of its class', async () => {
    await using ctx = await boot();
    await ctx.queue.dispatch(MailJob, { n: 1 });
    await ctx.queue.dispatch(PlainJob, { n: 2 });
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail', 'default']);
  });

  it('lets the queue option of the dispatch win over the static queue', async () => {
    await using ctx = await boot();
    await ctx.queue.dispatch(MailJob, { n: 1 }, { queue: 'urgent' });
    expect(ctx.queuesOf(ctx.home)).toEqual(['urgent']);
  });

  it("uses the connection its class names, with that connection's default queue", async () => {
    await using ctx = await boot();
    await ctx.queue.dispatch(RemoteJob, { n: 1 });
    expect(ctx.home.entries()).toEqual([]);
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-default']);
  });

  it('lets the connection option of the dispatch win over the static connection', async () => {
    await using ctx = await boot();
    await ctx.queue.dispatch(RemoteJob, { n: 1 }, { connection: 'home-x' });
    expect(ctx.remote.entries()).toEqual([]);
    expect(ctx.queuesOf(ctx.home)).toEqual(['default']);
  });

  it('takes the queue and the connection from the class together', async () => {
    await using ctx = await boot();
    await ctx.queue.dispatch(RemoteMailJob, { n: 1 });
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-mail']);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('throws at the dispatch for a static connection that no configuration has, and queues nothing', async () => {
    await using ctx = await boot();
    await expect(ctx.queue.dispatch(LostJob, { n: 1 })).rejects.toThrow(/The queue connection "nowhere-x" is not configured/);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('checks the priority against the connection the class names, also for a unique dispatch', async () => {
    await using ctx = await boot({ plainRemote: true });
    await expect(ctx.queue.dispatch(RemoteJob, { n: 1 }, { priority: 1 })).rejects.toThrow(
      /The custom queue connection "remote-x" does not order jobs by priority/,
    );
    await expect(ctx.queue.dispatch(RemoteJob, { n: 1 }, { priority: 1, unique: 'k' })).rejects.toThrow(
      /The custom queue connection "remote-x" does not order jobs by priority/,
    );
    expect(ctx.remote.entries()).toEqual([]);
    // The default connection orders by priority: the same dispatch of a job without a static connection works.
    await ctx.queue.dispatch(PlainJob, { n: 1 }, { priority: 1 });
    expect(ctx.home.entries().map((entry) => entry.priority)).toEqual([1]);
  });

  it('runs a job whose class names the sync connection at the dispatch, and tells JobQueued the queue of the class', async () => {
    queued.length = 0;
    ran.length = 0;
    await using ctx = await boot();
    await ctx.queue.dispatch(SyncJob, { n: 1 });
    expect(queued).toEqual([{ connection: 'sync', queue: 'inline', job: 'test.sync' }]);
    expect(ran).toEqual([{ job: 'test.sync', queue: 'inline', connection: 'sync' }]);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('puts the effective queue and connection into JobQueued', async () => {
    queued.length = 0;
    await using ctx = await boot();
    await ctx.queue.dispatch(MailJob, { n: 1 });
    await ctx.queue.dispatch(MailJob, { n: 2 }, { queue: 'urgent' });
    await ctx.queue.dispatch(RemoteJob, { n: 3 });
    await ctx.queue.dispatch(PlainJob, { n: 4 });
    expect(queued).toEqual([
      { connection: 'home-x', queue: 'mail', job: 'test.mail' },
      { connection: 'home-x', queue: 'urgent', job: 'test.mail' },
      { connection: 'remote-x', queue: 'remote-default', job: 'test.remote' },
      { connection: 'home-x', queue: 'default', job: 'test.plain' },
    ]);
  });

  it('names the effective queue and connection on the queue.dispatch channel', async () => {
    await using ctx = await boot();
    const seen: QueueDispatchMessage[] = [];
    const off = channels.subscribe(ctx.application, 'queue.dispatch', { end: (message) => void seen.push(message) });

    try {
      await ctx.queue.dispatch(RemoteMailJob, { n: 1 });
      await ctx.queue.dispatch(RemoteMailJob, { n: 1 }, { queue: 'o', connection: 'home-x' });
      await ctx.queue.dispatch(PlainJob, { n: 1 });
    } finally {
      off();
    }

    expect(seen.map(({ connection, queue }) => ({ connection, queue }))).toEqual([
      { connection: 'remote-x', queue: 'remote-mail' },
      { connection: 'home-x', queue: 'o' },
      { connection: 'home-x', queue: 'default' },
    ]);
  });

  it('keeps one unique lock for a job whatever queue its dispatches reach', async () => {
    await using ctx = await boot();
    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, { unique: 'once' })).toBeTypeOf('string');
    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, { unique: 'once', queue: 'urgent' })).toBeUndefined();
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail']);
  });
});

describe("uniqueUntil: 'expiry' with static queues and connections", () => {
  const expiry = { unique: 'window', uniqueUntil: 'expiry', uniqueFor: 60 } as const;

  it('holds the key across the queues of a class, and stores no unique field in the record on the static queue', async () => {
    await using ctx = await boot();
    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, expiry)).toBeTypeOf('string');
    expect(await ctx.queue.dispatch(MailJob, { n: 2 }, { ...expiry, queue: 'urgent' })).toBeUndefined();
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail']);
    expect(JSON.parse(ctx.home.entries()[0]!.payload)).not.toHaveProperty('unique');
  });

  it('refuses a delay of at least uniqueFor on the static connection before any lock, and queues there below it', async () => {
    await using ctx = await boot();
    await expect(ctx.queue.dispatch(RemoteMailJob, { n: 1 }, { ...expiry, delay: 60 })).rejects.toThrow(
      "uniqueUntil: 'expiry' needs a delay shorter than uniqueFor",
    );
    expect(ctx.remote.entries()).toEqual([]);
    expect(await ctx.queue.dispatch(RemoteMailJob, { n: 1 }, { ...expiry, delay: 59 })).toBeTypeOf('string');
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-mail']);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('refuses a static connection no configuration has before any lock', async () => {
    await using ctx = await boot();
    await expect(ctx.queue.dispatch(LostJob, { n: 1 }, expiry)).rejects.toThrow(
      /The queue connection "nowhere-x" is not configured/,
    );
    // The refused dispatch took no key: the same key on a configured connection queues.
    expect(await ctx.queue.dispatch(LostJob, { n: 1 }, { ...expiry, connection: 'home-x' })).toBeTypeOf('string');
  });

  it('keeps the key of a job whose class names the sync connection once it ran', async () => {
    ran.length = 0;
    await using ctx = await boot();
    expect(await ctx.queue.dispatch(SyncJob, { n: 1 }, expiry)).toBeTypeOf('string');
    expect(await ctx.queue.dispatch(SyncJob, { n: 2 }, expiry)).toBeUndefined();
    expect(ran).toEqual([{ job: 'test.sync', queue: 'inline', connection: 'sync' }]);
    // The sync connection the class names ignores a delay, so it is not refused (the default connection is not sync).
    expect(await ctx.queue.dispatch(SyncJob, { n: 3 }, { ...expiry, unique: 'delayed', delay: 600 })).toBeTypeOf('string');
    expect(ran).toHaveLength(2);
  });

  it('records until: expiry next to the resolved queue and connection in the fake, and checks the delay against the static connection', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    expect(await fake.dispatch(MailJob, { n: 1 }, expiry)).toBeTypeOf('string');
    expect(await fake.dispatch(MailJob, { n: 2 }, { ...expiry, queue: 'urgent' })).toBeUndefined();
    await expect(fake.dispatch(RemoteMailJob, { n: 3 }, { ...expiry, delay: 60 })).rejects.toThrow(
      "uniqueUntil: 'expiry' needs a delay shorter than uniqueFor",
    );
    expect(await fake.dispatch(RemoteMailJob, { n: 3 }, { ...expiry, delay: 59 })).toBeTypeOf('string');
    // The sync connection ignores a delay, so a class that names it is not refused.
    expect(await fake.dispatch(SyncJob, { n: 4 }, { ...expiry, delay: 600 })).toBeTypeOf('string');
    const unique = { key: 'window', forSeconds: 60, until: 'expiry' };

    expect(fake.dispatched(MailJob).map(({ queue, connection, unique }) => ({ queue, connection, unique }))).toEqual([
      { queue: 'mail', connection: undefined, unique },
    ]);
    expect(fake.dispatched(RemoteMailJob).map(({ queue, connection, unique }) => ({ queue, connection, unique }))).toEqual([
      { queue: 'remote-mail', connection: 'remote-x', unique },
    ]);
    expect(fake.dispatched(SyncJob).map(({ queue, connection, unique }) => ({ queue, connection, unique }))).toEqual([
      { queue: 'inline', connection: 'sync', unique },
    ]);
    fake.assertDispatched(MailJob, undefined, { queue: 'mail', unique: 'window' });
    // An invalid delay is refused like on the real queue, also while the key is taken and on a static sync connection.
    for (const [job, until] of [
      [SyncJob, 'expiry'],
      [MailJob, 'expiry'],
      [MailJob, 'done'],
    ] as const) {
      const options = { unique: 'held', uniqueUntil: until, uniqueFor: 60 } as const;

      expect(await fake.dispatch(job, { n: 6 }, { ...options, unique: `held-${until}` })).toBeTypeOf('string');
      await expect(fake.dispatch(job, { n: 6 }, { ...options, unique: `held-${until}`, delay: -1 })).rejects.toThrow(
        'A delay must be seconds from 0 to',
      );
      await expect(ctx.queue.dispatch(job, { n: 6 }, { ...options, unique: `real-${until}`, delay: -1 })).rejects.toThrow(
        'A delay must be seconds from 0 to',
      );
    }

    // work() runs the job on its static queue and frees no key.
    await fake.work({ queues: ['mail'] });
    expect(await fake.dispatch(MailJob, { n: 5 }, expiry)).toBeUndefined();
  });
});

describe('options that are not plain objects', () => {
  const delayed = (ctx: Awaited<ReturnType<typeof boot>>) => {
    const [entry] = ctx.home.entries();

    return entry!.availableAt - (JSON.parse(entry!.payload) as { dispatchedAt: number }).dispatchedAt;
  };

  it('keeps unique and delay of options built from getters, next to the static queue', async () => {
    await using ctx = await boot();
    // The getters sit on the prototype, where a spread does not reach them.
    class Options {
      get unique() {
        return 'getter-key';
      }

      get delay() {
        return 30;
      }
    }
    const options = () => new Options();

    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, options())).toBeTypeOf('string');
    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, options())).toBeUndefined();
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail']);
    expect(delayed(ctx)).toBeGreaterThanOrEqual(30_000);
  });

  it('keeps unique and delay of options that inherit them, next to the static queue', async () => {
    await using ctx = await boot();
    const options = () => Object.create({ unique: 'inherited-key', delay: 30 }) as { unique: string };

    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, options())).toBeTypeOf('string');
    expect(await ctx.queue.dispatch(MailJob, { n: 1 }, options())).toBeUndefined();
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail']);
    expect(delayed(ctx)).toBeGreaterThanOrEqual(30_000);
  });

  it('keeps a connection and a priority given by getters when the class names a queue', async () => {
    await using ctx = await boot();
    class Options {
      get connection() {
        return 'remote-x';
      }

      get priority() {
        return 2;
      }
    }
    await ctx.queue.dispatch(MailJob, { n: 1 }, new Options());
    expect(ctx.home.entries()).toEqual([]);
    expect(ctx.remote.entries().map((entry) => [entry.queue, entry.priority])).toEqual([['mail', 2]]);
  });
});

describe('bulk() and chain() with static queues and connections', () => {
  it('queues each bulk() entry on the queue of its class', async () => {
    await using ctx = await boot();
    await ctx.queue.bulk([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
      [PlainJob, { n: 3 }],
    ]);
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail', 'reports', 'default']);
  });

  it('tells JobQueued the queue of each bulk() entry', async () => {
    queued.length = 0;
    await using ctx = await boot();
    await ctx.queue.bulk([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
    ]);
    expect(queued.map((entry) => entry.queue)).toEqual(['mail', 'reports']);
  });

  it('runs each entry of a bulk() on the sync connection with the queue of its class', async () => {
    ran.length = 0;
    await using ctx = await boot();
    await ctx.queue.bulk([
      [SyncJob, { n: 1 }],
      [SyncOtherJob, { n: 2 }],
    ]);
    expect(ran).toEqual([
      { job: 'test.sync', queue: 'inline', connection: 'sync' },
      { job: 'test.sync-other', queue: 'inline-other', connection: 'sync' },
    ]);
  });

  it("reports a bulk() and a chain on the queue.dispatch channel: no queue for mixed ones, the first link's for a chain, the option over all", async () => {
    await using ctx = await boot();
    const seen: QueueDispatchMessage[] = [];
    const off = channels.subscribe(ctx.application, 'queue.dispatch', { end: (message) => void seen.push(message) });

    try {
      await ctx.queue.bulk([
        [MailJob, { n: 1 }],
        [ReportJob, { n: 2 }],
      ]);
      await ctx.queue.bulk([
        [MailJob, { n: 1 }],
        [MailJob, { n: 2 }],
      ]);
      await ctx.queue.bulk(
        [
          [MailJob, { n: 1 }],
          [ReportJob, { n: 2 }],
        ],
        { queue: 'all' },
      );
      await ctx.queue.bulk([
        [RemoteJob, { n: 1 }],
        [RemoteMailJob, { n: 2 }],
      ]);
      await ctx.queue.chain([
        [MailJob, { n: 1 }],
        [ReportJob, { n: 2 }],
      ]);
      await ctx.queue.chain(
        [
          [MailJob, { n: 1 }],
          [ReportJob, { n: 2 }],
        ],
        { queue: 'chosen' },
      );
    } finally {
      off();
    }

    expect(seen.map(({ kind, connection, queue }) => `${kind} ${connection} ${queue}`)).toEqual([
      'bulk home-x ',
      'bulk home-x mail',
      'bulk home-x all',
      'bulk remote-x ',
      'chain home-x mail',
      'chain home-x chosen',
    ]);
  });

  it('puts every bulk() entry on the queue option, over the static queues', async () => {
    queued.length = 0;
    await using ctx = await boot();
    await ctx.queue.bulk(
      [
        [MailJob, { n: 1 }],
        [ReportJob, { n: 2 }],
      ],
      { queue: 'all' },
    );
    expect(ctx.queuesOf(ctx.home)).toEqual(['all', 'all']);
    expect(queued.map((entry) => entry.queue)).toEqual(['all', 'all']);
  });

  it('refuses a bulk() of jobs on different connections, naming the classes, and queues none', async () => {
    await using ctx = await boot();
    const refused = ctx.queue.bulk([
      [PlainJob, { n: 1 }],
      [RemoteJob, { n: 2 }],
      [RemoteMailJob, { n: 3 }],
    ]);

    await expect(refused).rejects.toThrow(
      'bulk() queues its jobs on one connection, but they name different ones: PlainJob on "home-x"; RemoteJob, RemoteMailJob on "remote-x". Name one with the connection option, or queue them in separate calls.',
    );
    expect(ctx.home.entries()).toEqual([]);
    expect(ctx.remote.entries()).toEqual([]);
  });

  it('names each class once per connection when a bulk() of repeated jobs is refused, in the real queue and the fake', async () => {
    await using ctx = await boot();
    const jobs = [
      [PlainJob, { n: 1 }],
      [RemoteJob, { n: 2 }],
      [PlainJob, { n: 3 }],
      [RemoteMailJob, { n: 4 }],
      [RemoteJob, { n: 5 }],
      [PlainJob, { n: 6 }],
    ] as const;
    const message =
      'bulk() queues its jobs on one connection, but they name different ones: PlainJob on "home-x"; RemoteJob, RemoteMailJob on "remote-x". Name one with the connection option, or queue them in separate calls.';
    const fake = new QueueFake(ctx.application.container);

    await expect(ctx.queue.bulk(jobs)).rejects.toMatchObject({ name: 'QueueError', message });
    await expect(fake.bulk(jobs)).rejects.toMatchObject({ name: 'QueueError', message });
    expect(ctx.home.entries()).toEqual([]);
    expect(fake.pending()).toEqual([]);
    fake.assertNothingDispatched();
  });

  it('queues a bulk() of jobs on different connections when the options name one', async () => {
    await using ctx = await boot();
    await ctx.queue.bulk(
      [
        [PlainJob, { n: 1 }],
        [RemoteJob, { n: 2 }],
      ],
      { connection: 'remote-x' },
    );
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-default', 'remote-default']);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('sends a bulk() of jobs that all name one connection there', async () => {
    await using ctx = await boot();
    await ctx.queue.bulk([
      [RemoteJob, { n: 1 }],
      [RemoteMailJob, { n: 2 }],
    ]);
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-default', 'remote-mail']);
    expect(ctx.home.entries()).toEqual([]);
  });

  it('runs every link of a chain on the queue option, else on the queue of the first link', async () => {
    await using ctx = await boot();
    await ctx.queue.chain([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
    ]);
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail']);
    expect(JSON.parse(ctx.home.entries()[0]!.payload).chain).toHaveLength(1);
    await ctx.queue.chain([
      [PlainJob, { n: 1 }],
      [MailJob, { n: 2 }],
    ]);
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail', 'default']);
    await ctx.queue.chain(
      [
        [MailJob, { n: 1 }],
        [ReportJob, { n: 2 }],
      ],
      { queue: 'chosen' },
    );
    expect(ctx.queuesOf(ctx.home)).toEqual(['mail', 'default', 'chosen']);
  });

  it('refuses a chain whose links name different connections', async () => {
    await using ctx = await boot();
    await expect(
      ctx.queue.chain([
        [RemoteJob, { n: 1 }],
        [PlainJob, { n: 2 }],
      ]),
    ).rejects.toThrow(
      /chain\(\) queues its jobs on one connection, but they name different ones: RemoteJob on "remote-x"; PlainJob on "home-x"/,
    );
    expect(ctx.remote.entries()).toEqual([]);
    await ctx.queue.chain(
      [
        [RemoteJob, { n: 1 }],
        [PlainJob, { n: 2 }],
      ],
      { connection: 'remote-x' },
    );
    expect(ctx.queuesOf(ctx.remote)).toEqual(['remote-default']);
  });
});

describe('the QueueFake with static queues and connections', () => {
  it('records the effective queue and connection of a dispatch, and stores the job on that queue', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(MailJob, { n: 1 });
    await fake.dispatch(MailJob, { n: 2 }, { queue: 'urgent' });
    await fake.dispatch(RemoteMailJob, { n: 3 });
    await fake.dispatch(PlainJob, { n: 4 });
    expect(fake.dispatched(MailJob).map((entry) => entry.queue)).toEqual(['mail', 'urgent']);
    expect(fake.dispatched(RemoteMailJob).map(({ queue, connection }) => ({ queue, connection }))).toEqual([
      { queue: 'remote-mail', connection: 'remote-x' },
    ]);
    expect(fake.dispatched(PlainJob).map(({ queue, connection }) => ({ queue, connection }))).toEqual([
      { queue: undefined, connection: undefined },
    ]);
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['mail', 'urgent', 'remote-mail', 'default']);
    fake.assertDispatched(MailJob, (_payload, job) => job.queue === 'mail');
  });

  it('stores a dispatch that names no queue under the queue its connection is configured with', async () => {
    await using ctx = await boot({ extraEnv: { QUEUE_DATABASE_QUEUE: 'db-queue' } });
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(PlainJob, { n: 1 }, { connection: 'database' });
    await fake.dispatch(DatabaseJob, { n: 2 });
    await fake.dispatch(PlainJob, { n: 3 });
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['db-queue', 'db-queue', 'default']);
    expect(await fake.size('db-queue', { connection: 'database' })).toBe(2);
    expect(await fake.size(undefined, { connection: 'database' })).toBe(2);
    expect(await fake.size()).toBe(1);
    expect(fake.dispatched(PlainJob).map((entry) => entry.queue)).toEqual([undefined, undefined]);
  });

  it("reports the configured queue of the connection on the channel, for the default connection and for a class's", async () => {
    await using ctx = await boot({ extraEnv: { QUEUE_DRIVER: 'database', QUEUE_DATABASE_QUEUE: 'db-queue' } });
    const fake = new QueueFake(ctx.application.container);
    const seen: QueueDispatchMessage[] = [];
    const off = channels.subscribe(ctx.application, 'queue.dispatch', { end: (message) => void seen.push(message) });

    try {
      await fake.dispatch(PlainJob, { n: 1 });
      await fake.dispatch(DatabaseJob, { n: 2 });
      await fake.dispatch(RemoteJob, { n: 3 });
    } finally {
      off();
    }

    expect(seen.map(({ connection, queue }) => ({ connection, queue }))).toEqual([
      { connection: 'fake', queue: 'db-queue' },
      { connection: 'database', queue: 'db-queue' },
      { connection: 'remote-x', queue: 'default' },
    ]);
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['db-queue', 'db-queue', 'default']);
  });

  it('never builds the driver of a provider connection: its factory runs no time, and the dispatch is recorded', async () => {
    factoryRuns.boom = 0;
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(PlainJob, { n: 1 }, { connection: 'boom-x' });
    await fake.bulk([[PlainJob, { n: 2 }]], { connection: 'boom-x' });
    await fake.chain([[PlainJob, { n: 3 }]], { connection: 'boom-x' });
    expect(fake.dispatched(PlainJob).map((entry) => entry.connection)).toEqual(['boom-x', 'boom-x', 'boom-x']);
    expect(factoryRuns.boom).toBe(0);
  });

  it('refuses a config entry that names a custom driver nobody brought, like the real queue', async () => {
    await using ctx = await boot();
    const config = ctx.application.container.make(QueueConfig);
    const connections = new QueueConnections(ctx.application.container, {
      ...config,
      connections: { ...config.connections, ghost: { driver: 'custom', queue: 'default', retryAfterSeconds: 90 } },
    });

    ctx.application.container.instance(QueueConnections, connections);
    const fake = new QueueFake(ctx.application.container);

    await expect(fake.dispatch(PlainJob, { n: 1 }, { connection: 'ghost' })).rejects.toThrow(
      /The queue connection "ghost" is not configured\. Known: /,
    );
    expect(fake.pending()).toEqual([]);
  });

  it('builds the provider driver of a connection when a dispatch goes through using(trx), and the dispatch records nothing', async () => {
    factoryRuns.boom = 0;
    await using ctx = await boot();
    const trx = await ctx.application.container.make(Connections).get<any>().startTransaction().execute();

    try {
      const fake = new QueueFake(ctx.application.container).using(trx) as QueueFake;

      await expect(fake.dispatch(PlainJob, { n: 1 }, { connection: 'boom-x' })).rejects.toThrow(
        'the factory of boom-x must not run',
      );
      await expect(fake.bulk([[PlainJob, { n: 2 }]], { connection: 'boom-x' })).rejects.toThrow(
        'the factory of boom-x must not run',
      );
      await expect(fake.chain([[PlainJob, { n: 3 }]], { connection: 'boom-x' })).rejects.toThrow(
        'the factory of boom-x must not run',
      );
      // The connection keeps the failure of its factory, so the later calls do not run it again.
      expect(factoryRuns.boom).toBe(1);
      expect(fake.dispatched(PlainJob)).toEqual([]);
      expect(fake.pending()).toEqual([]);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('records the default connection a class names, in dispatch, bulk and chain alike', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(HomeJob, { n: 1 });
    await fake.bulk([[HomeJob, { n: 2 }]]);
    await fake.chain([[HomeJob, { n: 3 }]]);
    expect(fake.dispatched(HomeJob).map((entry) => entry.connection)).toEqual(['home-x', 'home-x', 'home-x']);
  });

  it('records each bulk() entry on its own queue, and refuses mixed connections like the real queue', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.bulk([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
    ]);
    expect(fake.dispatched(MailJob)[0]!.queue).toBe('mail');
    expect(fake.dispatched(ReportJob)[0]!.queue).toBe('reports');
    await expect(
      fake.bulk([
        [PlainJob, { n: 1 }],
        [RemoteJob, { n: 2 }],
      ]),
    ).rejects.toThrow(QueueError);
    expect(fake.dispatched(PlainJob)).toEqual([]);
  });

  it('records a chain on the queue of its first link', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.chain([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
    ]);
    expect(fake.dispatched(MailJob)[0]!.queue).toBe('mail');
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['mail']);
  });

  it('refuses a priority on a static connection that does not order by it, for a dispatch and a chain', async () => {
    await using ctx = await boot({ plainRemote: true });
    const fake = new QueueFake(ctx.application.container);

    await expect(fake.dispatch(RemoteJob, { n: 1 }, { priority: 1 })).rejects.toThrow(/does not order jobs by priority/);
    await expect(
      fake.chain(
        [
          [RemoteJob, { n: 1 }],
          [RemoteMailJob, { n: 2 }],
        ],
        { priority: 1 },
      ),
    ).rejects.toThrow(/does not order jobs by priority/);
    expect(fake.dispatched(RemoteJob)).toEqual([]);
  });

  it('refuses a chain whose links name different connections, like the real queue', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await expect(
      fake.chain([
        [RemoteJob, { n: 1 }],
        [PlainJob, { n: 2 }],
      ]),
    ).rejects.toThrow(
      /chain\(\) queues its jobs on one connection, but they name different ones: RemoteJob on "remote-x"; PlainJob on "home-x"/,
    );
    expect(fake.dispatched(RemoteJob)).toEqual([]);
  });

  it('refuses a connection no configuration has, from a class or an option, in dispatch, bulk and chain', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);
    const lost = /The queue connection "nowhere-x" is not configured\. Known: /;

    await expect(fake.dispatch(LostJob, { n: 1 })).rejects.toThrow(lost);
    await expect(fake.dispatch(PlainJob, { n: 1 }, { connection: 'nowhere-x' })).rejects.toThrow(lost);
    await expect(fake.bulk([[LostJob, { n: 1 }]])).rejects.toThrow(lost);
    await expect(
      fake.chain([
        [LostJob, { n: 1 }],
        [LostJob, { n: 2 }],
      ]),
    ).rejects.toThrow(lost);
    await expect(fake.chain([[PlainJob, { n: 1 }]], { connection: 'nowhere-x' })).rejects.toThrow(QueueError);
    expect(fake.pending()).toEqual([]);
  });

  it('refuses a chain of a sync job through a transaction the app began itself, like the real queue', async () => {
    await using ctx = await boot();
    const trx = await ctx.application.container.make(Connections).get<any>().startTransaction().execute();

    try {
      const fake = new QueueFake(ctx.application.container).using(trx);

      await expect(fake.chain([[SyncJob, { n: 1 }]])).rejects.toThrow(
        /The sync queue cannot run a job for a transaction you began yourself/,
      );
      await expect(ctx.queue.using(trx).chain([[SyncJob, { n: 1 }]])).rejects.toThrow(
        /The sync queue cannot run a job for a transaction you began yourself/,
      );
    } finally {
      await trx.rollback().execute();
    }
  });

  it('reports the shared queue on the channel and records the shared connection for bulk and chain', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);
    const seen: QueueDispatchMessage[] = [];
    const off = channels.subscribe(ctx.application, 'queue.dispatch', { end: (message) => void seen.push(message) });

    try {
      await fake.bulk([
        [MailJob, { n: 1 }],
        [ReportJob, { n: 2 }],
      ]);
      await fake.bulk(
        [
          [MailJob, { n: 1 }],
          [MailJob, { n: 2 }],
        ],
        { queue: 'all' },
      );
      await fake.chain([
        [RemoteMailJob, { n: 1 }],
        [RemoteJob, { n: 2 }],
      ]);
      // HomeJob names the default connection, PlainJob none: one connection, reported as the real queue reports it.
      await fake.bulk([
        [HomeJob, { n: 1 }],
        [PlainJob, { n: 2 }],
      ]);
    } finally {
      off();
    }

    expect(seen.map(({ kind, queue }) => `${kind} ${queue}`)).toEqual(['bulk ', 'bulk all', 'chain remote-mail', 'bulk default']);
    expect(seen[2]!.connection).toBe('remote-x');
    expect(seen[3]!.connection).toBe('home-x');
    expect(fake.dispatched(RemoteMailJob)[0]!.connection).toBe('remote-x');
    await fake.bulk([
      [RemoteJob, { n: 1 }],
      [RemoteMailJob, { n: 2 }],
    ]);
    expect(fake.dispatched(RemoteJob).map((entry) => entry.connection)).toEqual(['remote-x']);
  });
});

describe('the assertions of the QueueFake with static queues and connections', () => {
  it('matches a dispatch without options on the static queue of its class, where size(), pending() and work() find it', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(MailJob, { n: 1 });
    fake
      .assertDispatched(MailJob, undefined, { queue: 'mail' })
      .assertDispatched(MailJob, undefined, { queue: 'mail', connection: 'home-x' });
    fake
      .assertDispatchedTimes(MailJob, 1, undefined, { queue: 'mail' })
      .assertNotDispatched(MailJob, undefined, { queue: 'default' });
    expect(() => fake.assertDispatched(MailJob, undefined, { queue: 'default' })).toThrow(
      /on the queue "default"\. Found: queue "mail"\./,
    );
    expect(() => fake.assertDispatchedTimes(MailJob, 1, undefined, { queue: 'default' })).toThrow(
      /dispatched 0\. Found: queue "mail"\./,
    );
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['mail']);
    expect(await fake.size('mail')).toBe(1);
    expect(await fake.size()).toBe(0);
    expect(await fake.work({ queues: ['default'] })).toMatchObject({ processed: 0 });
    expect(await fake.work({ queues: ['mail'] })).toMatchObject({ processed: 1 });
  });

  it('matches a dispatch on the static connection of its class, and on the queue that connection is configured with', async () => {
    await using ctx = await boot({ extraEnv: { QUEUE_DATABASE_QUEUE: 'db-queue' } });
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(DatabaseJob, { n: 1 });
    fake
      .assertDispatched(DatabaseJob, undefined, { connection: 'database' })
      .assertDispatched(DatabaseJob, undefined, { connection: 'database', queue: 'db-queue' });
    fake
      .assertNotDispatched(DatabaseJob, undefined, { connection: 'home-x' })
      .assertNotDispatched(DatabaseJob, undefined, { queue: 'default' });
    expect(() => fake.assertDispatched(DatabaseJob, undefined, { connection: 'home-x' })).toThrow(
      /on the connection "home-x"\. Found: connection "database"\./,
    );
    expect(() => fake.assertDispatched(DatabaseJob, undefined, { queue: 'default' })).toThrow(/Found: queue "db-queue"\./);
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['db-queue']);
    expect(await fake.size(undefined, { connection: 'database' })).toBe(1);
    expect(await fake.size('db-queue')).toBe(1);
    expect(await fake.work({ queues: ['db-queue'] })).toMatchObject({ processed: 1 });
  });

  it('matches a dispatch on the static connection of a provider on the queue the fake stored it under, and never builds that driver', async () => {
    factoryRuns.boom = 0;
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(RemoteJob, { n: 1 });
    await fake.dispatch(RemoteMailJob, { n: 2 });
    await fake.dispatch(PlainJob, { n: 3 }, { connection: 'boom-x' });
    // Without a priority the fake runs no provider factory, so it cannot know `remote-default`: it stores under `default` and asserts the same.
    fake
      .assertDispatched(RemoteJob, undefined, { connection: 'remote-x', queue: 'default' })
      .assertNotDispatched(RemoteJob, undefined, { queue: 'remote-default' });
    fake
      .assertDispatched(RemoteMailJob, undefined, { connection: 'remote-x', queue: 'remote-mail' })
      .assertNotDispatched(RemoteMailJob, undefined, { connection: 'home-x' });
    fake
      .assertDispatched(PlainJob, undefined, { connection: 'boom-x', queue: 'default' })
      .assertNotDispatched(PlainJob, undefined, { connection: 'home-x' });
    expect(() => fake.assertDispatched(RemoteMailJob, undefined, { connection: 'home-x' })).toThrow(
      /Found: connection "remote-x"\./,
    );
    expect(factoryRuns.boom).toBe(0);
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['default', 'remote-mail', 'default']);
    expect(await fake.size()).toBe(2);
    expect(await fake.size('remote-mail')).toBe(1);
  });

  it('takes no queue from a custom config entry that shares its name with a provider connection: only the factory knows it', async () => {
    await using ctx = await boot();
    const config = ctx.application.container.make(QueueConfig);
    const shadowed = {
      ...config,
      connections: { ...config.connections, 'remote-x': { driver: 'custom' as const, queue: 'cfg', retryAfterSeconds: 90 } },
    };

    ctx.application.container.instance(QueueConfig, shadowed);
    ctx.application.container.instance(QueueConnections, new QueueConnections(ctx.application.container, shadowed));
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(RemoteJob, { n: 1 });
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['default']);
    fake
      .assertDispatched(RemoteJob, undefined, { queue: 'default', connection: 'remote-x' })
      .assertNotDispatched(RemoteJob, undefined, { queue: 'cfg' });
    expect(() => fake.assertDispatched(RemoteJob, undefined, { queue: 'cfg' })).toThrow(/Found: queue "default"\./);
  });

  it('matches a dispatch that names nothing on the default connection and its configured queue', async () => {
    await using ctx = await boot({ extraEnv: { QUEUE_DRIVER: 'database', QUEUE_DATABASE_QUEUE: 'db-queue' } });
    const fake = new QueueFake(ctx.application.container);

    await fake.dispatch(PlainJob, { n: 1 });
    await fake.dispatch(HomeJob, { n: 2 });
    fake
      .assertDispatched(PlainJob, undefined, { connection: 'database', queue: 'db-queue' })
      .assertNotDispatched(PlainJob, undefined, { queue: 'default' });
    fake
      .assertDispatched(HomeJob, undefined, { connection: 'home-x', queue: 'default' })
      .assertNotDispatched(HomeJob, undefined, { connection: 'database' });
    expect(() => fake.assertDispatched(PlainJob, undefined, { queue: 'default', connection: 'home-x' })).toThrow(
      /Found: queue "db-queue", connection "database"\./,
    );
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['db-queue', 'default']);
    expect(await fake.size()).toBe(1);
    expect(await fake.size('db-queue')).toBe(1);
    expect(await fake.work({ queues: ['db-queue'] })).toMatchObject({ processed: 1 });
    expect(await fake.size('default')).toBe(1);
  });

  it('matches the entries of bulk() and a chain on the queues and the connection they were stored with', async () => {
    await using ctx = await boot();
    const fake = new QueueFake(ctx.application.container);

    await fake.bulk([
      [MailJob, { n: 1 }],
      [ReportJob, { n: 2 }],
      [PlainJob, { n: 3 }],
    ]);
    await fake.chain([
      [RemoteMailJob, { n: 4 }],
      [RemoteJob, { n: 5 }],
    ]);
    fake
      .assertDispatched(MailJob, undefined, { queue: 'mail', connection: 'home-x' })
      .assertDispatched(ReportJob, undefined, { queue: 'reports' })
      .assertDispatched(PlainJob, undefined, { queue: 'default' });
    fake.assertDispatched(RemoteMailJob, undefined, { queue: 'remote-mail', connection: 'remote-x' });
    expect(fake.pending().map((entry) => entry.queue)).toEqual(['mail', 'reports', 'default', 'remote-mail']);
  });
});

describe('checkJobClass with static queue and static connection', () => {
  const withStatics = (statics: Record<string, unknown>) => {
    class Checked {
      static readonly job = 'test.checked';
      static readonly schema = v.object({});
      handle(): void {}
    }

    return Object.assign(Checked, statics) as unknown as JobClass;
  };

  it('accepts a queue name and a connection name', () => {
    expect(() => checkJobClass(withStatics({ queue: 'mail', connection: 'redis' }), 'test')).not.toThrow();
  });

  it("stops the start for a static queue that is no name, and says what a listener's differs in", () => {
    for (const queue of [{ queue: 'mail' }, 7, '', null, ['mail'], () => 'mail']) {
      const refused = () => checkJobClass(withStatics({ queue }), 'test');

      expect(refused, String(JSON.stringify(queue))).toThrow(QueueSetupError);
      expect(refused).toThrow(/static queue of a job is the name of a queue, like 'mail'/);
      expect(refused).toThrow(
        /A queued listener's static queue is an object; a job class sets its retries in static tries and backoff\./,
      );
      expect(refused).toThrow(/Q4/);
    }
  });

  it('stops the start for a static connection that is no name', () => {
    for (const connection of [{ name: 'redis' }, 7, '', null, ['redis']]) {
      const refused = () => checkJobClass(withStatics({ connection }), 'test');

      expect(refused, String(JSON.stringify(connection))).toThrow(QueueSetupError);
      expect(refused).toThrow(/static connection of a job is the name of a queue connection, like 'redis'/);
    }
  });

  it("names the job and its source for a provider's job", () => {
    const bad = Object.assign(withStatics({}), { queue: 7, job: 'pkg.bad' }) as unknown as JobClass;

    expect(() => checkJobClass(bad, 'package BadPackage', true)).toThrow(
      /pkg\.bad, package BadPackage\): static queue of a job is the name of a queue, like 'mail', not a value of type number/,
    );
    const worse = Object.assign(withStatics({}), { connection: '', job: 'pkg.worse' }) as unknown as JobClass;

    expect(() => checkJobClass(worse, 'package BadPackage', true)).toThrow(
      /pkg\.worse, package BadPackage\): static connection of a job is the name of a queue connection, like 'redis', not an empty string/,
    );
  });

  it('stops the boot of an app that registers such a job', async () => {
    class BadQueueJob {
      static readonly job = 'test.bad-queue';
      static readonly schema = v.object({});
      static readonly queue = { queue: 'mail' } as never;
      handle(): void {}
    }
    await expect(
      createApplication(
        {
          root: tempDir('marmeon-queue-job-statics-'),
          discover: false,
          providers: [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider],
          modules: [{ name: 'test', jobs: [BadQueueJob] }],
        },
        {
          env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test', CACHE_DRIVER: 'memory' },
          override: (container) => container.instance(Logger, silent),
        },
      ),
    ).rejects.toThrow(/static queue of a job is the name of a queue/);
  });
});
