import { setTimeout as sleep } from 'node:timers/promises';
import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, Logger } from '@marmeon/core';
import { DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  freshTarget,
  openDriver,
  silent,
  targetEnv,
  type MysqlTarget,
  type SharedTarget,
} from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): a worker's renewals of a claim (the heartbeat) on the database queue of MySQL.
const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** Runs until the test lets it go. */
const hold = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };

class WaitJob {
  static readonly job = 'hb.wait';
  static readonly schema = v.object({});
  static readonly timeout = 60;

  async handle(_payload: JobPayload<typeof WaitJob>): Promise<void> {
    hold.entered.resolve();
    await hold.release.promise;
  }
}

describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('renewals of a claim on MySQL', () => {
  it('keep the claim of a job that runs longer than retryAfterSeconds: another worker finds nothing, the claim moves on, and the job ends once', async () => {
    hold.entered = Promise.withResolvers<void>();
    hold.release = Promise.withResolvers<void>();
    const { target, drop } = await freshTarget('mysql');
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-heartbeat-mysql-'),
        discover: false,
        providers: [DatabaseServiceProvider, EncryptionServiceProvider, CacheServiceProvider, QueueServiceProvider],
        modules: [{ name: 'test', jobs: [WaitJob] }],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', ...targetEnv(target as SharedTarget), QUEUE_DATABASE_RETRY_AFTER_SECONDS: '3' },
        override: (container) => container.instance(Logger, silent),
      },
    );
    const other = databaseConnections(connectionOptions(target as MysqlTarget, 2));

    try {
      const queue = application.container.make(Queue);
      const queues = application.container.make(QueueConnections);

      await queue.dispatch(WaitJob, {});
      const second = openDriver(target as MysqlTarget, other, { retryAfterSeconds: 3 }).driver;
      const run = queues.worker(queues.default, 1).run({ queues: ['default'], stopWhenEmpty: true });

      await hold.entered.promise;
      const claimedAt = async () =>
        Number(
          (await sql<{ reserved_at: number | string }>`select reserved_at from jobs`.execute(other.get())).rows[0]!.reserved_at,
        );
      const first = await claimedAt();

      // Past the span of a claim: without renewals the job would be claimed again by now.
      await sleep(3600);
      expect(await second.reserve(['default']), 'the claim is older than retryAfterSeconds and still held').toBeUndefined();
      expect(await second.reserveAny!()).toBeUndefined();
      expect(await claimedAt(), 'a renewal wrote the claim again').toBeGreaterThan(first);
      hold.release.resolve();
      expect(await run).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(await queue.size()).toBe(0);
    } finally {
      hold.release.resolve();
      await other.destroy();
      await application.shutdown();
      await drop();
    }
  }, 30_000);
});
