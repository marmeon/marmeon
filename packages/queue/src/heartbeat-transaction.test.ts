import { setTimeout as sleep } from 'node:timers/promises';
import { createApplication, inTransaction, Logger, type Application } from '@marmeon/core';
import { CacheServiceProvider } from '@marmeon/cache';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  databaseKinds,
  freshTarget,
  silent,
  type QueueTarget,
} from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import type { ReservedJob } from './driver.ts';
import { DatabaseQueueDriver } from './drivers/database.ts';
import { Queue, QueueServiceProvider, type JobPayload } from './index.ts';
import { Worker } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** What the jobs wait for: one set per test, so a test never starts with a latch an earlier one opened. */
let hold: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; committedAt: number | undefined };

/** Opens a transaction and keeps it open until the test says so — a job that does its work in one long transaction. */
class TransactionJob {
  static readonly job = 'hb.transaction';
  static readonly schema = v.object({ n: v.number() });
  static readonly timeout = 60;

  readonly #connections: Connections;

  constructor(connections: Connections) {
    this.#connections = connections;
  }

  async handle(payload: JobPayload<typeof TransactionJob>): Promise<void> {
    await this.#connections.transaction(async () => {
      await sql`insert into handled (uuid, n, attempt, pid, event) values (${crypto.randomUUID()}, ${payload.n}, 1, 0, 'tx')`.execute(
        this.#connections.get(),
      );
      hold.entered.resolve();
      await hold.release.promise;
    });
    hold.committedAt = performance.now();
  }
}

/** Waits for the test, with no database work of its own. */
class WaitJob {
  static readonly job = 'hb.wait';
  static readonly schema = v.object({});
  static readonly timeout = 60;

  async handle(): Promise<void> {
    hold.entered.resolve();
    await hold.release.promise;
  }
}

/** The database driver, noting for each `extend` whether the call chain it runs in is inside a transaction. */
class SpyDriver extends DatabaseQueueDriver {
  readonly inside: boolean[] = [];
  readonly answers: unknown[] = [];
  readonly answeredAt: number[] = [];

  override async extend(job: ReservedJob): Promise<boolean> {
    this.inside.push(inTransaction());
    try {
      const answer = await super.extend(job);

      this.answers.push(answer);
      this.answeredAt.push(performance.now());

      return answer;
    } catch (error) {
      this.answers.push(error);
      throw error;
    }
  }
}

class Rollback extends Error {}

describe.each(databaseKinds)('renewals of a claim on %s', (kind) => {
  let target: Exclude<QueueTarget, { kind: 'memory' }>;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshTarget(kind);

    target = fresh.target as Exclude<QueueTarget, { kind: 'memory' }>;
    drop = fresh.drop;
  });
  afterAll(() => drop());

  async function app(): Promise<Application> {
    hold = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), committedAt: undefined };
    const database =
      target.kind === 'sqlite'
        ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: target.file }
        : { DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: target.url };
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-heartbeat-transaction-'),
        discover: false,
        providers: [DatabaseServiceProvider, EncryptionServiceProvider, CacheServiceProvider, QueueServiceProvider],
        modules: [{ name: 'test', jobs: [TransactionJob, WaitJob] }],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', CACHE_DRIVER: 'memory', QUEUE_DATABASE_RETRY_AFTER_SECONDS: '3', ...database },
        override: (container) => container.instance(Logger, silent),
      },
    );

    await sql`delete from jobs`.execute(application.container.make(Connections).get());

    return application;
  }

  it("keep a job's claim while it holds a transaction open: the claim outlives retryAfterSeconds", async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);
    const queues = application.container.make(QueueConnections);

    await queue.dispatch(TransactionJob, { n: 1 });
    const other = databaseConnections(connectionOptions(target));

    try {
      // Another process's claim, on its own connection. SQLite lets one writer in at a time: there the job's transaction holds everybody else out.
      const second = new DatabaseQueueDriver(
        { db: other.get(), driver: target.kind as 'sqlite' | 'pgsql' },
        { retryAfterSeconds: 3 },
      );
      const spy = new SpyDriver(
        { db: connections.get(), driver: target.kind as 'sqlite' | 'pgsql', inTransaction: () => connections.inTransaction() },
        { retryAfterSeconds: 3 },
      );
      const run = new Worker({
        driver: spy,
        connection: 'database',
        runner: queues.runner(),
        failed: queues.failed(),
        clock: { now: () => Date.now() } as never,
        logger: silent,
        retryAfterSeconds: 3,
        heartbeat: true,
      }).run({ queues: ['default'], stopWhenEmpty: true });

      await hold.entered.promise;
      // Past the span of a claim on Postgres; past the first beat (1 s) on SQLite, whose renewal waits for the commit.
      await sleep(kind === 'pgsql' ? 3300 : 1500);
      const taken = kind === 'pgsql' ? await second.reserve(['default']) : undefined;

      hold.release.resolve();
      const result = await run;

      expect(taken, 'the claim is older than retryAfterSeconds and still held').toBeUndefined();
      expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(await queue.size()).toBe(0);
      expect(spy.answers[0], 'a renewal was confirmed').toBe(true);
      // SQLite: the transaction holds the one connection, so the renewal asked for during it is answered only after the commit.
      if (kind === 'sqlite') expect(spy.answeredAt[0]!).toBeGreaterThanOrEqual(hold.committedAt!);
      // Postgres: it ran on another connection and was answered while the transaction was open.
      else expect(spy.answeredAt[0]!).toBeLessThan(hold.committedAt!);
    } finally {
      hold.release.resolve();
      await other.destroy();
    }
  });

  /**
   * A worker entered inside a transaction of the app (`process()` is what a loop slot calls): the renewals still run outside it. With the
   * keeper started in that chain they would write into the transaction, uncommitted, and the claim would run out.
   */
  const inside = async (outcome: 'commit' | 'rollback') => {
    await using application = await app();
    const connections = application.container.make(Connections);
    const queues = application.container.make(QueueConnections);
    const spy = new SpyDriver(
      { db: connections.get(), driver: target.kind as 'sqlite' | 'pgsql', inTransaction: () => connections.inTransaction() },
      { retryAfterSeconds: 3 },
    );

    await application.container.make(Queue).dispatch(WaitJob, {});
    const worker = new Worker({
      driver: spy,
      connection: 'database',
      runner: queues.runner(),
      failed: queues.failed(),
      clock: { now: () => Date.now() } as never,
      logger: silent,
      retryAfterSeconds: 3,
      heartbeat: true,
    });
    const reserved = (await spy.reserve(['default']))!;
    const other = databaseConnections(connectionOptions(target));
    const reservedAt = async () =>
      Number(
        (
          await sql<{ reserved_at: number | string }>`select reserved_at from jobs where id = ${Number(reserved.id)}`.execute(
            other.get(),
          )
        ).rows[0]!.reserved_at,
      );

    try {
      const before = kind === 'pgsql' ? await reservedAt() : 0;
      let seenOutside: number | undefined;
      const work = connections.transaction(async () => {
        const processing = worker.process(reserved);

        await hold.entered.promise;
        // One and a half beats (the interval is 1 s): at least one renewal has been asked for.
        await sleep(1500);
        if (kind === 'pgsql') seenOutside = await reservedAt();
        hold.release.resolve();
        await processing;
        if (outcome === 'rollback') throw new Rollback();
      });

      if (outcome === 'rollback') await expect(work).rejects.toBeInstanceOf(Rollback);
      else await work;
      expect(spy.inside.length, 'a renewal was asked for').toBeGreaterThanOrEqual(1);
      expect(
        spy.inside.every((one) => one === false),
        'every renewal ran outside the transaction',
      ).toBe(true);
      if (kind === 'pgsql') {
        expect(spy.answers[0]).toBe(true);
        expect(seenOutside!, 'another connection sees the renewal while the transaction is open').toBeGreaterThan(before);
        // Rolled back or committed: the renewal stands (a plain read, no row locks).
        if (outcome === 'rollback') expect(await reservedAt()).toBeGreaterThanOrEqual(seenOutside!);
      }
    } finally {
      hold.release.resolve();
      await other.destroy();
    }
  };

  it('start outside a transaction the worker was entered in (committed)', () => inside('commit'));
  it('start outside a transaction the worker was entered in (rolled back)', () => inside('rollback'));
});
