import { Cache, CacheServiceProvider, Limit } from '@marmeon/cache';
import { Clock, createApplication, listen, Logger, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { JobFailed, Queue, QueueServiceProvider, rateLimited, skipIf, withoutOverlapping, type JobMiddleware } from './index.ts';

const ran: string[] = [];

afterEach(() => {
  ran.length = 0;
});

const schema = v.object({});
const unique = { unique: 'k', uniqueUntil: 'processing' } as const;

class HeldByLimitJob {
  static readonly job = 'held.limit';
  static readonly schema = schema;
  static readonly tries = 3;
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('held'))];
  handle(): void {
    ran.push('limit');
  }
}

class HeldByOverlapJob {
  static readonly job = 'held.overlap';
  static readonly schema = schema;
  static readonly tries = 5;
  static readonly middleware = [withoutOverlapping('held-key', { releaseAfter: 30 })];
  handle(): void {
    ran.push('overlap');
  }
}

class SkippedJob {
  static readonly job = 'held.skipped';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [skipIf(() => true)];
  handle(): void {
    ran.push('skipped');
  }
}

const refusing: JobMiddleware = {
  async handle() {
    throw new Error('refused before the job');
  },
};

class RefusedJob {
  static readonly job = 'held.refused';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [refusing];
  handle(): void {
    ran.push('refused');
  }
}

/** Dispatches its own key from `handle()`, to see whether the key is free by then. */
class SyncJob {
  static readonly job = 'held.sync';
  static readonly schema = v.object({ again: v.boolean() });
  static readonly tries = 1;
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(payload: { again: boolean }): Promise<void> {
    if (!payload.again) return;
    const id = await this.#queue.dispatch(SyncJob, { again: false }, unique);

    ran.push(id === undefined ? 'key taken' : 'key free');
  }
}

/** Fails, and dispatches its own key from `failed()`, to see whether the key is still held by then. */
class SyncFailingJob {
  static readonly job = 'held.sync-failing';
  static readonly schema = v.object({ again: v.boolean() });
  static readonly tries = 1;
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  handle(): void {
    throw new Error('always fails');
  }

  async failed(payload: { again: boolean }): Promise<void> {
    if (!payload.again) return;
    const id = await this.#queue
      .dispatch(SyncFailingJob, { again: false }, { unique: 'f', uniqueUntil: 'done' })
      .catch(() => 'key free');

    ran.push(id === undefined ? 'key held' : 'key free');
  }
}

/** Tries the key of a failed `SyncFailingJob` when `JobFailed` fires, to see whether it is still held. */
class KeyProbe {
  static probing = false;
  readonly #queue: Queue;

  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(event: JobFailed): Promise<void> {
    if (event.job !== 'held.sync-failing' || KeyProbe.probing) return;
    KeyProbe.probing = true;
    try {
      const id = await this.#queue
        .dispatch(SyncFailingJob, { again: false }, { unique: 'f', uniqueUntil: 'done' })
        .catch(() => 'key free');

      ran.push(id === undefined ? 'jobfailed: key held' : 'jobfailed: key free');
    } finally {
      KeyProbe.probing = false;
    }
  }
}

async function app(env: Record<string, string> = {}): Promise<Application & { clock: TestClock }> {
  const clock = new TestClock();

  clock.freeze();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-unique-held-'),
      discover: false,
      providers: [DatabaseServiceProvider, CacheServiceProvider, QueueServiceProvider],
      modules: [
        {
          name: 'test',
          jobs: [HeldByLimitJob, HeldByOverlapJob, SkippedJob, RefusedJob, SyncJob, SyncFailingJob],
          listeners: [listen(JobFailed, KeyProbe)],
        },
      ],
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
        container.instance(Logger, silent);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { clock });
}

const work = (application: Application) =>
  application.container
    .make(QueueConnections)
    .worker('database', 10)
    .run({ queues: ['default'], stopWhenEmpty: true });

describe("a job unique until 'processing' that its middleware holds back", () => {
  it('keeps its key while a rateLimited() limit holds it back, and frees it once handle() ran', async () => {
    const application = await app();

    await using _ = application;
    const queue = application.container.make(Queue);

    await application.container.make(Cache).increment('queue:rate:held.limit/60/held', 1, 60);
    expect(await queue.dispatch(HeldByLimitJob, {}, unique)).toEqual(expect.any(String));
    expect(await work(application)).toMatchObject({ released: 1, failed: 0 });
    expect(ran).toEqual([]);
    // The attempt was held back: the key is still taken, so a burst of dispatches queues nothing more.
    expect(await queue.dispatch(HeldByLimitJob, {}, unique)).toBeUndefined();
    expect(await queue.size()).toBe(1);
    application.clock.travel({ seconds: 60 });
    expect(await work(application)).toMatchObject({ released: 0, failed: 0 });
    expect(ran).toEqual(['limit']);
    expect(await queue.dispatch(HeldByLimitJob, {}, unique)).toEqual(expect.any(String));
  });

  it('keeps its key while a busy withoutOverlapping() key holds it back', async () => {
    const application = await app();

    await using _ = application;
    const queue = application.container.make(Queue);
    const held = application.container.make(Cache).lock('queue:overlap:held.overlap:held-key', 600);

    expect(await held.get()).toBe(true);
    expect(await queue.dispatch(HeldByOverlapJob, {}, unique)).toEqual(expect.any(String));
    expect(await work(application)).toMatchObject({ released: 1, failed: 0 });
    expect(ran).toEqual([]);
    expect(await queue.dispatch(HeldByOverlapJob, {}, unique)).toBeUndefined();
    await held.release();
    application.clock.travel({ seconds: 30 });
    await work(application);
    expect(ran).toEqual(['overlap']);
    expect(await queue.dispatch(HeldByOverlapJob, {}, unique)).toEqual(expect.any(String));
  });

  it('frees its key when a middleware discards it, and when a middleware fails it for good', async () => {
    const application = await app();

    await using _ = application;
    const queue = application.container.make(Queue);

    expect(await queue.dispatch(SkippedJob, {}, unique)).toEqual(expect.any(String));
    expect(await work(application)).toMatchObject({ failed: 0 });
    expect(ran).toEqual([]);
    expect(await queue.dispatch(SkippedJob, {}, unique)).toEqual(expect.any(String));
    await work(application);
    expect(await queue.dispatch(RefusedJob, {}, unique)).toEqual(expect.any(String));
    expect(await work(application)).toMatchObject({ failed: 1 });
    expect(ran).toEqual([]);
    expect(await queue.dispatch(RefusedJob, {}, unique)).toEqual(expect.any(String));
  });
});

describe('the sync connection', () => {
  it("frees the key of a job unique until 'processing' right before handle(), so its own handle() can dispatch the key again", async () => {
    const application = await app({ QUEUE_DRIVER: 'sync' });

    await using _ = application;
    await application.container.make(Queue).dispatch(SyncJob, { again: true }, unique);
    expect(ran).toEqual(['key free']);
  });
});

describe('the sync connection and a job unique until it is done', () => {
  it('keeps the key until failed() and JobFailed are through, then frees it', async () => {
    const application = await app({ QUEUE_DRIVER: 'sync' });

    await using _ = application;
    const queue = application.container.make(Queue);

    await expect(queue.dispatch(SyncFailingJob, { again: true }, { unique: 'f', uniqueUntil: 'done' })).rejects.toThrow(
      'always fails',
    );
    expect(ran).toEqual(['key held', 'jobfailed: key held']);
    // Freed once the failure ended: the key can be dispatched again.
    await expect(queue.dispatch(SyncFailingJob, { again: false }, { unique: 'f', uniqueUntil: 'done' })).rejects.toThrow(
      'always fails',
    );
  });
});

describe('an attempt that ends while the key is being freed', () => {
  it("never starts handle(): the abort that came during the cache round trip is the attempt's error", async () => {
    const application = await app();

    await using _ = application;
    const runner = application.container.make(QueueConnections).runner();
    const ready = await runner.prepare(
      JSON.stringify({
        v: 1,
        uuid: crypto.randomUUID(),
        job: 'held.limit',
        data: {},
        tries: 1,
        backoff: [],
        dispatchedAt: application.clock.now(),
      }),
    );

    if (ready.kind !== 'ready') throw new Error('not ready');
    const lost = new AbortController();
    const reason = new Error('the claim was lost');

    await expect(
      runner.run(ready, {
        attempt: 1,
        queue: 'default',
        connection: 'database',
        signal: lost.signal,
        started: async () => lost.abort(reason),
      }),
    ).rejects.toBe(reason);
    expect(ran).toEqual([]);
  });
});
