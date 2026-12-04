import { setTimeout as sleep } from 'node:timers/promises';
import { Cache, CacheServiceProvider, Limit } from '@marmeon/cache';
import { createApplication, Logger, type Application } from '@marmeon/core';
import { DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { connectionOptions, databaseConnections, freshTarget, MYSQL_DRIVER, mysqlApp, silent, type MysqlTarget } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider, rateLimited, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): pause and rate limits keep their state in the cache (`CACHE_DRIVER=database`), here the cache of
// MySQL, and the jobs on the database queue of MySQL. The suites of `queue:pause` and `queue:work` that spawn processes need an app that selects MySQL, which none can yet.
const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

const started: string[] = [];

class LimitedJob {
  static readonly job = 'mysqlc.limited';
  static readonly schema = v.object({ label: v.string() });
  static readonly middleware = [rateLimited(Limit.perMinute(1).by('mysql'))];
  handle(payload: JobPayload<typeof LimitedJob>): void {
    started.push(payload.label);
  }
}

let resultRuns = 0;

/** Keeps a result, which the database queue on MySQL cannot yet: the job must still run once, and end. */
class ResultJob {
  static readonly job = 'mysqlc.result';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ n: v.number() });
  handle(payload: JobPayload<typeof ResultJob>): { n: number } {
    resultRuns++;
    return { n: payload.n };
  }
}

class NoteJob {
  static readonly job = 'mysqlc.note';
  static readonly schema = v.object({ label: v.string() });
  handle(payload: JobPayload<typeof NoteJob>): void {
    started.push(payload.label);
  }
}

/** The rows of the cache table of the target's database: what the cache of MySQL really holds. */
async function cacheKeys(target: MysqlTarget): Promise<string[]> {
  const own = databaseConnections(connectionOptions(target, 1));
  try {
    return (await sql<{ k: string }>`select "key" as k from cache`.execute(own.get())).rows.map((row) => row.k);
  } finally {
    await own.destroy();
  }
}

async function withApp(test: (application: Application, target: MysqlTarget) => Promise<void>): Promise<void> {
  started.length = 0;
  resultRuns = 0;
  const { target, drop } = await freshTarget('mysql');
  const mysql = mysqlApp(target as MysqlTarget);
  const application = await createApplication(
    { root: tempDir('marmeon-queue-mysql-cache-'), discover: false, providers: [DatabaseServiceProvider, EncryptionServiceProvider, CacheServiceProvider, QueueServiceProvider, mysql.provider], modules: [{ name: 'test', jobs: [NoteJob, LimitedJob, ResultJob] }] },
    { env: { APP_KEY: KEY, NODE_ENV: 'test', ...mysql.env }, override: (container) => container.instance(Logger, silent) },
  );
  try {
    await test(application, target as MysqlTarget);
  } finally {
    await application.shutdown();
    await mysql.close();
    await drop();
  }
}

describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the queue on MySQL with the database cache of MySQL', () => {
  it('pauses a queue: its jobs wait, another queue runs, and a resume lets them go — the paused list is a row of the cache table', async () => {
    await withApp(async (application, target) => {
      const queue = application.container.make(Queue);
      const queues = application.container.make(QueueConnections);
      await queues.pause('a');
      expect(await queues.paused()).toEqual(['a']);
      expect(await cacheKeys(target)).toEqual([expect.stringContaining(`queue:paused:${MYSQL_DRIVER}`)]);
      await queue.dispatch(NoteJob, { label: 'a1' }, { queue: 'a' });
      await queue.dispatch(NoteJob, { label: 'b1' }, { queue: 'b' });
      await queues.worker(queues.default, 1).run({ queues: ['a', 'b'], stopWhenEmpty: true });
      expect(started).toEqual(['b1']);
      expect(await queue.size('a')).toBe(1);
      await queues.resume('a');
      expect(await queues.paused()).toEqual([]);
      await queues.worker(queues.default, 1).run({ queues: ['a', 'b'], stopWhenEmpty: true });
      expect(started).toEqual(['b1', 'a1']);
      expect(await queue.size('a')).toBe(0);
    });
  });

  it('limits the starts of a queue per window, with the count in the cache of MySQL: the rest waits', async () => {
    await withApp(async (application, target) => {
      const queue = application.container.make(Queue);
      const queues = application.container.make(QueueConnections);
      expect(queues.limit('default', Limit.perMinute(2), { connection: MYSQL_DRIVER })).toBe(queues);
      for (let n = 0; n < 4; n++) await queue.dispatch(NoteJob, { label: `n${n}` });
      const stop = new AbortController();
      const run = queues.worker(MYSQL_DRIVER, 1).run({ queues: ['default'], sleep: 0.01, signal: stop.signal });
      while (started.length < 2) await sleep(20);
      await sleep(400);
      expect(started).toHaveLength(2);
      expect(await application.container.make(Cache).get(`queue:limit:["${MYSQL_DRIVER}","default",60]`)).toBe(2);
      expect(await queue.size('default')).toBe(2);
      expect(await cacheKeys(target)).toEqual([expect.stringContaining(`queue:limit:["${MYSQL_DRIVER}","default",60]`)]);
      stop.abort();
      expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
    });
  });

  it('limits a job with rateLimited(): the second start of the window goes back to the queue, and the count is a row of the cache table', async () => {
    await withApp(async (application, target) => {
      const queue = application.container.make(Queue);
      const queues = application.container.make(QueueConnections);
      await queue.dispatch(LimitedJob, { label: 'one' });
      await queue.dispatch(LimitedJob, { label: 'two' });
      const result = await queues.worker(MYSQL_DRIVER, 1).run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 2 });
      expect(started).toEqual(['one']);
      expect(result).toMatchObject({ released: 1 });
      expect(await queue.size('default')).toBe(1);
      expect(await cacheKeys(target)).toEqual([expect.stringContaining('queue:rate:mysqlc.limited/60/mysql')]);
    });
  });

  it('runs a job with a result once, ends it, and keeps no result: the database queue on MySQL stores none', async () => {
    await withApp(async (application) => {
      const queue = application.container.make(Queue);
      const queues = application.container.make(QueueConnections);
      const id = await queue.dispatch(ResultJob, { n: 7 });
      const outcome = await queues.worker(MYSQL_DRIVER, 1).run({ queues: ['default'], stopWhenEmpty: true });
      expect(outcome).toMatchObject({ processed: 1, failed: 0 });
      expect(resultRuns).toBe(1);
      expect(await queue.size('default')).toBe(0);
      expect(await queues.failed().all()).toEqual([]);
      const refused = await queue.result(ResultJob, id!).then(() => undefined, (error: unknown) => error as Error);
      expect(refused?.message).toMatch(/cannot keep job results/);
      expect(refused?.message).not.toMatch(/make:queue-table/);
    });
  });
});
