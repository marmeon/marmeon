import { Cache, CacheServiceProvider, Limit } from '@marmeon/cache';
import { MemoryStore } from '@marmeon/cache/internal';
import { Clock, createApplication, listen, Logger, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import * as v from 'valibot';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { migrate, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { runOnce } from './locks.ts';
import {
  JobFailed,
  Queue,
  QueueServiceProvider,
  rateLimited,
  skipIf,
  withoutOverlapping,
  type JobContext,
  type JobMiddleware,
} from './index.ts';

const ran: string[] = [];

afterEach(() => {
  ran.length = 0;
  failures.clear();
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

class SyncDoneJob {
  static readonly job = 'held.sync-done';
  static readonly schema = schema;
  static readonly tries = 1;
  handle(): void {
    ran.push('done');
  }
}

class OverlapFailingJob {
  static readonly job = 'held.overlap-failing';
  static readonly schema = schema;
  static readonly tries = 1;
  static readonly middleware = [withoutOverlapping('fail-key')];
  handle(): void {
    throw new Error('boom');
  }
}

class OnceJob {
  static readonly job = 'held.once';
  static readonly schema = schema;
  static readonly tries = 1;
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    await job.once('k', () => void ran.push('once'));
    ran.push('after');
  }
}

class OnceFailingJob {
  static readonly job = 'held.once-failing';
  static readonly schema = schema;
  static readonly tries = 1;
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    await job.once('k2', () => {
      throw new Error('boom');
    });
  }
}

class FailedOnceJob {
  static readonly job = 'held.failed-once';
  static readonly schema = schema;
  static readonly tries = 1;
  handle(): void {
    throw new Error('boom');
  }

  async failed(_payload: unknown, _error: Error, job: JobContext): Promise<void> {
    await job.once('k3', () => void ran.push('failed-once'));
    ran.push('failed-after');
  }
}

/** Keeps the error of every failed job, by job name. */
const failures = new Map<string, string>();

class FailureProbe {
  handle(event: JobFailed): void {
    failures.set(event.job, event.error.message);
  }
}

/** A logger that keeps its lines. */
function recorded() {
  const lines: { level: string; message: string }[] = [];
  const make = (): Logger => {
    const write = (level: string) => (message: string) => void lines.push({ level, message });

    return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error'), child: make };
  };

  return { lines, logger: make() };
}

/** Makes every lock release of the memory cache fail, from now on. */
function failReleases(): void {
  const spy = vi.spyOn(MemoryStore.prototype, 'unlock').mockRejectedValue(new Error('cache down'));

  onTestFinished(() => spy.mockRestore());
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

async function app(env: Record<string, string> = {}, logger: Logger = silent): Promise<Application & { clock: TestClock }> {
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
          jobs: [
            HeldByLimitJob,
            HeldByOverlapJob,
            SkippedJob,
            RefusedJob,
            SyncJob,
            SyncFailingJob,
            SyncDoneJob,
            OverlapFailingJob,
            OnceJob,
            OnceFailingJob,
            FailedOnceJob,
          ],
          listeners: [listen(JobFailed, KeyProbe), listen(JobFailed, FailureProbe)],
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
        container.instance(Logger, logger);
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
        bookkeeping: () => {},
      }),
    ).rejects.toBe(reason);
    expect(ran).toEqual([]);
  });
});

describe('a cache that cannot free a lock after the job ran', () => {
  const sync = { QUEUE_DRIVER: 'sync' };
  const freeing = 'Could not free the unique lock of';

  it("keeps the result of a sync job unique until 'done': dispatch() resolves and logs a warning", async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    expect(await application.container.make(Queue).dispatch(SyncDoneJob, {}, { unique: 'd', uniqueUntil: 'done' })).toEqual(
      expect.any(String),
    );
    expect(ran).toEqual(['done']);
    expect(lines.filter((line) => line.level === 'warn' && line.message.startsWith(`${freeing} held.sync-done`))).toHaveLength(1);
  });

  it("keeps the error of a failed sync job unique until 'done' and logs a warning", async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    await expect(
      application.container.make(Queue).dispatch(SyncFailingJob, { again: false }, { unique: 'f2', uniqueUntil: 'done' }),
    ).rejects.toThrow('always fails');
    expect(lines.some((line) => line.level === 'warn' && line.message.startsWith(`${freeing} held.sync-failing`))).toBe(true);
  });

  it("runs a sync job unique until 'processing' although its key cannot be freed", async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    expect(await application.container.make(Queue).dispatch(SyncDoneJob, {}, unique)).toEqual(expect.any(String));
    expect(ran).toEqual(['done']);
    expect(lines.some((line) => line.message.startsWith(freeing))).toBe(true);
  });

  it('counts an attempt of withoutOverlapping() that ran as processed, not released', async () => {
    const { lines, logger } = recorded();
    const application = await app({}, logger);

    await using _ = application;
    expect(await application.container.make(Queue).dispatch(HeldByOverlapJob, {})).toEqual(expect.any(String));
    failReleases();
    expect(await work(application)).toMatchObject({ processed: 1, released: 0, failed: 0 });
    expect(ran).toEqual(['overlap']);
    expect(
      lines.some(
        (line) =>
          line.level === 'warn' &&
          line.message.includes('bookkeeping') &&
          line.message.includes('withoutOverlapping() could not free its lock'),
      ),
    ).toBe(true);
  });

  it('keeps the error of a job that failed inside withoutOverlapping()', async () => {
    const { lines, logger } = recorded();
    const application = await app({}, logger);

    await using _ = application;
    await application.container.make(Queue).dispatch(OverlapFailingJob, {});
    failReleases();
    expect(await work(application)).toMatchObject({ failed: 1 });
    expect(failures.get('held.overlap-failing')).toBe('boom');
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('withoutOverlapping() could not free its lock')),
    ).toHaveLength(1);
  });

  it('resolves job.once() and runs the rest of handle() once', async () => {
    const { lines, logger } = recorded();
    const application = await app({}, logger);

    await using _ = application;
    await application.container.make(Queue).dispatch(OnceJob, {});
    failReleases();
    expect(await work(application)).toMatchObject({ processed: 1, failed: 0 });
    expect(ran).toEqual(['once', 'after']);
    expect(lines.some((line) => line.level === 'warn' && line.message.includes('job.once() could not free its lock'))).toBe(true);
  });

  it('keeps the error of the function of job.once()', async () => {
    const { lines, logger } = recorded();
    const application = await app({}, logger);

    await using _ = application;
    await application.container.make(Queue).dispatch(OnceFailingJob, {});
    failReleases();
    expect(await work(application)).toMatchObject({ failed: 1 });
    expect(failures.get('held.once-failing')).toBe('boom');
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('job.once() could not free its lock')),
    ).toHaveLength(1);
  });

  it('runs the rest of failed() when its job.once() cannot free the lock, on a worker', async () => {
    const { lines, logger } = recorded();
    const application = await app({}, logger);

    await using _ = application;
    await application.container.make(Queue).dispatch(FailedOnceJob, {});
    failReleases();
    expect(await work(application)).toMatchObject({ failed: 1 });
    expect(ran).toEqual(['failed-once', 'failed-after']);
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('job.once() could not free its lock')),
    ).toHaveLength(1);
  });

  it('runs the rest of failed() when its job.once() cannot free the lock, on sync', async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    await expect(application.container.make(Queue).dispatch(FailedOnceJob, {})).rejects.toThrow('boom');
    expect(ran).toEqual(['failed-once', 'failed-after']);
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('job.once() could not free its lock')),
    ).toHaveLength(1);
  });

  it('keeps the result of a sync job that used job.once(), with one warning', async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    expect(await application.container.make(Queue).dispatch(OnceJob, {})).toEqual(expect.any(String));
    expect(ran).toEqual(['once', 'after']);
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('job.once() could not free its lock')),
    ).toHaveLength(1);
  });

  it('keeps the result of a sync job with withoutOverlapping(), with one warning', async () => {
    const { lines, logger } = recorded();
    const application = await app(sync, logger);

    await using _ = application;
    failReleases();
    expect(await application.container.make(Queue).dispatch(HeldByOverlapJob, {})).toEqual(expect.any(String));
    expect(ran).toEqual(['overlap']);
    expect(
      lines.filter((line) => line.level === 'warn' && line.message.includes('withoutOverlapping() could not free its lock')),
    ).toHaveLength(1);
  });
});

describe('locks used without a hook that reports bookkeeping', () => {
  async function cacheOf() {
    const application = await app();
    const cache = application.container.make(Cache);

    return { application, cache, source: async () => cache };
  }

  it('throws the error of the cache after job.once() ran, and never replaces the error of fn', async () => {
    const { application, source } = await cacheOf();

    await using _ = application;
    failReleases();
    await expect(runOnce(source, 'a', () => undefined, { lockSeconds: 30 })).rejects.toThrow('cache down');
    await expect(
      runOnce(
        source,
        'b',
        () => {
          throw new Error('fn failed');
        },
        { lockSeconds: 30 },
      ),
    ).rejects.toThrow('fn failed');
  });

  it('resolves false for a marker that appeared meanwhile, and throws the error of the cache', async () => {
    const { application, cache, source } = await cacheOf();

    await using _ = application;
    await cache.put('queue:once:c', 1, 60);
    const has = vi.spyOn(cache, 'has').mockResolvedValueOnce(false);

    onTestFinished(() => has.mockRestore());
    failReleases();
    await expect(runOnce(source, 'c', () => undefined, { lockSeconds: 30 })).rejects.toThrow('cache down');
  });

  it('keeps the outcome of job.once() when the hook itself throws', async () => {
    const { application, source } = await cacheOf();

    await using _ = application;
    failReleases();
    const warn = () => {
      throw new Error('hook failed');
    };

    await expect(runOnce(source, 'd', () => undefined, { lockSeconds: 30, warn })).resolves.toBe(true);
    await expect(
      runOnce(
        source,
        'e',
        () => {
          throw new Error('fn failed');
        },
        { lockSeconds: 30, warn },
      ),
    ).rejects.toThrow('fn failed');
  });

  it('throws the error of the cache after withoutOverlapping() ran, and keeps the error of the job', async () => {
    const { application, source } = await cacheOf();

    await using _ = application;
    failReleases();
    let calls = 0;
    const handle = (next: () => Promise<void>) =>
      withoutOverlapping(`x${calls++}`).handle(
        { job: { name: 'held.x' }, payload: {}, cache: source, timeoutSeconds: 10 } as never,
        next,
      );

    await expect(handle(async () => undefined)).rejects.toThrow('cache down');
    await expect(
      handle(async () => {
        throw new Error('job failed');
      }),
    ).rejects.toThrow('job failed');
  });
});
