import { createApplication, Logger, type Application } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { CliServiceProvider } from 'marmeon';
import * as v from 'valibot';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { QueueWorkCommand } from './commands/work.ts';
import { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } from './commands/failed.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider } from './index.ts';
import { freshMysql, silent } from './__fixtures__/targets.ts';

const handled: number[] = [];

class OkJob {
  static readonly job = 'mysql.ok';
  static readonly schema = v.object({ n: v.number() });
  handle(payload: { n: number }) {
    handled.push(payload.n);
  }
}

class BrokenJob {
  static readonly job = 'mysql.broken';
  static readonly schema = v.object({});
  static readonly tries = 1;
  handle() {
    throw new Error('it broke');
  }
}

// An app cannot select MySQL yet: the default connection is made to answer as one, and everything else is the real thing.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('QUEUE_DRIVER=database on MySQL, with the driver and the failed-job store the provider makes', () => {
  let app: Application;
  let drop: () => Promise<void>;
  let restore: () => void;

  beforeAll(async () => {
    const fresh = await freshMysql([QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION, QUEUE_BATCHES_MIGRATION]);
    drop = fresh.close;
    const options = Connections.prototype.options;
    const spy = vi.spyOn(Connections.prototype, 'options').mockImplementation(function (this: Connections, name?: string) {
      return (name ?? 'default') === 'default' ? ({ driver: 'mysql', url: fresh.url, managed: false, poolMax: 10 } as never) : options.call(this, name);
    });
    restore = () => spy.mockRestore();
    app = await createApplication(
      {
        root: workspaceTempDir('marmeon-queue-provider-mysql-'),
        discover: false,
        providers: [CliServiceProvider, DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
        modules: [{ name: 'test', jobs: [OkJob, BrokenJob] }],
      },
      {
        env: { APP_KEY: generateKey(), QUEUE_DRIVER: 'database', QUEUE_FAILED_DRIVER: 'database', DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', NODE_ENV: 'test' },
        override: (container) => container.instance(Logger, silent),
      },
    );
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.shutdown();
    } finally {
      restore?.();
      await drop?.();
    }
  });

  it('dispatches, claims and completes a job, and records a job that fails in the failed jobs', async () => {
    const queue = app.container.make(Queue);
    await queue.dispatch(OkJob, { n: 7 });
    const brokenId = await queue.dispatch(BrokenJob, {});
    const connections = app.container.make(QueueConnections);
    expect(await connections.driver('database').size('default')).toBe(2);

    const lines: string[] = [];
    const output = { success: (line: string) => lines.push(line), error: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), line: (line = '') => lines.push(line) };
    const code = await app.container.make(QueueWorkCommand).handle({ root: app.root, args: [], options: { 'stop-when-empty': true }, output, spawn: async () => 0 } as never);

    expect(code).toBe(0);
    expect(handled).toEqual([7]);
    expect(await connections.driver('database').size('default')).toBe(0);
    const failed = await connections.failed().all();
    expect(failed.map((job) => ({ uuid: job.uuid, job: job.job }))).toEqual([{ uuid: brokenId, job: 'mysql.broken' }]);
    expect(Number((await sql<{ count: number | string }>`select count(*) as count from failed_jobs`.execute(app.container.make(Connections).get<any>())).rows[0]!.count)).toBe(1);
  });

  it('leaves nothing dispatched inside a transaction that rolls back', async () => {
    class Rollback extends Error {}
    const before = await app.container.make(QueueConnections).driver('database').size('default');
    await expect(
      app.container.make(Connections).transaction(async () => {
        await app.container.make(Queue).dispatch(OkJob, { n: 9 });
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(await app.container.make(QueueConnections).driver('database').size('default')).toBe(before);
  });
});
