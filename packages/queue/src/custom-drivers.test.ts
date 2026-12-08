import { createApplication, Logger, type Application, type ModuleDefinition, type ServiceProviderClass } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import type {
  FailedJob,
  FailedJobStore,
  FailedJobStoreFactory,
  QueueDriver,
  QueueDriverFactory,
  QueuedPush,
  ReservedJob,
} from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { QueueRetryCommand } from './commands/failed.ts';
import { Queue, QueueConfig, QueueServiceProvider, QueueSetupError, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Drivers and failed-job stores that providers bring (`static queueDrivers`, `static failedJobDrivers`): they run jobs, see only
// what the queue stores, and every wrong name — built-in, twice, unknown — stops the start.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

const handled: string[] = [];

class NoteJob {
  static readonly job = 'test.note';
  static readonly schema = v.object({ text: v.string(), fail: v.optional(v.boolean()) });
  handle(payload: JobPayload<typeof NoteJob>): void {
    if (payload.fail) throw new Error('refused');
    handled.push(payload.text);
  }
}

class SecretJob {
  static readonly job = 'test.secret';
  static readonly encrypted = true;
  static readonly schema = v.object({ secret: v.string() });
  handle(payload: JobPayload<typeof SecretJob>): void {
    handled.push(payload.secret);
  }
}

class SlowJob {
  static readonly job = 'test.slow';
  static readonly timeout = 120;
  static readonly schema = v.object({});
  handle(): void {}
}

/** A driver that remembers what it was pushed, over a memory queue. */
class SpyDriver extends MemoryQueueDriver {
  readonly pushed: string[] = [];
  override async push(queue: string, payload: string, delaySeconds: number): Promise<string> {
    this.pushed.push(payload);

    return super.push(queue, payload, delaySeconds);
  }
}

function pluginProvider(
  name: string,
  statics: { queueDrivers?: Record<string, QueueDriverFactory>; failedJobDrivers?: Record<string, FailedJobStoreFactory> },
): ServiceProviderClass {
  const Provider = class {
    static queueDrivers = statics.queueDrivers;
    static failedJobDrivers = statics.failedJobDrivers;
  };

  Object.defineProperty(Provider, 'name', { value: name });

  return Provider as unknown as ServiceProviderClass;
}

const spy = new SpyDriver();
const failedStore = new MemoryFailedJobStore();
const memoryX: QueueDriverFactory = ({ clock }) => ({
  driver: new MemoryQueueDriver({ clock }),
  queue: 'default',
  retryAfterSeconds: 90,
});
const spyX: QueueDriverFactory = () => ({ driver: spy, queue: 'default', retryAfterSeconds: 90 });
const failedX: FailedJobStoreFactory = () => failedStore;

function boot(
  providers: ServiceProviderClass[],
  env: Record<string, string> = {},
  modules: ModuleDefinition[] = [{ name: 'test', jobs: [NoteJob, SecretJob] }],
): Promise<Application> {
  return createApplication(
    {
      root: tempDir('marmeon-queue-custom-drivers-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider, ...providers],
      modules,
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test', ...env },
      override: (container) => container.instance(Logger, silent),
    },
  );
}

describe('a queue driver of a provider', () => {
  it('runs the jobs of QUEUE_DRIVER=<its name>, and keeps their failures in the store of QUEUE_FAILED_DRIVER', async () => {
    handled.length = 0;
    await using app = await boot(
      [pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX }, failedJobDrivers: { 'failed-x': failedX } })],
      {
        QUEUE_DRIVER: 'memory-x',
        QUEUE_FAILED_DRIVER: 'failed-x',
      },
    );
    const queue = app.container.make(Queue);

    await queue.dispatch(NoteJob, { text: 'hello' });
    await queue.dispatch(NoteJob, { text: 'broken', fail: true });
    expect(await queue.size()).toBe(2);
    const result = await app.container
      .make(QueueConnections)
      .worker('memory-x', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });

    expect(handled).toEqual(['hello']);
    expect(result.failed).toBe(1);
    expect((await failedStore.all()).map((job) => job.job)).toEqual(['test.note']);
    expect(await queue.size()).toBe(0);
  });

  it('is offered by name next to the built-in connections, and its connection options come from its factory', async () => {
    await using app = await boot([pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX } })]);
    const connections = app.container.make(QueueConnections);

    expect(connections.names()).toEqual(['sync', 'database', 'redis', 'memory-x']);
    expect(connections.options('memory-x')).toEqual({ driver: 'custom', queue: 'default', retryAfterSeconds: 90 });
  });

  it('gets the payload of an encrypted job as ciphertext — never the plaintext', async () => {
    handled.length = 0;
    spy.pushed.length = 0;
    await using app = await boot([pluginProvider('SpyPackage', { queueDrivers: { 'spy-x': spyX } })], { QUEUE_DRIVER: 'spy-x' });
    await app.container.make(Queue).dispatch(SecretJob, { secret: 'plaintext-marker-1234' });
    expect(spy.pushed).toHaveLength(1);
    expect(spy.pushed[0]).not.toContain('plaintext-marker-1234');
    expect(JSON.parse(spy.pushed[0]!).encrypted).toBe(true);
    await app.container
      .make(QueueConnections)
      .worker('spy-x', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });
    expect(handled).toEqual(['plaintext-marker-1234']);
  });

  it('bulk() hands a driver with pushMany all jobs at once, and one without it pushes them one by one', async () => {
    class Batching extends SpyDriver {
      readonly batches: number[] = [];
      override async pushMany(entries: readonly QueuedPush[]): Promise<void> {
        this.batches.push(entries.length);
        for (const { queue, payload, delaySeconds } of entries) await super.push(queue, payload, delaySeconds);
      }
    }
    // A driver written before pushMany existed: it has no such member.
    class Plain implements QueueDriver {
      readonly pushed: string[] = [];
      readonly #inner = new MemoryQueueDriver();
      push = async (queue: string, payload: string, delaySeconds: number) => (
        this.pushed.push(payload),
        this.#inner.push(queue, payload, delaySeconds)
      );

      reserve = (queues: readonly string[]) => this.#inner.reserve(queues);
      ack = (job: ReservedJob, next?: readonly QueuedPush[]) => this.#inner.ack(job, next);
      release = (job: ReservedJob, delaySeconds: number) => this.#inner.release(job, delaySeconds);
      fail = (job: ReservedJob) => this.#inner.fail(job);
      size = (queue: string) => this.#inner.size(queue);
      queues = () => this.#inner.queues();
    }
    const batching = new Batching();
    const plain = new Plain();

    expect('pushMany' in plain).toBe(false);
    const connection =
      (driver: QueueDriver): QueueDriverFactory =>
      () => ({ driver, queue: 'default', retryAfterSeconds: 90 });

    await using app = await boot([
      pluginProvider('BatchPackage', { queueDrivers: { 'batch-x': connection(batching), 'plain-x': connection(plain) } }),
    ]);
    const queue = app.container.make(Queue);
    const jobs = [
      [NoteJob, { text: 'a' }],
      [NoteJob, { text: 'b' }],
      [NoteJob, { text: 'c' }],
    ] as const;

    expect(await queue.bulk(jobs, { connection: 'batch-x' })).toHaveLength(3);
    expect(batching.batches).toEqual([3]);
    expect(batching.pushed).toHaveLength(3);
    // One job is a plain push.
    await queue.bulk([jobs[0]], { connection: 'batch-x' });
    expect(batching.batches).toEqual([3]);
    expect(batching.pushed).toHaveLength(4);
    expect(await queue.bulk(jobs, { connection: 'plain-x' })).toHaveLength(3);
    expect(plain.pushed).toHaveLength(3);
    expect(await plain.size('default')).toBe(3);
    // A wrong payload still queues none, before any push.
    await expect(queue.bulk([jobs[0], [NoteJob, { text: 1 } as never]], { connection: 'batch-x' })).rejects.toThrow();
    expect(batching.batches).toEqual([3]);
  });

  it('holds a dispatch inside a transaction until the commit — it cannot join one, and queue.using(trx) refuses', async () => {
    const driver = new SpyDriver();

    await using app = await boot(
      [pluginProvider('SpyPackage', { queueDrivers: { 'spy-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }) } })],
      { QUEUE_DRIVER: 'spy-x' },
    );
    const queue = app.container.make(Queue);
    const connections = app.container.make(Connections);

    class Rollback extends Error {}
    await expect(
      connections.transaction(async () => {
        await queue.dispatch(NoteJob, { text: 'rolled back' });
        expect(driver.pushed).toHaveLength(0);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(driver.pushed).toHaveLength(0);
    await connections.transaction(async () => {
      await queue.dispatch(NoteJob, { text: 'committed' });
      expect(driver.pushed).toHaveLength(0);
    });
    expect(driver.pushed).toHaveLength(1);
    await expect(connections.transaction(async (trx) => queue.using(trx).dispatch(NoteJob, { text: 'direct' }))).rejects.toThrow(
      /cannot write into a database transaction/,
    );
    expect(driver.pushed).toHaveLength(1);
  });

  it('is checked for retryAfterSeconds like a built-in one: a job that may outlast it keeps the worker from starting', async () => {
    await using app = await boot(
      [pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX } })],
      { QUEUE_DRIVER: 'memory-x' },
      [{ name: 'test', jobs: [SlowJob] }],
    );
    expect(() => app.container.make(QueueConnections).worker('memory-x', 10, { heartbeat: false })).toThrow(
      /test\.slow \(timeout 120s\)/,
    );
  });

  it('does not need that check when its driver can extend a claim: the worker renews claims, so a job longer than retryAfterSeconds may start', async () => {
    await using app = await boot(
      [pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX } })],
      { QUEUE_DRIVER: 'memory-x' },
      [{ name: 'test', jobs: [SlowJob] }],
    );
    expect(() => app.container.make(QueueConnections).worker('memory-x', 10)).not.toThrow();
  });

  it.each([
    ['has no extend', undefined],
    ['has an extend that is not a function', true],
  ])(
    'keeps the check when its driver %s: heartbeat is not possible, so the worker refuses a job that may outlast the claim',
    async (_name, extend) => {
      const bare: QueueDriverFactory = ({ clock }) => ({
        driver: Object.defineProperty(new MemoryQueueDriver({ clock }), 'extend', { value: extend }),
        queue: 'default',
        retryAfterSeconds: 90,
      });

      await using app = await boot(
        [pluginProvider('BarePackage', { queueDrivers: { 'bare-x': bare } })],
        { QUEUE_DRIVER: 'bare-x' },
        [{ name: 'test', jobs: [SlowJob] }],
      );
      for (const options of [undefined, { heartbeat: true }]) {
        const start = () => app.container.make(QueueConnections).worker('bare-x', 10, options);

        expect(start).toThrow(QueueSetupError);
        expect(start).toThrow(/\[marmeon:Q4\].*test\.slow \(timeout 120s\)/);
      }
    },
  );
});

describe('fail closed', () => {
  it.each([0, -5, Number.NaN])('stops the start for a driver whose retryAfterSeconds is %s', async (retryAfterSeconds) => {
    const bad: QueueDriverFactory = () => ({ driver: new MemoryQueueDriver(), queue: 'default', retryAfterSeconds });

    await expect(
      boot([pluginProvider('BadPackage', { queueDrivers: { 'bad-x': bad } })], { QUEUE_DRIVER: 'bad-x' }),
    ).rejects.toThrow(/retryAfterSeconds .* positive number of seconds/);
  });

  it.each(['release', 'fail', 'size', 'queues'])('stops the start for a driver without %s()', async (member) => {
    const incomplete: QueueDriverFactory = () => ({
      driver: Object.assign(new MemoryQueueDriver(), { [member]: undefined }),
      queue: 'default',
      retryAfterSeconds: 90,
    });

    await expect(
      boot([pluginProvider('BadPackage', { queueDrivers: { 'bad-x': incomplete } })], { QUEUE_DRIVER: 'bad-x' }),
    ).rejects.toThrow(/must return \{ driver, queue, retryAfterSeconds \}/);
  });

  it('stops the start for a driver that joins a transaction without being able to write through one', async () => {
    const joins: QueueDriverFactory = () => ({
      driver: Object.assign(new MemoryQueueDriver(), { joinsTransaction: async () => true }),
      queue: 'default',
      retryAfterSeconds: 90,
    });

    await expect(
      boot([pluginProvider('BadPackage', { queueDrivers: { 'bad-x': joins } })], { QUEUE_DRIVER: 'bad-x' }),
    ).rejects.toThrow(/joinsTransaction\(\) but no using/);
  });

  it('runs a factory that throws once — later lookups get the same error', async () => {
    let calls = 0;
    const throwing: QueueDriverFactory = () => {
      calls++;
      throw new Error('cannot reach the broker');
    };

    await using app = await boot([pluginProvider('BrokenPackage', { queueDrivers: { 'broken-x': throwing } })]);
    const connections = app.container.make(QueueConnections);

    expect(() => connections.options('broken-x')).toThrow('cannot reach the broker');
    expect(() => connections.driver('broken-x')).toThrow('cannot reach the broker');
    expect(calls).toBe(1);
  });

  it('stops the start for a failed-job store whose factory throws or returns half a store', async () => {
    const throwing: FailedJobStoreFactory = () => {
      throw new Error('no table');
    };

    await expect(
      boot([pluginProvider('P', { failedJobDrivers: { 'failed-x': throwing } })], {
        QUEUE_FAILED_DRIVER: 'failed-x',
        QUEUE_DRIVER: 'sync',
      }),
    ).rejects.toThrow('no table');
    const half = (() => ({
      record: async () => {},
      all: async () => [],
      prune: async () => 0,
    })) as unknown as FailedJobStoreFactory;

    await expect(
      boot([pluginProvider('P', { failedJobDrivers: { 'failed-x': half } })], {
        QUEUE_FAILED_DRIVER: 'failed-x',
        QUEUE_DRIVER: 'sync',
      }),
    ).rejects.toThrow(/must return a FailedJobStore \(record, all, find, forget, flush, prune\)/);
  });

  it('knows no custom connection from an overridden config that names no driver', async () => {
    await using app = await boot([], { QUEUE_DRIVER: 'sync' });
    const config = app.container.make(QueueConfig);
    const connections = new QueueConnections(app.container, {
      ...config,
      connections: { ...config.connections, ghost: { driver: 'custom', queue: 'default', retryAfterSeconds: 90 } },
    });

    expect(() => connections.options('ghost')).toThrow(/"ghost" is not configured/);
  });

  it('queue:retry refuses a failed job of a connection that no longer exists, instead of using the default', async () => {
    const store = new MemoryFailedJobStore();

    await store.record({
      uuid: 'lost',
      connection: 'gone',
      queue: 'default',
      job: 'test.note',
      payload: '{}',
      exception: 'x',
      failedAt: 1,
    });
    await using app = await boot(
      [pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX }, failedJobDrivers: { 'failed-x': () => store } })],
      {
        QUEUE_DRIVER: 'memory-x',
        QUEUE_FAILED_DRIVER: 'failed-x',
      },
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
      .handle({ root: tempDir('marmeon-queue-custom-drivers-'), args: ['lost'], options: {}, output } as never);

    expect(code).toBe(1);
    expect(lines[0]).toMatch(/connection "gone", which is not configured\. Known: sync, database, redis, memory-x/);
    expect(await app.container.make(Queue).size()).toBe(0);
  });

  it('queue:retry removes the entry of a store from failedJobDrivers by id, once', async () => {
    const entries = new Map<string, FailedJob>();
    const store: FailedJobStore = {
      record: async (job) => void entries.set(job.uuid, job),
      all: async () => [...entries.values()],
      find: async (uuid) => entries.get(uuid),
      forget: async (uuid) => entries.delete(uuid),
      flush: async () => 0,
      prune: async () => 0,
    };
    const forget = vi.spyOn(store, 'forget');
    const payload = JSON.stringify({
      v: 1,
      uuid: 'kept',
      job: 'test.note',
      data: { text: 'a' },
      tries: 1,
      backoff: [],
      dispatchedAt: 0,
    });

    await store.record({
      uuid: 'kept',
      connection: 'memory-x',
      queue: 'default',
      job: 'test.note',
      payload,
      exception: 'x',
      failedAt: 1,
    });
    await using app = await boot(
      [pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX }, failedJobDrivers: { 'failed-x': () => store } })],
      { QUEUE_DRIVER: 'memory-x', QUEUE_FAILED_DRIVER: 'failed-x' },
    );
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(`error: ${line}`),
      warn: (line: string) => lines.push(`warn: ${line}`),
      line: (line = '') => lines.push(line),
    };
    const code = await app.container
      .make(QueueRetryCommand)
      .handle({ root: tempDir('marmeon-queue-custom-drivers-'), args: ['kept'], options: {}, output } as never);

    expect([code, lines]).toEqual([0, ['Queued test.note (kept) again on memory-x/default']]);
    expect(forget.mock.calls).toEqual([['kept']]);
    expect(await store.find('kept')).toBeUndefined();
  });

  it('stops the start for a driver that returns no driver', async () => {
    const bad = (() => ({ queue: 'default', retryAfterSeconds: 90 })) as unknown as QueueDriverFactory;

    await expect(
      boot([pluginProvider('BadPackage', { queueDrivers: { 'bad-x': bad } })], { QUEUE_DRIVER: 'bad-x' }),
    ).rejects.toThrow(/must return \{ driver, queue, retryAfterSeconds \}/);
  });

  it('stops the start when QUEUE_DRIVER names no driver, listing the known ones', async () => {
    const error = await boot([pluginProvider('MemoryPackage', { queueDrivers: { 'memory-x': memoryX } })], {
      QUEUE_DRIVER: 'memry-x',
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/"memry-x" is not configured\. Known: sync, database, redis, memory-x/);
  });

  it('stops the start when QUEUE_FAILED_DRIVER names no store, listing the known ones', async () => {
    const error = await boot([pluginProvider('MemoryPackage', { failedJobDrivers: { 'failed-x': failedX } })], {
      QUEUE_FAILED_DRIVER: 'faild-x',
      QUEUE_DRIVER: 'sync',
    }).catch((caught: unknown) => caught);

    expect((error as Error).message).toMatch(
      /QUEUE_FAILED_DRIVER=faild-x is not a failed-job store\. Known: database, null, failed-x/,
    );
  });

  it('stops the start for a name that is no driver name', async () => {
    await expect(boot([], { QUEUE_DRIVER: '../x' })).rejects.toThrow(/QUEUE_DRIVER/);
    await expect(boot([], { QUEUE_FAILED_DRIVER: 'Null' })).rejects.toThrow(/QUEUE_FAILED_DRIVER/);
  });

  it.each(['sync', 'database', 'redis'])('stops the start when a provider brings a queue driver named %s', async (name) => {
    await expect(boot([pluginProvider('Replacement', { queueDrivers: { [name]: memoryX } })])).rejects.toThrow(
      new RegExp(`Replacement brings a queue driver named "${name}".*built-in`),
    );
  });

  it.each(['database', 'null'])('stops the start when a provider brings a failed-job store named %s', async (name) => {
    await expect(boot([pluginProvider('Replacement', { failedJobDrivers: { [name]: failedX } })])).rejects.toThrow(
      new RegExp(`Replacement brings a failed-job store named "${name}".*built-in`),
    );
  });

  it('stops the start when two providers bring one name, even though neither is used', async () => {
    const first = pluginProvider('FirstPackage', { queueDrivers: { 'memory-x': memoryX } });
    const second = pluginProvider('SecondPackage', { queueDrivers: { 'memory-x': memoryX } });

    await expect(boot([first, second])).rejects.toThrow(/"memory-x" is brought by both FirstPackage and SecondPackage/);
    const store = (provider: string) => pluginProvider(provider, { failedJobDrivers: { 'failed-x': failedX } });

    await expect(boot([store('FirstStore'), store('SecondStore')])).rejects.toThrow(
      /"failed-x" is brought by both FirstStore and SecondStore/,
    );
  });
});
