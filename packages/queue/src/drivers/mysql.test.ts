import { TestClock } from '@marmeon/core/testing';
import { sql, type Connection, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectionOptions, databaseConnections, mysqlManaged, mysqlMigrator, openDriver, queueUnderTest, type MysqlTarget, type QueueUnderTest } from '../__fixtures__/targets.ts';
import type { FailedJob, ReservedJob } from '../driver.ts';
import { QueueError } from '../registry.ts';
import { queueTransaction } from '../connections.ts';
import { DEADLOCK_ATTEMPTS, DatabaseFailedJobStore, DatabaseQueueDriver, isDeadlock, retryDeadlock, shapeProblem, tableFacts, type TableFacts } from './database.ts';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the claims, pushes, settling and failed jobs of the database queue on MySQL, as the queue runs there
// (a `jobs` table without priority; an app cannot select MySQL for the queue yet, so these suites drive the driver and the failed store directly).
const MYSQL = process.env.MARMEON_TEST_MYSQL_URL !== undefined;

type MysqlQueue = QueueUnderTest<MysqlTarget | QueueUnderTest['target']>;

async function withQueue(test: (queue: MysqlQueue & { target: MysqlTarget }) => Promise<void>, options: { priorities?: boolean; batches?: boolean; retryAfterSeconds?: number } = {}): Promise<void> {
  const queue = await queueUnderTest('mysql', options);
  try {
    await test(queue as MysqlQueue & { target: MysqlTarget });
  } finally {
    await queue.close();
  }
}

const deadlock = () => Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { errno: 1213, sqlState: '40001' });

/**
 * `db` with a plugin that sees every statement before it runs: `fail` may throw (nothing of the statement ran), `after` may wait once the
 * statement ran. Statements are the template's text, `?` for each bound value.
 */
function watched(db: Connection<any>, { fail, after }: { fail?: (text: string) => Error | undefined; after?: (text: string) => Promise<void> }): Connection<any> {
  const seen = new WeakMap<object, string>();
  const plugin = {
    transformQuery: ({ node, queryId }: { node: unknown; queryId: object }) => {
      const raw = node as { kind: string; sqlFragments?: readonly string[] };
      const text = raw.kind === 'RawNode' ? (raw.sqlFragments ?? []).join('?') : raw.kind;
      seen.set(queryId, text);
      const error = fail?.(text);
      if (error) throw error;
      return node;
    },
    transformResult: async ({ result, queryId }: { result: unknown; queryId: object }) => {
      await after?.(seen.get(queryId) ?? '');
      return result;
    },
  };
  return db.withPlugin(plugin as never) as Connection<any>;
}

const claimUpdate = /^update jobs set reserved_at = \?, attempts = attempts \+ 1\s+where id = /;
/** The locking read of a claim: its columns are a fragment of their own, so the template's text has a placeholder for them. */
const claimSelect = /^select \? from jobs/;

describe.runIf(MYSQL)('the database queue on MySQL', () => {
  it('hands every job to exactly one of several workers on connections of their own, and counts the attempt once', async () => {
    await withQueue(async ({ driver, target, connections, clock }) => {
      const jobs = 48;
      await driver.pushMany!(Array.from({ length: jobs }, (_, n) => ({ queue: n % 3 === 0 ? 'mail' : 'default', payload: `job ${n}`, delaySeconds: 0 })));
      const workers = Array.from({ length: 6 }, (_, n) => {
        const own = databaseConnections(connectionOptions(target, 3));
        return { own, queue: openDriver(target, own, { clock }).driver, any: n % 2 === 0 };
      });
      try {
        const claimed = await Promise.all(
          workers.map(async ({ queue, any }) => {
            const mine: ReservedJob[] = [];
            // `reserveAny` and `reserve` race on the same rows: a claim that finds nothing while a job waits is a defect, so a worker stops only when two rounds in a row find none.
            for (let idle = 0; idle < 2; ) {
              const job = any ? await queue.reserveAny!() : await queue.reserve(['default', 'mail']);
              if (job) {
                mine.push(job);
                idle = 0;
              } else idle += 1;
            }
            return mine;
          }),
        );
        const ids = claimed.flat().map((job) => job.id);
        expect(ids).toHaveLength(jobs);
        expect(new Set(ids).size, 'every job is claimed by one worker only').toBe(jobs);
        expect(new Set(claimed.flat().map((job) => job.payload)).size).toBe(jobs);
        expect(claimed.flat().every((job) => job.attempts === 1)).toBe(true);
        const { rows } = await sql<{ n: number | string; reserved: number | string }>`select count(*) as n, sum(attempts) as reserved from jobs where reserved_at is not null and attempts = 1`.execute(connections!.get());
        expect([Number(rows[0]!.n), Number(rows[0]!.reserved)]).toEqual([jobs, jobs]);
      } finally {
        for (const { own } of workers) await own.destroy();
      }
    });
  }, 60_000);

  it('takes over an expired claim, and the worker that lost it can no longer ack, release or extend: the new claim is untouched', async () => {
    await withQueue(async ({ driver, clock, connections }) => {
      clock.freeze();
      await driver.push('default', 'a', 0);
      const first = (await driver.reserve(['default']))!;
      expect(first.attempts).toBe(1);
      clock.travel({ seconds: 91 });
      const second = (await driver.reserveAny!())!;
      expect([second.id, second.attempts]).toEqual([first.id, 2]);
      // The first worker wakes up: its token (attempts = 1) is not the claim's (2).
      expect(await driver.extend!(first)).toBe(false);
      expect(await driver.release(first, 0)).toBe(false);
      expect(await driver.ack(first)).toBe(false);
      expect(await driver.fail(first)).toBe(false);
      // Nor does its hand-off queue the next jobs of a chain: the guarded delete fails, so no insert follows.
      expect(await driver.ack(first, [{ queue: 'default', payload: 'next', delaySeconds: 0 }])).toBe(false);
      expect(await driver.size('default')).toBe(1);
      const { rows } = await sql<{ attempts: number; reserved_at: number | string | null; payload: string }>`select attempts, reserved_at, payload from jobs`.execute(connections!.get());
      expect(rows).toHaveLength(1);
      expect([rows[0]!.attempts, Number(rows[0]!.reserved_at), rows[0]!.payload]).toEqual([2, clock.now(), 'a']);
      // The holder of the claim still can.
      expect(await driver.extend!(second)).toBe(true);
      expect(await driver.ack(second)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('extends a claim in the very millisecond it was made: matched rows count, not changed ones', async () => {
    await withQueue(async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.extend!(job)).toBe(true);
      expect(await driver.extend!(job)).toBe(true);
      expect(await driver.release(job, 0)).toBe(true);
      expect(await driver.extend!(job)).toBe(false);
    });
  });

  it('matches a job by its whole number id only: "1.6" is no way to name job 2, nor are "02" or "2e0"', async () => {
    await withQueue(async ({ driver, connections }) => {
      await driver.push('default', 'a', 0);
      await driver.push('default', 'b', 0);
      const [a, b] = [(await driver.reserve(['default']))!, (await driver.reserve(['default']))!];
      expect([a.attempts, b.attempts]).toEqual([1, 1]);
      // The token is a whole number from 1 too: `cast(0.6 as signed)` and `cast(1.4 as signed)` are 1.
      for (const attempts of [0.6, 1.4, 0, -1, Number.NaN]) {
        const forged = { ...b, attempts };
        expect(await driver.extend!(forged), String(attempts)).toBe(false);
        expect(await driver.release(forged, 0), String(attempts)).toBe(false);
        expect(await driver.ack(forged), String(attempts)).toBe(false);
        expect(await driver.fail(forged), String(attempts)).toBe(false);
      }
      for (const id of ['1.6', '01', '2e0', ' 2', '2.0', '0x2', '', 'NaN']) {
        const forged = { ...b, id };
        expect(await driver.extend!(forged), id).toBe(false);
        expect(await driver.release(forged, 0), id).toBe(false);
        expect(await driver.ack(forged), id).toBe(false);
        expect(await driver.fail(forged), id).toBe(false);
      }
      const { rows } = await sql<{ id: number; attempts: number; reserved_at: unknown }>`select id, attempts, reserved_at from jobs order by id`.execute(connections!.get());
      expect(rows.map((row) => [Number(row.id), row.attempts, row.reserved_at !== null])).toEqual([
        [Number(a.id), 1, true],
        [Number(b.id), 1, true],
      ]);
    });
  });

  describe('a claim that is open while another connection pushes', () => {
    /** A driver whose claim stops after its write, still inside its transaction, until `proceed` resolves: it holds what it locked meanwhile. */
    const holding = (connections: NonNullable<QueueUnderTest['connections']>, clock: QueueUnderTest['clock']) => {
      const open = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const driver = new DatabaseQueueDriver(
        {
          db: watched(connections.get(), {
            after: async (text) => {
              if (!claimUpdate.test(text)) return;
              open.resolve();
              await proceed.promise;
            },
          }),
          driver: 'mysql',
        },
        { retryAfterSeconds: 90, clock },
      );
      return { driver, open: open.promise, proceed };
    };

    it('holds the one row it took and no range of the index: its locks are record locks without a gap (READ COMMITTED)', async () => {
      await withQueue(async ({ connections, clock, driver }) => {
        clock.freeze();
        await driver.push('default', 'a', 0);
        await driver.push('default', 'b', 0);
        const held = holding(connections!, clock);
        try {
          const claim = held.driver.reserve(['default']);
          await held.open;
          // At REPEATABLE READ the scan of the index takes next-key locks (`X`) and gap locks (`X,GAP`); at READ COMMITTED only the rows it matched (`X,REC_NOT_GAP`).
          const { rows } = await sql<{ lock_mode: string }>`select lock_mode as lock_mode from performance_schema.data_locks where object_schema = database() and object_name = 'jobs' and lock_type = 'RECORD'`.execute(connections!.get());
          expect(rows.length, 'the claim holds record locks').toBeGreaterThan(0);
          expect(new Set(rows.map((row) => row.lock_mode))).toEqual(new Set(['X,REC_NOT_GAP']));
          held.proceed.resolve();
          expect((await claim)?.payload).toBe('a');
        } finally {
          held.proceed.resolve();
        }
      });
    }, 30_000);

    it('lets the push of a job that sorts before the claimed one complete, with the claim not visible before it commits', async () => {
      await withQueue(async ({ target, connections, clock, driver }) => {
        clock.freeze();
        await driver.push('default', 'late', 5);
        clock.travel({ seconds: 10 });
        const held = holding(connections!, clock);
        const other = databaseConnections(connectionOptions(target, 2));
        try {
          const claim = held.driver.reserveAny!();
          await held.open;
          // A job that became due before the one being claimed, pushed on a connection that waits for a lock one second at most: under REPEATABLE READ the claim's scan holds the
          // range this job sorts into, and the push fails with 1205 instead of waiting for the claim, which waits for this test.
          const early = new TestClock();
          early.freeze(clock.now() - 20_000);
          await other.get<any>().transaction().execute(async (trx: Connection<any>) => {
            await sql`set session innodb_lock_wait_timeout = 1`.execute(trx);
            await new DatabaseQueueDriver({ db: trx, driver: 'mysql', inTransaction: () => true }, { retryAfterSeconds: 90, clock: early }).push('default', 'early', 0);
          });
          const { rows } = await sql<{ payload: string; reserved_at: unknown }>`select payload, reserved_at from jobs order by payload`.execute(other.get());
          expect(rows.map((row) => [row.payload, row.reserved_at])).toEqual([
            ['early', null],
            ['late', null],
          ]);
          held.proceed.resolve();
          expect((await claim)?.payload).toBe('late');
        } finally {
          held.proceed.resolve();
          await other.destroy();
        }
      });
    }, 30_000);
  });

  it('holds a different row in each of several claims that are open at once: they do not wait for each other (skip locked)', async () => {
    await withQueue(async ({ target, driver, clock }) => {
      const workers = 5;
      await driver.pushMany!(Array.from({ length: workers }, (_, n) => ({ queue: 'default', payload: `job ${n}`, delaySeconds: 0 })));
      // A barrier that opens only when every claim transaction has written its row and is still open: a claim that waited for another's row never gets here.
      const writing = new Set<number>();
      const everyone = Promise.withResolvers<void>();
      const own = Array.from({ length: workers }, () => databaseConnections(connectionOptions(target, 2)));
      try {
        const claims = own.map((connections, worker) =>
          new DatabaseQueueDriver(
            {
              db: watched(connections.get(), {
                after: async (text) => {
                  if (!claimUpdate.test(text)) return;
                  if (writing.add(worker).size === workers) everyone.resolve();
                  await Promise.race([everyone.promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the claims did not overlap')), 15_000))]);
                },
              }),
              driver: 'mysql',
            },
            { retryAfterSeconds: 90, clock },
          ).reserve(['default']),
        );
        const jobs = await Promise.all(claims);
        expect(new Set(jobs.map((job) => job?.id)).size, 'a different job in each claim').toBe(workers);
        expect(jobs.every((job) => job?.attempts === 1)).toBe(true);
      } finally {
        for (const connections of own) await connections.destroy();
      }
    });
  }, 60_000);

  describe('inside a transaction of the app', () => {
    it('claims through it and without a transaction of its own: a rollback gives the job back, a commit keeps the claim', async () => {
      await withQueue(async ({ driver, connections }) => {
        const db = connections!.get<any>();
        const database = driver as DatabaseQueueDriver;
        await driver.push('default', 'a', 0);
        await db
          .transaction()
          .execute(async (trx: Connection<any>) => {
            expect((await database.using(trx).reserve(['default']))?.payload).toBe('a');
            expect(await database.using(trx).reserve(['default'])).toBeUndefined();
            throw new Error('rollback');
          })
          .catch(() => {});
        expect((await driver.counts!('default')).reserved).toBe(0);
        const claimed = await db.transaction().execute((trx: Connection<any>) => database.using(trx).reserveAny());
        expect(claimed?.payload).toBe('a');
        expect((await driver.counts!('default')).reserved).toBe(1);
      });
    });

    it('does not repeat a statement after a deadlock there: InnoDB took the whole transaction back', async () => {
      await withQueue(async ({ driver, connections }) => {
        await driver.push('default', 'a', 0);
        let tried = 0;
        const failing = watched(connections!.get(), {
          fail: (text) => (claimSelect.test(text) && ++tried > 0 ? deadlock() : undefined),
        });
        const database = new DatabaseQueueDriver({ db: failing, driver: 'mysql', inTransaction: () => true }, { retryAfterSeconds: 90 });
        await expect(database.reserve(['default'])).rejects.toMatchObject({ errno: 1213 });
        expect(tried).toBe(1);
      });
    });

    it('does not repeat release, extend, ack or the recording of a failed job there either, and not a hand-off with a plain connection', async () => {
      await withQueue(async ({ driver, connections }) => {
        for (const payload of ['r', 'e', 'a', 'h']) await driver.push('default', payload, 0);
        const [r, e, a, h] = [(await driver.reserve(['default']))!, (await driver.reserve(['default']))!, (await driver.reserve(['default']))!, (await driver.reserve(['default']))!];
        const once = async (match: RegExp, run: (database: DatabaseQueueDriver, store: DatabaseFailedJobStore) => Promise<unknown>, joined = true) => {
          let tried = 0;
          const db = watched(connections!.get(), { fail: (text) => (match.test(text) && ++tried > 0 ? deadlock() : undefined) });
          const connection = { db, driver: 'mysql' as const, ...(joined ? { inTransaction: () => true } : {}) };
          await expect(run(new DatabaseQueueDriver(connection, { retryAfterSeconds: 90 }), new DatabaseFailedJobStore(connection))).rejects.toMatchObject({ errno: 1213 });
          expect(tried, String(match)).toBe(1);
        };
        await once(/^update jobs set reserved_at = null/, (database) => database.release(r, 0));
        await once(/^update jobs set reserved_at = \?\s+where id/, (database) => database.extend(e));
        await once(/^delete from jobs where id = /, (database) => database.ack(a));
        await once(/^delete from jobs where id = /, (database) => database.fail(a));
        await once(/^insert into failed_jobs/, (_database, store) => store.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 }));
        // The hand-off is one transaction of the driver's own on a plain connection: its delete is no statement of its own, so a victim is not repeated.
        await once(/^delete from jobs where id = /, (database) => database.ack(h, [{ queue: 'default', payload: 'x', delaySeconds: 0 }]), false);
        expect((await driver.counts!('default')).reserved).toBe(4);
      });
    });
  });

  describe('when InnoDB makes a statement or a claim a deadlock victim', () => {
    const failing = (db: Connection<any>, match: RegExp, count: number, error: () => Error = deadlock) => {
      let tried = 0;
      return { db: watched(db, { fail: (text) => (match.test(text) && tried++ < count ? error() : undefined) }), tried: () => tried };
    };
    it('runs a claim again, as a whole, and takes the job once', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'a', 0);
        const { db, tried } = failing(connections!.get(), claimSelect, 2);
        const database = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        const job = await database.reserveAny();
        expect([job?.payload, job?.attempts]).toEqual(['a', 1]);
        // Two runs lost their first select; the third reads the expired claims (none) and the due jobs (one) — four selects of the claim in all.
        expect(tried()).toBe(4);
        expect((await driver.counts!('default')).reserved).toBe(1);
        await driver.push('default', 'b', 0);
        const again = failing(connections!.get(), claimSelect, 2);
        const byQueue = await new DatabaseQueueDriver({ db: again.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).reserve(['default']);
        expect([byQueue?.payload, byQueue?.attempts]).toEqual(['b', 1]);
      });
    });

    it('runs a claim again over a connection the app hands the driver (its own transaction() at READ COMMITTED), and refuses a victim for ever with the error', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'a', 0);
        const levels: (string | undefined)[] = [];
        const { db } = failing(connections!.get(), claimSelect, 1);
        const database = new DatabaseQueueDriver(
          {
            db,
            driver: 'mysql',
            inTransaction: () => connections!.inTransaction(),
            transaction: (work, options) => {
              levels.push(options?.isolationLevel);
              return connections!.transaction(() => work(), options);
            },
          },
          { retryAfterSeconds: 90, clock },
        );
        expect((await database.reserve(['default']))?.payload).toBe('a');
        expect(levels, 'one transaction for each run, both READ COMMITTED').toEqual(['read committed', 'read committed']);
        await driver.push('default', 'b', 0);
        const always = failing(connections!.get(), claimSelect, 100);
        await expect(new DatabaseQueueDriver({ db: always.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).reserve(['default'])).rejects.toMatchObject({ errno: 1213 });
        expect(always.tried()).toBe(DEADLOCK_ATTEMPTS);
        // Nothing of the failed claims stayed: the job is still waiting, unclaimed.
        expect((await driver.counts!('default')).ready).toBe(1);
      });
    });

    it('does not repeat a claim for a lock wait timeout (1205), nor for a 1213 without its SQLSTATE', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'a', 0);
        for (const error of [() => Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, sqlState: 'HY000' }), () => Object.assign(new Error('Deadlock'), { errno: 1213 })]) {
          const run = failing(connections!.get(), claimSelect, 1, error);
          await expect(new DatabaseQueueDriver({ db: run.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).reserveAny()).rejects.toThrow();
          expect(run.tried()).toBe(1);
        }
        expect((await driver.counts!('default')).ready).toBe(1);
      });
    });

    it('repeats release, extend and the delete of an ack after a deadlock, and each answers from the run that applied', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        clock.freeze();
        for (const payload of ['r', 'e', 'a']) await driver.push('default', payload, 0);
        const [r, e, a] = [(await driver.reserve(['default']))!, (await driver.reserve(['default']))!, (await driver.reserve(['default']))!];
        const own = (match: RegExp, count: number) => {
          const run = failing(connections!.get(), match, count);
          return { run, database: new DatabaseQueueDriver({ db: run.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }) };
        };
        const release = own(/^update jobs set reserved_at = null/, 2);
        expect(await release.database.release(r, 0)).toBe(true);
        expect(release.run.tried()).toBe(3);
        const extend = own(/^update jobs set reserved_at = \?\s+where id/, 1);
        expect(await extend.database.extend(e)).toBe(true);
        expect(extend.run.tried()).toBe(2);
        const ack = own(/^delete from jobs where id = /, 2);
        expect(await ack.database.ack(a)).toBe(true);
        expect(ack.run.tried()).toBe(3);
        expect(await driver.size('default')).toBe(2);
        // A victim for ever: the error, not an answer.
        const never = own(/^delete from jobs where id = /, 100);
        await expect(never.database.ack(e)).rejects.toMatchObject({ errno: 1213 });
        expect(never.run.tried()).toBe(DEADLOCK_ATTEMPTS);
        expect(await driver.size('default')).toBe(2);
        // Another error is not repeated.
        const other = failing(connections!.get(), /^delete from jobs where id = /, 1, () => Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, sqlState: 'HY000' }));
        await expect(new DatabaseQueueDriver({ db: other.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).fail(e)).rejects.toThrow(/Lock wait/);
        expect(other.tried()).toBe(1);
      });
    });

    it('does not repeat a push, a pushMany or the hand-off of an ack: the caller is told, and nothing was queued', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'first', 0);
        const job = (await driver.reserve(['default']))!;
        for (const [statement, run] of [
          [/^insert into jobs/, (database: DatabaseQueueDriver) => database.push('default', 'x', 0)],
          [/^insert into jobs/, (database: DatabaseQueueDriver) => database.pushMany([{ queue: 'default', payload: 'x', delaySeconds: 0 }])],
          [/^insert into jobs/, (database: DatabaseQueueDriver) => database.ack(job, [{ queue: 'default', payload: 'x', delaySeconds: 0 }])],
        ] as const) {
          const attempt = failing(connections!.get(), statement, 100);
          await expect(run(new DatabaseQueueDriver({ db: attempt.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }))).rejects.toMatchObject({ errno: 1213 });
          expect(attempt.tried()).toBe(1);
        }
        // The failed hand-off rolled the delete back: the job is still claimed, and nothing was queued.
        expect(await driver.size('default')).toBe(1);
        expect((await driver.counts!('default')).reserved).toBe(1);
      });
    });
  });

  describe('the failed jobs', () => {
    const failed = (n: number, patch: Partial<FailedJob> = {}): FailedJob => ({ uuid: `00000000-0000-4000-8000-00000000000${n}`, connection: 'database', queue: 'default', job: 'test.note', payload: `{"n":${n}}`, exception: `boom ${n}`, failedAt: 1_000 + n, ...patch });

    it('records a job again by its uuid: the row is replaced, one row stays', async () => {
      await withQueue(async ({ failed: recorded, connections }) => {
        const store = recorded as DatabaseFailedJobStore;
        await store.record(failed(1));
        await store.record(failed(1, { exception: 'boom again', failedAt: 2_000, payload: '{"n":"again"}' }));
        await store.record(failed(2));
        expect((await store.all()).map((job) => [job.uuid.slice(-1), job.exception, job.failedAt])).toEqual([
          ['1', 'boom again', 2_000],
          ['2', 'boom 2', 1_002],
        ]);
        const { rows } = await sql<{ n: number | string }>`select count(*) as n from failed_jobs`.execute(connections!.get());
        expect(Number(rows[0]!.n)).toBe(2);
        expect(await store.forgetIfUnchanged(failed(1, { exception: 'boom again', failedAt: 2_000, payload: '{"n":"again"}' }))).toBe(true);
        expect(await store.forgetIfUnchanged(failed(2, { exception: 'BOOM 2' }))).toBe(false);
        expect(await store.forget(failed(2).uuid)).toBe(true);
        expect(await store.prune(5_000)).toBe(0);
      });
    });

    it('keeps one row when the same job is recorded by several workers at once — one of the recordings — and tells each of them how it went', async () => {
      await withQueue(async ({ target, connections }) => {
        const workers = Array.from({ length: 4 }, () => databaseConnections(connectionOptions(target, 3)));
        try {
          const settled = await Promise.allSettled(
            workers.flatMap((own, worker) =>
              Array.from({ length: 5 }, (_, n) =>
                new DatabaseFailedJobStore({ db: own.get(), driver: 'mysql' }).record(failed(1, { exception: `worker ${worker} run ${n}`, failedAt: 3_000 + worker * 10 + n })),
              ),
            ),
          );
          // A deadlock victim that ran out of attempts is told so; nothing else may fail.
          for (const result of settled) if (result.status === 'rejected') expect(isDeadlock(result.reason), String(result.reason)).toBe(true);
          expect(settled.some((result) => result.status === 'fulfilled')).toBe(true);
          const { rows } = await sql<{ n: number | string; exception: string }>`select count(*) as n, min(exception) as exception from failed_jobs`.execute(connections!.get());
          expect(Number(rows[0]!.n)).toBe(1);
          expect(rows[0]!.exception).toMatch(/^worker \d run \d$/);
        } finally {
          for (const own of workers) await own.destroy();
        }
      });
    }, 60_000);

    it('repeats a recording that was a deadlock victim, and answers with an error when every run was one', async () => {
      await withQueue(async ({ failed: store, connections }) => {
        await store.record(failed(1));
        let tried = 0;
        const attempt = (count: number) => {
          tried = 0;
          return new DatabaseFailedJobStore({
            db: watched(connections!.get(), { fail: (text) => (text.startsWith('update failed_jobs set') && tried++ < count ? deadlock() : undefined) }),
            driver: 'mysql',
          });
        };
        await attempt(2).record(failed(1, { exception: 'second' }));
        expect([tried, (await store.find(failed(1).uuid))?.exception]).toEqual([3, 'second']);
        await expect(attempt(100).record(failed(1, { exception: 'third' }))).rejects.toMatchObject({ errno: 1213 });
        expect(tried).toBe(DEADLOCK_ATTEMPTS);
        expect((await store.find(failed(1).uuid))?.exception).toBe('second');
      });
    });
  });

  describe('the columns it matches by =', () => {
    const COLUMNS = {
      'jobs.queue': (collation: string) => `alter table jobs modify queue varchar(255) not null collate ${collation}`,
      'failed_jobs.uuid': (collation: string) => `alter table failed_jobs modify uuid varchar(64) not null collate ${collation}`,
      'failed_jobs.payload': (collation: string) => `alter table failed_jobs modify payload longtext not null collate ${collation}`,
      'failed_jobs.exception': (collation: string) => `alter table failed_jobs modify exception longtext not null collate ${collation}`,
    };

    it('are the binary collation the stub migration gives them, so two names that differ in case are two queues', async () => {
      await withQueue(async ({ driver, connections, failed: store }) => {
        const { rows } = await sql<{ table_name: string; column_name: string; collation_name: string }>`select table_name as table_name, column_name as column_name, collation_name as collation_name from information_schema.columns
          where table_schema = database() and ((table_name = 'jobs' and column_name = 'queue') or (table_name = 'failed_jobs' and column_name in ('uuid', 'payload', 'exception')))`.execute(connections!.get());
        expect(rows.map((row) => `${row.table_name}.${row.column_name}`).sort()).toEqual(['failed_jobs.exception', 'failed_jobs.payload', 'failed_jobs.uuid', 'jobs.queue']);
        expect(new Set(rows.map((row) => row.collation_name))).toEqual(new Set(['utf8mb4_0900_bin']));
        await driver.push('Mail', 'upper', 0);
        await driver.push('mail', 'lower', 0);
        expect([await driver.size('Mail'), await driver.size('mail')]).toEqual([1, 1]);
        expect((await driver.reserve(['mail']))?.payload).toBe('lower');
        expect(await driver.queues()).toEqual(['Mail', 'mail']);
        await store.record({ uuid: 'AbC', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
        await store.record({ uuid: 'aBc', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 2 });
        expect((await store.all()).length).toBe(2);
      });
    });

    for (const column of Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]) {
      for (const collation of ['utf8mb4_0900_ai_ci', 'utf8mb4_bin']) {
        it(`refuses ${column} in ${collation} with D6, writes nothing, and checks again once the column is right`, async () => {
          await withQueue(async ({ connections, clock }) => {
            const db = connections!.get<any>();
            const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
            const store = new DatabaseFailedJobStore({ db, driver: 'mysql' });
            await sql.raw(COLUMNS[column](collation)).execute(db);
            const record = () => store.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
            const touched = column.startsWith('jobs') ? () => queue.push('default', 'a', 0) : record;
            const refused = await touched().then(() => undefined, (error: unknown) => error as Error);
            expect(refused?.message).toMatch(new RegExp(`^\\[marmeon:D6\\] The column ${column.replace('.', '\\.')} has the collation "${collation}"`));
            expect(refused?.message).toContain('utf8mb4_0900_bin');
            const count = async () => Number((await sql<{ n: number | string }>`select (select count(*) from jobs) + (select count(*) from failed_jobs) as n`.execute(db)).rows[0]!.n);
            expect(await count()).toBe(0);
            // Every method is behind the check, the ones that only look included.
            const calls = column.startsWith('jobs')
              ? [() => queue.size('q'), () => queue.counts!('q'), () => queue.queues(), () => queue.clear!('q'), () => queue.reserve(['q']), () => queue.reserveAny!(), () => queue.pushMany!([{ queue: 'q', payload: 'p', delaySeconds: 0 }]), () => queue.extend!({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }), () => queue.ack({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }), () => queue.release({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }, 0), () => queue.fail({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 })]
              : [() => store.all(), () => store.find('u'), () => store.forget('u'), () => store.flush(), () => store.prune(5), () => store.forgetIfUnchanged({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 })];
            for (const call of calls) await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
            // Fixed: the next call checks again and works.
            await sql.raw(COLUMNS[column]('utf8mb4_0900_bin')).execute(db);
            await touched();
            expect(await count()).toBe(1);
          });
        });
      }
    }

    it('takes a column by its name in any case, as MySQL does: a column `Queue` is `queue`', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        await sql`alter table jobs rename column queue to Queue`.execute(db);
        const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        await queue.push('default', 'a', 0);
        expect((await queue.reserve(['default']))?.payload).toBe('a');
      });
    });

    it('is made once for the driver, and by the first child that needs it: using(trx) remembers the answer on the driver it came from', async () => {
      await withQueue(async ({ connections, clock }) => {
        const asked: string[] = [];
        const db = watched(connections!.get(), { fail: (text) => (text.includes('information_schema.columns') ? (asked.push(text), undefined) : undefined) });
        const parent = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        await parent.size('default');
        const before = asked.length;
        expect(before).toBeGreaterThan(0);
        const fresh = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        await db.transaction().execute(async (trx: Connection<any>) => {
          await fresh.using(trx).push('default', 'a', 0);
        });
        // The child of a driver that had not checked yet makes the one check (through the transaction it was given: see the pool of one below).
        expect(asked.length).toBe(before + 1);
        await db.transaction().execute(async (trx: Connection<any>) => {
          await fresh.using(trx).push('default', 'b', 0);
        });
        expect(asked.length, 'a checked driver is not asked again by its children').toBe(before + 1);
      });
    });

    it('refuses a column of another collation when it is reached only through using(trx), and checks again once the column is right', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        const cold = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        await sql.raw(COLUMNS['jobs.queue']('utf8mb4_0900_ai_ci')).execute(db);
        await db.transaction().execute(async (trx: Connection<any>) => {
          await expect(cold.using(trx).push('default', 'a', 0)).rejects.toThrow(/^\[marmeon:D6\]/);
        });
        expect(Number((await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(db)).rows[0]!.n)).toBe(0);
        await sql.raw(COLUMNS['jobs.queue']('utf8mb4_0900_bin')).execute(db);
        await db.transaction().execute(async (trx: Connection<any>) => {
          await cold.using(trx).push('default', 'b', 0);
        });
        expect(await cold.size('default')).toBe(1);
      });
    });

    it('checks through the transaction itself: a cold driver on a pool of one connection does not wait for a second one', async () => {
      await withQueue(async ({ target, clock }) => {
        const single = databaseConnections(connectionOptions(target, 1));
        try {
          const cold = new DatabaseQueueDriver({ db: single.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });
          // A second lease of the pool would wait for the one the transaction holds, and fail after the pool's timeout.
          await single.get<any>().transaction().execute(async (trx: Connection<any>) => {
            expect(await cold.using(trx).size('default')).toBe(0);
          });
        } finally {
          await single.destroy();
        }
      });
    }, 20_000);

    it('names a missing column', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        await sql`alter table jobs rename column queue to queue_name`.execute(db);
        const fresh = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        await expect(fresh.size('default')).rejects.toThrow(/^\[marmeon:D6\] There is no column jobs\.queue\./);
      });
    });
  });

  describe('claims inside one transaction of the app', () => {
    it('never give the same job twice: a transaction does not skip its own locks, so the write is a compare-and-swap on what the read saw', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        const database = new DatabaseQueueDriver({ db, driver: 'mysql', inTransaction: () => connections!.inTransaction(), transaction: (work, options) => connections!.transaction(() => work(), options) }, { retryAfterSeconds: 90, clock });
        await database.push('q', 'a', 0);
        await database.push('q', 'b', 0);
        const claimed = (jobs: (ReservedJob | undefined)[]) => jobs.flatMap((job) => (job === undefined ? [] : [job.id])).sort();
        const settled = async (label: string, jobs: (ReservedJob | undefined)[]) => {
          // Two jobs, two claims or more: exactly the two jobs, each once, each with its first attempt, and nothing else reserved.
          expect.soft(claimed(jobs), label).toHaveLength(2);
          expect.soft(new Set(claimed(jobs)).size, label).toBe(2);
          const { rows } = await sql<{ attempts: number; reserved_at: unknown }>`select attempts, reserved_at from jobs order by id`.execute(db);
          expect.soft(rows.map((row) => [row.attempts, row.reserved_at !== null]), label).toEqual([[1, true], [1, true]]);
          await sql`update jobs set reserved_at = null, attempts = 0`.execute(db);
        };
        await settled('connections.transaction', await connections!.transaction(() => Promise.all([database.reserve(['q']), database.reserve(['q'])])));
        await settled('using(trx)', await db.transaction().execute((trx: Connection<any>) => Promise.all([database.using(trx).reserve(['q']), database.using(trx).reserve(['q'])])));
        await settled('reserveAny', await connections!.transaction(() => Promise.all([database.reserveAny(), database.reserveAny(), database.reserveAny()])));
      });
    });
  });

  describe('the exact shape of its tables', () => {
    const refused = async (touch: () => Promise<unknown>) => (await touch().then(() => undefined, (error: unknown) => error as Error))?.message ?? '';
    const record = (store: DatabaseFailedJobStore) => store.record({ uuid: 'u-1', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });

    it('accepts the tables of the first migration, and those of the first with the priority migration', async () => {
      await withQueue(async ({ driver, failed }) => {
        expect(await driver.size('q')).toBe(0);
        await record(failed as DatabaseFailedJobStore);
      });
      await withQueue(async ({ driver, failed }) => {
        expect(await driver.size('q')).toBe(0);
        await record(failed as DatabaseFailedJobStore);
      }, { priorities: true });
    });

    // Each difference on a table of its own, refused with D6 naming that difference before any write.
    const MYISAM = 'alter table jobs modify queue varchar(200) not null collate utf8mb4_0900_bin, engine = MyISAM';
    const jobs: [label: string, statements: string[], message: RegExp, priorities?: true][] = [
      ['a missing column', ['alter table jobs drop column created_at'], /^\[marmeon:D6\] There is no column jobs\.created_at\./],
      ['an extra column', ['alter table jobs add column extra int null'], /^\[marmeon:D6\] There is a column jobs\.extra that the migration does not create/],
      ['a column of another type (char pads)', ['alter table jobs modify queue char(255) not null collate utf8mb4_0900_bin'], /^\[marmeon:D6\] The column jobs\.queue has the type "char\(255\)", not "varchar\(255\)"/],
      ['a column of another collation', ['alter table jobs modify queue varchar(255) not null collate utf8mb4_0900_ai_ci'], /^\[marmeon:D6\] The column jobs\.queue has the collation "utf8mb4_0900_ai_ci", not "utf8mb4_0900_bin"/],
      ['a nullable column', ['alter table jobs modify attempts int null'], /^\[marmeon:D6\] The column jobs\.attempts is nullable but the migration makes it NOT NULL/],
      ['a column that must not be nullable', ['alter table jobs modify available_at bigint null'], /available_at is nullable/],
      ['no auto_increment on the id', ['alter table jobs modify id bigint not null'], /^\[marmeon:D6\] The column jobs\.id has no auto_increment but the migration makes it auto_increment/],
      ['a shape column turned into a generated one', ['alter table jobs drop column created_at, add column created_at bigint generated always as (0) virtual not null'], /^\[marmeon:D6\] The column jobs\.created_at is a generated column/],
      ['an extra generated column', ['alter table jobs add column gen int generated always as (attempts + 1) virtual'], /^\[marmeon:D6\] There is a column jobs\.gen that the migration does not create \(a generated column\)/],
      ['a missing index', ['drop index jobs_reserved_at_available_at_id_index on jobs'], /^\[marmeon:D6\] There is no index jobs_reserved_at_available_at_id_index /],
      ['an extra unique index', ['create unique index jobs_extra_unique on jobs (created_at, id)'], /^\[marmeon:D6\] There is an index jobs_extra_unique on jobs that the migration does not create/],
      ['an extra functional index', ['create index jobs_functional on jobs ((attempts + 1))'], /^\[marmeon:D6\] There is an index jobs_functional on jobs that the migration does not create/],
      ['an index in another column order', ['drop index jobs_reserved_at_available_at_id_index on jobs', 'create index jobs_reserved_at_available_at_id_index on jobs (reserved_at, id, available_at)'], /^\[marmeon:D6\] The index jobs_reserved_at_available_at_id_index on jobs is on \(reserved_at, id, available_at\), not \(reserved_at, available_at, id\)/],
      ['a unique index where the migration has none', ['drop index jobs_queue_reserved_at_available_at_index on jobs', 'create unique index jobs_queue_reserved_at_available_at_index on jobs (queue, reserved_at, available_at)'], /The index jobs_queue_reserved_at_available_at_index on jobs is unique, not not unique/],
      ['another engine', [MYISAM], /^\[marmeon:D6\] The table jobs uses the engine "MyISAM", not "InnoDB"/],
      ['the priority column without its index', ['alter table jobs add column priority int not null default 0'], /^\[marmeon:D6\] There is no index jobs_queue_reserved_at_priority_available_at_id_index /],
      ['the priority index without its column', ['alter table jobs drop column priority'], /^\[marmeon:D6\] There is no column jobs\.priority\./, true],
    ];
    for (const [label, statements, message, priorities] of jobs) {
      it(`refuses jobs with ${label}, and writes nothing`, async () => {
        await withQueue(async ({ connections, clock }) => {
          const db = connections!.get<any>();
          for (const statement of statements) await sql.raw(statement).execute(db);
          const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
          expect(await refused(() => queue.push('q', 'a', 0))).toMatch(message);
          expect(await refused(() => queue.reserveAny!())).toMatch(message);
          expect(Number((await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(db)).rows[0]!.n)).toBe(0);
        }, priorities === undefined ? {} : { priorities });
      });
    }

    const failedJobs: [label: string, statements: string[], message: RegExp][] = [
      ['no unique uuid (a non-unique index instead)', ['alter table failed_jobs drop primary key, add index failed_jobs_uuid_index (uuid)'], /^\[marmeon:D6\] There is no index primary \(uuid\) on failed_jobs/],
      ['a composite unique uuid', ['alter table failed_jobs drop primary key, add primary key (uuid, `connection`)'], /^\[marmeon:D6\] The index primary on failed_jobs is on \(uuid, connection\), not \(uuid\)/],
      ['a prefix on the uuid index', ['alter table failed_jobs drop primary key, add primary key (uuid(10))'], /^\[marmeon:D6\] The index primary on failed_jobs uses a prefix of a column/],
      ['a uuid of another type', ['alter table failed_jobs drop primary key, modify uuid char(64) not null collate utf8mb4_0900_bin, add primary key (uuid)'], /^\[marmeon:D6\] The column failed_jobs\.uuid has the type "char\(64\)", not "varchar\(64\)"/],
      ['a payload of another type', ['alter table failed_jobs modify payload text not null collate utf8mb4_0900_bin'], /^\[marmeon:D6\] The column failed_jobs\.payload has the type "text", not "longtext"/],
      ['an extra unique index', ['create unique index failed_jobs_extra on failed_jobs (job, queue)'], /^\[marmeon:D6\] There is an index failed_jobs_extra on failed_jobs that the migration does not create/],
      ['an extra column', ['alter table failed_jobs add column extra int null'], /^\[marmeon:D6\] There is a column failed_jobs\.extra that the migration does not create/],
      ['an auto_increment where the migration has none', ['alter table failed_jobs modify failed_at bigint not null auto_increment'], /^\[marmeon:D6\] The column failed_jobs\.failed_at has "auto_increment" but the migration makes it without auto_increment/],
      ['another engine', ['alter table failed_jobs engine = MyISAM'], /^\[marmeon:D6\] The table failed_jobs uses the engine "MyISAM", not "InnoDB"/],
    ];
    for (const [label, statements, message] of failedJobs) {
      it(`refuses failed_jobs with ${label}, and writes nothing`, async () => {
        await withQueue(async ({ connections }) => {
          const db = connections!.get<any>();
          for (const statement of statements) await sql.raw(statement).execute(db);
          const store = new DatabaseFailedJobStore({ db, driver: 'mysql' });
          expect(await refused(() => record(store))).toMatch(message);
          expect(await refused(() => store.all())).toMatch(message);
          expect(Number((await sql<{ n: number | string }>`select count(*) as n from failed_jobs`.execute(db)).rows[0]!.n)).toBe(0);
        });
      });
    }

    it('judges a table that is not there as missing, not as a shape', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        await sql`drop table jobs`.execute(db);
        expect(await refused(() => new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).size('q'))).toMatch(/^\[marmeon:D6\] There is no table jobs\./);
      });
    });
  });

  describe('a name or a uuid that is no string', () => {
    it('is refused with a QueueError on every method, and changes nothing: MySQL would compare the number 0 with every text', async () => {
      await withQueue(async ({ driver, failed, connections }) => {
        await driver.push('mail', 'a', 0);
        await failed.record({ uuid: 'u-1', connection: 'c', queue: 'mail', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
        const store = failed as DatabaseFailedJobStore;
        const bad = [0, false, 5] as unknown[];
        for (const value of bad) {
          const calls = [
            () => driver.push(value as string, 'x', 0),
            () => driver.pushMany!([{ queue: value as string, payload: 'x', delaySeconds: 0 }]),
            () => driver.reserve([value as string]),
            () => driver.reserveAny!([value as string]),
            () => driver.size(value as string),
            () => driver.counts!(value as string),
            () => driver.clear!(value as string),
            () => failed.find(value as string),
            () => failed.forget(value as string),
            () => store.forgetIfUnchanged({ uuid: value as string, connection: 'c', queue: 'mail', job: 'j', payload: 'p', exception: 'e', failedAt: 1 }),
            () => failed.record({ uuid: value as string, connection: 'c', queue: 'mail', job: 'j', payload: 'p', exception: 'e', failedAt: 1 }),
            // `payload = 0` matches any text that starts with a non-digit, and `cast(5.4 as signed)` rounds.
            () => store.forgetIfUnchanged({ uuid: 'u-1', connection: 'c', queue: 'mail', job: 'j', payload: value as string, exception: 'e', failedAt: 1 }),
            () => store.forgetIfUnchanged({ uuid: 'u-1', connection: 'c', queue: 'mail', job: 'j', payload: 'p', exception: value as string, failedAt: 1 }),
          ];
          for (const [n, call] of calls.entries()) await expect.soft(call(), `${String(value)} in call ${n}`).rejects.toBeInstanceOf(QueueError);
        }
        const { rows } = await sql<{ n: number | string; r: number | string }>`select (select count(*) from jobs) as n, (select count(*) from jobs where reserved_at is not null) as r`.execute(connections!.get());
        expect([Number(rows[0]!.n), Number(rows[0]!.r)]).toEqual([1, 0]);
        expect((await failed.all()).length).toBe(1);
        for (const failedAt of [5.4, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
          await expect.soft(store.forgetIfUnchanged({ uuid: 'u-1', connection: 'c', queue: 'mail', job: 'j', payload: 'p', exception: 'e', failedAt }), String(failedAt)).rejects.toBeInstanceOf(QueueError);
        }
        expect((await failed.all()).length).toBe(1);
      });
    });
  });

  describe('what it has no SQL for on MySQL yet', () => {
    it('refuses priorities and batches with D29, and writes nothing', async () => {
      await withQueue(
        async ({ driver, connections, failed }) => {
          expect(await driver.priorities?.()).toBe(true);
          const message = /^\[marmeon:D29\] .* needs a sqlite or pgsql connection, not "mysql"/;
          await expect(driver.push('default', 'a', 0)).rejects.toThrow(message);
          await expect(driver.push('default', 'a', 0, { priority: 3 })).rejects.toThrow(message);
          await expect(driver.pushMany!([{ queue: 'default', payload: 'a', delaySeconds: 0 }])).rejects.toThrow(message);
          await expect(driver.reserve(['default'])).rejects.toThrow(message);
          await expect(driver.reserveAny!()).rejects.toThrow(message);
          // The store is none on MySQL (the batch tables exist here): a worker sees a connection that keeps no batches, never the SQL of another database.
          expect(await driver.composition!()).toBeUndefined();
          const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
          const settlement = { batch: { id: uuid(1), member: uuid(2), job: uuid(2), outcome: 'succeeded' as const } };
          await expect(driver.ack({ id: '1', queue: 'default', payload: '', attempts: 1, reservedAt: 0 }, [], settlement)).rejects.toThrow(/^\[marmeon:D29\]/);
          const { rows } = await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(connections!.get());
          expect(Number(rows[0]!.n)).toBe(0);
          // The failed-job store has no priorities or batches: it works.
          await failed.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
          expect((await failed.all()).length).toBe(1);
        },
        { priorities: true, batches: true },
      );
    });
  });
});

// The stub migrations of the queue, run the way an app runs them on MySQL.
describe.runIf(MYSQL)('the stub migrations of the queue on MySQL', () => {
  let connections: Connections;
  let dropDatabase: () => Promise<void>;
  const files: URL[] = [];

  beforeAll(async () => {
    const { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } = await import('../commands/failed.ts');
    const { freshMysql } = await import('../__fixtures__/targets.ts');
    files.push(QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION, QUEUE_BATCHES_MIGRATION);
    // The database's own default is not the binary collation: what the tables have is what the Migrator gave them.
    const fresh = await freshMysql(files, { record: true, collation: 'utf8mb4_0900_ai_ci' });
    dropDatabase = fresh.close;
    connections = mysqlManaged(fresh.url);
  }, 60_000);
  afterAll(async () => {
    await connections.destroy();
    await dropDatabase();
  });

  const db = () => connections.get<any>();
  const tables = async () =>
    (await sql<{ name: string }>`select table_name as name from information_schema.tables where table_schema = database() and table_name not in ('migrations', 'migration_interruption', 'migration_locks', 'handled') order by table_name`.execute(db())).rows.map((row) => row.name);

  /** Every column and index of the queue's tables, as the schema reports them. */
  const shape = async () => ({
    columns: (await sql`select table_name as t, column_name as c, column_type as type, is_nullable as nullable, collation_name as collation, column_default as dflt from information_schema.columns where table_schema = database() and table_name in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_members', 'job_results') order by table_name, ordinal_position`.execute(db())).rows,
    indexes: (await sql`select table_name as t, index_name as i, seq_in_index as n, column_name as c, non_unique as u from information_schema.statistics where table_schema = database() and table_name in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_members', 'job_results') order by table_name, index_name, seq_in_index`.execute(db())).rows,
  });

  it('creates every table with the binary collation on the columns the queue matches, and takes them away again in down()', async () => {
    expect(await tables()).toEqual(['failed_jobs', 'job_batch_members', 'job_batches', 'job_results', 'jobs']);
    const { rows } = await sql<{ table_name: string; column_name: string; collation_name: string }>`select table_name as table_name, column_name as column_name, collation_name as collation_name from information_schema.columns
      where table_schema = database() and ((table_name = 'jobs' and column_name = 'queue') or (table_name = 'failed_jobs' and column_name in ('uuid', 'payload', 'exception')))`.execute(db());
    expect(rows.map((row) => `${row.table_name}.${row.column_name}:${row.collation_name}`).sort()).toEqual(['failed_jobs.exception:utf8mb4_0900_bin', 'failed_jobs.payload:utf8mb4_0900_bin', 'failed_jobs.uuid:utf8mb4_0900_bin', 'jobs.queue:utf8mb4_0900_bin']);
    const types = await sql<{ column_name: string; column_type: string }>`select column_name as column_name, column_type as column_type from information_schema.columns where table_schema = database() and table_name = 'failed_jobs' and column_name in ('payload', 'exception')`.execute(db());
    expect(types.rows.map((row) => row.column_type)).toEqual(['longtext', 'longtext']);
    const priority = await sql<{ column_name: string }>`select column_name as column_name from information_schema.columns where table_schema = database() and table_name = 'jobs' and column_name = 'priority'`.execute(db());
    expect(priority.rows).toHaveLength(1);
    const before = await shape();

    const migrator = () => mysqlMigrator(connections, files);
    expect((await migrator().reset()).length).toBe(3);
    expect(await tables()).toEqual([]);
    expect((await migrator().migrate()).length).toBe(3);
    expect(await tables()).toEqual(['failed_jobs', 'job_batch_members', 'job_batches', 'job_results', 'jobs']);
    expect(await shape(), 'the tables after down() and up() are the tables before').toEqual(before);
    // One step at a time, the last migration first: the tables of batches go, then the priority with its index, and the first migration's tables stay.
    expect((await migrator().rollback({ steps: 1 })).length).toBe(1);
    expect(await tables()).toEqual(['failed_jobs', 'jobs']);
    expect((await migrator().rollback({ steps: 1 })).length).toBe(1);
    expect(await tables()).toEqual(['failed_jobs', 'jobs']);
    const after = await shape();
    expect(after.columns.filter((column) => (column as { c: string }).c === 'priority')).toEqual([]);
    expect(after.indexes.filter((index) => (index as { i: string }).i.includes('priority'))).toEqual([]);
    expect(after.indexes.some((index) => (index as { i: string }).i === 'jobs_reserved_at_available_at_id_index')).toBe(true);
  }, 60_000);
});

// The golden shape and the real stubs cannot drift apart: the stubs run into databases whose default collation is another, and what MySQL made of them is compared with the constant.
describe.runIf(MYSQL)('the golden shape of the queue tables', () => {
  for (const withPriority of [false, true]) {
    it(`is exactly what the stub migrations make${withPriority ? ' with the priority migration' : ''}`, async () => {
      const { QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } = await import('../commands/failed.ts');
      const { freshMysql } = await import('../__fixtures__/targets.ts');
      const fresh = await freshMysql(withPriority ? [QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION] : [QUEUE_MIGRATION], { collation: 'utf8mb4_0900_ai_ci' });
      const own = databaseConnections(connectionOptions({ kind: 'mysql', url: fresh.url }));
      try {
        for (const table of ['jobs', 'failed_jobs'] as const) {
          const facts = await tableFacts(own.get(), sql, table);
          expect(facts.exists).toBe(true);
          expect(shapeProblem(table, facts), table).toBeUndefined();
        }
        // And exactly: it is no weaker than the stub, since a column the stub lacks is a difference.
        const facts = await tableFacts(own.get(), sql, 'jobs');
        expect(shapeProblem('jobs', { ...facts, columns: facts.columns.filter((column) => column.name !== 'created_at') })).toMatch(/There is no column jobs\.created_at/);
      } finally {
        await own.destroy();
        await fresh.close();
      }
    }, 60_000);
  }
});

describe('shapeProblem', () => {
  const column = (name: string, type: string, extra = '', nullable = false) => ({ name, type, nullable, collation: /^(varchar|longtext)/.test(type) ? 'utf8mb4_0900_bin' : null, extra, generated: null });
  const failedJobs = (): TableFacts => ({
    engine: 'InnoDB',
    columns: [column('uuid', 'varchar(64)'), column('connection', 'varchar(255)'), column('queue', 'varchar(255)'), column('job', 'varchar(255)'), column('payload', 'longtext'), column('exception', 'longtext'), column('failed_at', 'bigint')],
    indexes: [
      { name: 'PRIMARY', seq: 1, column: 'uuid', unique: true, prefix: false },
      { name: 'failed_jobs_failed_at_index', seq: 1, column: 'failed_at', unique: false, prefix: false },
    ],
  });

  it('accepts the shape of the migration, names in any case', () => {
    expect(shapeProblem('failed_jobs', failedJobs())).toBeUndefined();
    const facts = failedJobs();
    expect(shapeProblem('failed_jobs', { ...facts, columns: facts.columns.map((c) => ({ ...c, name: c.name.toUpperCase() })) })).toBeUndefined();
  });

  it('takes a functional index part (no column) as a difference, never a type error', () => {
    const facts = failedJobs();
    expect(shapeProblem('failed_jobs', { ...facts, indexes: [...facts.indexes, { name: 'f', seq: 1, column: null, unique: false, prefix: false }] })).toMatch(/index f on failed_jobs that the migration does not create/);
    expect(shapeProblem('failed_jobs', { ...facts, indexes: [{ name: 'PRIMARY', seq: 1, column: null, unique: true, prefix: false }, facts.indexes[1]!] })).toMatch(/index primary on failed_jobs is on \(<expression>\), not \(uuid\)/);
  });

  it('names a generated column as generated, before its extra', () => {
    const facts = failedJobs();
    const generated = facts.columns.map((c) => (c.name === 'failed_at' ? { ...c, extra: 'VIRTUAL GENERATED', generated: '0' } : c));
    expect(shapeProblem('failed_jobs', { ...facts, columns: generated })).toMatch(/^The column failed_jobs\.failed_at is a generated column$/);
  });

  it('names the first difference in a fixed order: the engine, the columns of the migration, extra columns, the indexes, extra indexes', () => {
    const facts = failedJobs();
    const broken: TableFacts = { ...facts, engine: 'MyISAM', columns: [...facts.columns.slice(1), column('extra', 'int')], indexes: [] };
    expect(shapeProblem('failed_jobs', broken)).toMatch(/uses the engine "MyISAM"/);
    expect(shapeProblem('failed_jobs', { ...broken, engine: 'InnoDB' })).toMatch(/There is no column failed_jobs\.uuid/);
    expect(shapeProblem('failed_jobs', { ...broken, engine: 'InnoDB', columns: [...facts.columns, column('extra', 'int')] })).toMatch(/There is a column failed_jobs\.extra/);
    expect(shapeProblem('failed_jobs', { ...facts, indexes: [] })).toMatch(/There is no index primary/);
  });
});

// The deadlock helpers need no database: the rules the claims, statements and recordings above follow.
describe('retryDeadlock', () => {
  it('knows a deadlock by its errno and its SQLSTATE together', () => {
    expect(isDeadlock(deadlock())).toBe(true);
    for (const other of [Object.assign(new Error('x'), { errno: 1213 }), Object.assign(new Error('x'), { errno: 1205, sqlState: 'HY000' }), Object.assign(new Error('x'), { sqlState: '40001' }), new Error('x'), null, 'deadlock', undefined]) {
      expect(isDeadlock(other)).toBe(false);
    }
  });

  it('runs the work again after a deadlock, at most DEADLOCK_ATTEMPTS times in all, and then throws that deadlock', async () => {
    let runs = 0;
    expect(await retryDeadlock(async () => (++runs < DEADLOCK_ATTEMPTS ? Promise.reject(deadlock()) : 'done'))).toBe('done');
    expect(runs).toBe(DEADLOCK_ATTEMPTS);
    runs = 0;
    await expect(retryDeadlock(async () => (runs++, Promise.reject(deadlock())))).rejects.toMatchObject({ errno: 1213 });
    expect(runs).toBe(DEADLOCK_ATTEMPTS);
  });

  it('runs the work once for any other error, and returns what it returned', async () => {
    let runs = 0;
    await expect(retryDeadlock(async () => (runs++, Promise.reject(new Error('refused'))))).rejects.toThrow('refused');
    expect(runs).toBe(1);
    expect(await retryDeadlock(async () => 7)).toBe(7);
  });
});

describe('queueTransaction', () => {
  it('hands the isolation level the driver asks for to connections.transaction(), with the connection, and none when it asks for none', async () => {
    const calls: unknown[] = [];
    const connections = { transaction: async (work: () => unknown, options?: unknown) => (calls.push(options), work()) };
    const transaction = queueTransaction(connections, 'queue-db');
    expect(await transaction(async () => 'a', { isolationLevel: 'read committed' })).toBe('a');
    expect(await transaction(async () => 'b')).toBe('b');
    expect(calls).toEqual([{ connection: 'queue-db', isolationLevel: 'read committed' }, { connection: 'queue-db' }]);
  });
});
