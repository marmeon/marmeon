import { AsyncLocalStorage } from 'node:async_hooks';
import { TestClock } from '@marmeon/core/testing';
import { sql, type Connection, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  mysqlManaged,
  mysqlMigrator,
  openDriver,
  queueUnderTest,
  type MysqlTarget,
  type QueueUnderTest,
} from '../__fixtures__/targets.ts';
import type { FailedJob, ReservedJob } from '../driver.ts';
import { QueueError } from '../registry.ts';
import { databaseQueueConnection, queueTransaction } from '../connections.ts';
import {
  ambientConnectionKey,
  ambientTransactionIsolation,
  DEADLOCK_ATTEMPTS,
  requireMysqlTables,
  tableHasColumn,
} from '@marmeon/database/internal';
import {
  CLAIM_ISOLATION,
  COMPOSITION_TABLE_SHAPES,
  DatabaseFailedJobStore,
  DatabaseQueueDriver,
  FAILED_JOBS_TABLE_SHAPE,
  JOBS_TABLE_SHAPE,
  PICK_ATTEMPTS,
} from './database.ts';
import type { Transaction } from '@marmeon/database';

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the claims, pushes, settling and failed jobs of the database queue on MySQL, as the queue runs there
// (a `jobs` table with or without the priority column; these suites drive the driver and the failed store directly).
const MYSQL = process.env.MARMEON_TEST_MYSQL_URL !== undefined;

type MysqlQueue = QueueUnderTest<MysqlTarget | QueueUnderTest['target']>;

async function withQueue(
  test: (queue: MysqlQueue & { target: MysqlTarget }) => Promise<void>,
  options: { priorities?: boolean; batches?: boolean; retryAfterSeconds?: number } = {},
): Promise<void> {
  const queue = await queueUnderTest('mysql', options);

  try {
    await test(queue as MysqlQueue & { target: MysqlTarget });
  } finally {
    await queue.close();
  }
}

const GENERATED_KEY = 'my_row_id bigint unsigned not null auto_increment invisible primary key';

/**
 * Creates `table` on `db`, the one connection that holds `sql_generate_invisible_primary_key` for the statements.
 * MySQL 8.4 adds the invisible column `my_row_id`, with a primary key on it, to a table that has no primary key of its own.
 * MySQL 9 adds none to a table with a unique key on NOT NULL columns, because that key serves as the primary key; the table of the batch members is one.
 * A probe table without a unique key first proves that the setting reached this connection: the server generates a key for it on both versions.
 * Only on MySQL 9 and newer is the column then declared by hand, in the form the server writes it; on 8.4 a table without the generated key fails the test.
 */
async function createWithGeneratedKey(db: Connection<any>, table: string, definition: string, options = ''): Promise<void> {
  const generatedColumns = async (name: string) =>
    Number(
      (
        await sql<{
          n: number | string;
        }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = ${name} and column_name = 'my_row_id'`.execute(
          db,
        )
      ).rows[0]!.n,
    );

  await sql.raw('set session sql_generate_invisible_primary_key = 1').execute(db);
  try {
    await sql.raw('create table generated_key_probe (a int not null)').execute(db);
    if ((await generatedColumns('generated_key_probe')) !== 1)
      throw new Error(
        'the setting sql_generate_invisible_primary_key did not reach this connection: a table without a unique key got no generated key',
      );
    await sql.raw('drop table generated_key_probe').execute(db);
    await sql.raw(`create table ${table} (${definition}) ${options}`).execute(db);
  } finally {
    await sql.raw('set session sql_generate_invisible_primary_key = 0').execute(db);
  }

  if ((await generatedColumns(table)) === 1) return;
  const version = (await sql<{ v: string }>`select version() as v`.execute(db)).rows[0]!.v;

  if (version.startsWith('8.')) throw new Error(`${table} has no generated key on MySQL ${version}, which generates one for it`);
  await sql.raw(`drop table ${table}`).execute(db);
  await sql.raw(`create table ${table} (${GENERATED_KEY}, ${definition}) ${options}`).execute(db);
}

const deadlock = () =>
  Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
    errno: 1213,
    sqlState: '40001',
  });

/**
 * `db` with a plugin that sees every statement before it runs: `fail` may throw (nothing of the statement ran), `after` may wait once the
 * statement ran. Statements are the template's text, `?` for each bound value.
 */
function watched(
  db: Connection<any>,
  { fail, after }: { fail?: (text: string) => Error | undefined; after?: (text: string) => Promise<void> },
): Connection<any> {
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
/**
 * The first read of a claim: the locking read of `reserveAny` (its columns are a fragment of their own, so the template's text has a placeholder for them) or the pick of
 * `reserve`.
 */
const claimSelect = /^select (\?|id) from jobs/;
/** The locking read of a picked job by its id (the index hint is a fragment of its own, so the template's text has a placeholder for it). */
const lockPicked = /^select id, queue, payload, attempts, reserved_at from jobs \?\s+where id >= /;
/** The locking read of a claim that found no job by its picks: it reads a queue through an index. */
const lockedQueueRead = /^select \? from jobs\s+\?\s+where queue = \? and reserved_at/;

/** The record locks on the primary key of `jobs` that any transaction holds now. */
async function primaryLocks(db: Connection<any>): Promise<number> {
  const { rows } =
    await sql`select 1 from performance_schema.data_locks where object_schema = database() and object_name = 'jobs' and index_name = 'PRIMARY' and lock_type = 'RECORD'`.execute(
      db,
    );

  return rows.length;
}

/** The ids of the jobs of `queue`, lowest first, as the driver names them. */
async function idsOf(db: Connection<any>, queue: string): Promise<string[]> {
  const { rows } = await sql<{ id: number | string }>`select id from jobs where queue = ${queue} order by id`.execute(db);

  return rows.map((row) => String(row.id));
}

/**
 * Runs `work` while another connection holds the jobs whose payload starts with `held` locked, at READ COMMITTED and through the primary key only: at REPEATABLE READ,
 * on a table without statistics, the read could walk a covering index and lock every row.
 */
async function whileHeld(queue: MysqlQueue & { target: MysqlTarget }, work: () => Promise<void>): Promise<void> {
  const holder = databaseConnections(connectionOptions(queue.target, 2));
  const ids = (
    await sql<{ id: number | string }>`select id from jobs where payload like 'held%'`.execute(queue.connections!.get())
  ).rows.map((row) => Number(row.id));
  const locked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holding = holder
    .get<any>()
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx: Connection<any>) => {
      await sql`select id from jobs force index (primary) where id in (${sql.join(ids)}) for update`.execute(trx);
      locked.resolve();
      await gate.promise;
    });

  try {
    await Promise.race([locked.promise, holding]);
    await work();
  } finally {
    gate.resolve();
    await holding;
    await holder.destroy();
  }
}

/** 290 due jobs of `bulk`, then 10 of `rare`: the small queue is the tail of the table, and every job of it is expired when `expired` is set. */
async function behindBulk(queue: MysqlQueue, expired = false): Promise<void> {
  await queue.driver.pushMany!([
    ...Array.from({ length: 290 }, (_, n) => ({ queue: 'bulk', payload: `bulk ${n}`, delaySeconds: 0 })),
    ...Array.from({ length: 10 }, (_, n) => ({ queue: 'rare', payload: `rare ${n}`, delaySeconds: 0 })),
  ]);
  if (expired) await sql`update jobs set reserved_at = 1000 + id`.execute(queue.connections!.get());
  // Statistics that know the rows: without them the plan of the read depends on their state, and the test would prove something only some of the time.
  await sql`analyze table jobs`.execute(queue.connections!.get());
}

/**
 * A driver on `db` whose claim stops after its write, still inside its transaction, until `release` resolves: it holds what it locked meanwhile. `seen`, if given,
 * collects the text of every statement the claim ran, in order.
 */
function heldAtWrite(db: Connection<any>, clock: QueueUnderTest['clock'], seen?: string[]) {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const driver = new DatabaseQueueDriver(
    {
      db: watched(db, {
        after: async (text) => {
          seen?.push(text);
          if (!claimUpdate.test(text)) return;
          holding.resolve();
          await release.promise;
        },
      }),
      driver: 'mysql',
    },
    { retryAfterSeconds: 90, clock },
  );

  return {
    driver,
    release,
    held: (claim: Promise<unknown>) =>
      Promise.race([
        holding.promise,
        claim.then(() => {
          throw new Error('the claim ended without holding a job');
        }),
      ]),
  };
}

describe.runIf(MYSQL)('the database queue on MySQL', () => {
  it('hands every job to exactly one of several workers on connections of their own, and counts the attempt once', async () => {
    await withQueue(async ({ driver, target, connections, clock }) => {
      const jobs = 48;

      await driver.pushMany!(
        Array.from({ length: jobs }, (_, n) => ({
          queue: n % 3 === 0 ? 'mail' : 'default',
          payload: `job ${n}`,
          delaySeconds: 0,
        })),
      );
      const workers = Array.from({ length: 6 }, (_, n) => {
        const own = databaseConnections(connectionOptions(target, 3));

        return { own, queue: openDriver(target, own, { clock }).driver, any: n % 2 === 0 };
      });

      try {
        const claimed = await Promise.all(
          workers.map(async ({ queue, any }) => {
            const mine: ReservedJob[] = [];

            // `reserveAny` and `reserve` race on the same rows: a claim that finds nothing while a job waits is a defect, so a worker stops only when two rounds in a row find none.
            for (let idle = 0; idle < 2;) {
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
        const { rows } = await sql<{
          n: number | string;
          reserved: number | string;
        }>`select count(*) as n, sum(attempts) as reserved from jobs where reserved_at is not null and attempts = 1`.execute(
          connections!.get(),
        );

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
      const { rows } = await sql<{
        attempts: number;
        reserved_at: number | string | null;
        payload: string;
      }>`select attempts, reserved_at, payload from jobs`.execute(connections!.get());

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

      const { rows } = await sql<{
        id: number;
        attempts: number;
        reserved_at: unknown;
      }>`select id, attempts, reserved_at from jobs order by id`.execute(connections!.get());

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
          const { rows } = await sql<{
            lock_mode: string;
          }>`select lock_mode as lock_mode from performance_schema.data_locks where object_schema = database() and object_name = 'jobs' and lock_type = 'RECORD'`.execute(
            connections!.get(),
          );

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
          await other
            .get<any>()
            .transaction()
            .execute(async (trx: Connection<any>) => {
              await sql`set session innodb_lock_wait_timeout = 1`.execute(trx);
              await new DatabaseQueueDriver(
                { db: trx, driver: 'mysql', inTransaction: () => true },
                { retryAfterSeconds: 90, clock: early },
              ).push('default', 'early', 0);
            });
          const { rows } = await sql<{
            payload: string;
            reserved_at: unknown;
          }>`select payload, reserved_at from jobs order by payload`.execute(other.get());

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

  for (const expired of [false, true]) {
    it(`a second reserveAny finds a job while the first claim holds its row, with ${expired ? 'every job expired' : 'every job due'}: a claim locks only the job it takes`, async () => {
      await withQueue(async ({ target, connections, driver, clock }) => {
        // Statistics that know the rows: without them the plan of the read depends on their state, and the test would prove something only some of the time.
        await driver.pushMany!(
          Array.from({ length: 100 }, (_, n) => ({
            queue: n % 2 === 0 ? 'default' : 'mail',
            payload: `job ${n}`,
            delaySeconds: 0,
          })),
        );
        if (expired) await sql`update jobs set reserved_at = 1000 + id`.execute(connections!.get());
        await sql`analyze table jobs`.execute(connections!.get());
        const holding = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const own = databaseConnections(connectionOptions(target, 2));

        try {
          const first = new DatabaseQueueDriver(
            {
              db: watched(connections!.get(), {
                after: async (text) => {
                  if (!claimUpdate.test(text)) return;
                  holding.resolve();
                  await release.promise;
                },
              }),
              driver: 'mysql',
            },
            { retryAfterSeconds: 90, clock },
          );
          const second = new DatabaseQueueDriver({ db: own.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });
          const claim = first.reserveAny();

          try {
            await holding.promise;
            const { rows } =
              await sql`select 1 from performance_schema.data_locks where object_schema = database() and object_name = 'jobs' and index_name = 'PRIMARY' and lock_type = 'RECORD'`.execute(
                connections!.get(),
              );
            const other = await second.reserveAny();

            expect(rows.length, 'the open claim holds one row of the primary key').toBe(1);
            expect(other, 'the second claim found a job').toBeDefined();
            release.resolve();
            expect(other!.id).not.toBe((await claim)!.id);
          } finally {
            release.resolve();
          }
        } finally {
          await own.destroy();
        }
      });
    }, 30_000);
  }

  for (const expired of [false, true]) {
    it(`a second reserve of a small queue finds a job while the first claim holds its row, with ${expired ? 'every job expired' : 'every job due'}: a claim of a named queue locks only the job it takes`, async () => {
      await withQueue(async (queue) => {
        const { target, connections, clock } = queue;

        await behindBulk(queue, expired);
        const rare = await idsOf(connections!.get(), 'rare');
        const own = databaseConnections(connectionOptions(target, 2));

        try {
          const first = heldAtWrite(connections!.get(), clock);
          const second = new DatabaseQueueDriver({ db: own.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });
          const claim = first.driver.reserve(['rare']);

          try {
            await first.held(claim);
            const locks = await primaryLocks(connections!.get());
            const other = await second.reserve(['rare']);

            expect(locks, 'the open claim holds one row of the primary key').toBe(1);
            expect(other, 'the second claim found a job').toBeDefined();
            first.release.resolve();
            expect([(await claim)!.id, other!.id], 'the lowest id of the queue, then the next').toEqual([rare[0], rare[1]]);
          } finally {
            first.release.resolve();
          }
        } finally {
          await own.destroy();
        }
      });
    }, 30_000);
  }

  it('with its picks lost to jobs other workers hold, a claim of a small queue still takes a free one and locks only that one', async () => {
    await withQueue(async (queue) => {
      const { target, connections, clock } = queue;

      await behindBulk(queue);
      const rare = await idsOf(connections!.get(), 'rare');
      const lowest = rare.slice(0, PICK_ATTEMPTS + 1).map(Number);
      const holder = databaseConnections(connectionOptions(target, 2));
      const third = databaseConnections(connectionOptions(target, 2));
      const locked = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      // Other workers hold one job more than a claim picks, so its picks run out and it falls back on the locking reads.
      const holding = holder
        .get<any>()
        .transaction()
        .execute(async (trx: Connection<any>) => {
          await sql`select id from jobs where id in (${sql.join(lowest)}) for update`.execute(trx);
          locked.resolve();
          await gate.promise;
        });

      try {
        expect(lowest).toHaveLength(PICK_ATTEMPTS + 1);
        await Promise.race([locked.promise, holding]);
        const claimer = heldAtWrite(connections!.get(), clock);
        const claim = claimer.driver.reserve(['rare']);

        try {
          await claimer.held(claim);
          const locks = await primaryLocks(connections!.get());
          const other = await new DatabaseQueueDriver(
            { db: third.get(), driver: 'mysql' },
            { retryAfterSeconds: 90, clock },
          ).reserve(['rare']);

          expect(locks, "the holder's five rows and the one the claim took").toBe(PICK_ATTEMPTS + 2);
          expect(other, 'a third claim found a job').toBeDefined();
          claimer.release.resolve();
          const taken = await claim;

          // The locking reads walk the queue's index in order, where its jobs that became due together follow their ids.
          expect([taken!.id, other!.id], 'the first free jobs of the queue').toEqual([rare[5], rare[6]]);
        } finally {
          claimer.release.resolve();
        }
      } finally {
        gate.resolve();
        await holding;
        await holder.destroy();
        await third.destroy();
      }
    });
  }, 30_000);

  it('takes the job of its queue that another worker locked and let go without taking it', async () => {
    await withQueue(async ({ target, connections, driver, clock }) => {
      await driver.push('q', 'only job', 0);
      const other = databaseConnections(connectionOptions(target, 2));
      const locked = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      // Another worker holds the row locked, and ends without taking it.
      const holding = connections!
        .get<any>()
        .transaction()
        .execute(async (trx: Connection<any>) => {
          await sql`select id from jobs for update`.execute(trx);
          locked.resolve();
          await gate.promise;
        });

      try {
        await Promise.race([locked.promise, holding]);
        let letGo = false;
        const claimer = new DatabaseQueueDriver(
          {
            db: watched(other.get(), {
              // The lock by id found the row held: the other worker lets go before this claim reads again.
              after: async (text) => {
                if (letGo || !lockPicked.test(text)) return;
                letGo = true;
                gate.resolve();
                await holding;
              },
            }),
            driver: 'mysql',
          },
          { retryAfterSeconds: 90, clock },
        );

        expect((await claimer.reserve(['q']))?.payload).toBe('only job');
      } finally {
        gate.resolve();
        await holding;
        await other.destroy();
      }
    });
  }, 30_000);

  it('picks again without a job another worker holds, by id: the next job of the queue, not the one that became due first', async () => {
    await withQueue(async (queue) => {
      const { driver, clock } = queue;

      clock.freeze();
      await driver.push('q', 'held 1', 0);
      await driver.push('q', 'j2 late', 5);
      await driver.push('q', 'j3 early', 1);
      clock.travel({ seconds: 10 });
      await whileHeld(queue, async () => {
        expect((await driver.reserve(['q']))?.payload).toBe('j2 late');
      });
    });
  }, 30_000);

  it('takes an expired claim first once its picks ran out, then the job that became due first', async () => {
    await withQueue(async (queue) => {
      const { driver, clock, connections } = queue;

      clock.freeze();
      for (let n = 1; n <= PICK_ATTEMPTS; n += 1) await driver.push('q', `held ${n}`, 0);
      await driver.push('q', 'j5 late', 5);
      await driver.push('q', 'j6 early', 1);
      await driver.push('q', 'j7 expired', 0);
      await sql`update jobs set reserved_at = 1000 where payload = 'j7 expired'`.execute(connections!.get());
      clock.travel({ seconds: 10 });
      await whileHeld(queue, async () => {
        const taken: (string | undefined)[] = [];

        for (let n = 0; n < 3; n += 1) taken.push((await driver.reserve(['q']))?.payload);
        expect(taken).toEqual(['j7 expired', 'j6 early', 'j5 late']);
      });
    });
  }, 30_000);

  describe('reserveAny that leaves queues out', () => {
    /** A driver on a connection that records every `select` it runs; call it before the first push. */
    async function recording(queue: MysqlQueue & { target: MysqlTarget }) {
      const reads: string[] = [];
      const driver = new DatabaseQueueDriver(
        {
          db: watched(queue.connections!.get(), {
            after: async (text) => {
              if (text.startsWith('select')) reads.push(text);
            },
          }),
          driver: 'mysql',
        },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      // A first claim on the empty table runs the driver's one-time checks of the table; what they read is not what the tests look at.
      await driver.reserveAny(['paused']);
      reads.length = 0;

      return { driver, reads };
    }

    // The two picks of `reserveAny` with `except`, as the driver's statements read: a plain read, no placeholder where a lock would stand.
    const expiredPick = /^select id from jobs where reserved_at <= .* limit 1$/s;
    const duePick = /^select id from jobs where reserved_at is null and available_at <= .* limit 1$/s;

    it('takes an expired claim first, then the job that became due first, then the lowest id, and never a job of a queue it leaves out', async () => {
      await withQueue(async ({ driver, clock, connections }) => {
        clock.freeze();
        await driver.push('paused', 'paused expired', 0);
        await driver.push('paused', 'paused due', 0);
        await driver.push('a', 'j3 late', 5);
        await driver.push('b', 'j4 early', 1);
        await driver.push('a', 'j5 early too', 1);
        await driver.push('b', 'j6 expired', 0);
        await sql`update jobs set reserved_at = 1000 where payload in ('paused expired', 'j6 expired')`.execute(
          connections!.get(),
        );
        clock.travel({ seconds: 10 });
        const taken: (string | undefined)[] = [];

        for (let n = 0; n < 5; n += 1) taken.push((await driver.reserveAny!(['paused']))?.payload);
        expect(taken).toEqual(['j6 expired', 'j4 early', 'j5 early too', 'j3 late', undefined]);
        expect((await driver.counts!('paused')).reserved, 'the left-out queue was not touched').toBe(1);
      });
    }, 30_000);

    it('reads no row of a queue it leaves out with a lock: two picks without a lock, and a lock only on the row of the pick, by its id', async () => {
      await withQueue(async (queue) => {
        const { driver, reads } = await recording(queue);

        await queue.driver.pushMany!([
          ...Array.from({ length: 100 }, (_, n) => ({ queue: 'paused', payload: `paused ${n}`, delaySeconds: 0 })),
          { queue: 'live', payload: 'live', delaySeconds: 0 },
        ]);
        await sql`analyze table jobs`.execute(queue.connections!.get());

        expect((await driver.reserveAny(['paused']))?.payload).toBe('live');
        expect(reads, 'the expired pick, the due pick, the lock by id').toHaveLength(3);
        expect(reads[0], 'the expired pick').toMatch(expiredPick);
        expect(reads[1], 'the due pick').toMatch(duePick);
        expect(reads[2], 'the lock by the id of the pick').toMatch(lockPicked);
        for (const pick of reads.slice(0, 2)) expect(pick, 'no lock on a pick').not.toMatch(/for (update|share)/);
      });
    }, 30_000);

    it('finds nothing when only jobs of the queues it leaves out wait, and locks no row to find out', async () => {
      await withQueue(async (queue) => {
        const { driver, reads } = await recording(queue);

        await queue.driver.pushMany!(
          Array.from({ length: 100 }, (_, n) => ({ queue: 'paused', payload: `paused ${n}`, delaySeconds: 0 })),
        );
        await sql`analyze table jobs`.execute(queue.connections!.get());

        expect(await driver.reserveAny(['paused'])).toBeUndefined();
        expect(reads, 'the expired pick and the due pick').toHaveLength(2);
        expect(reads[0]).toMatch(expiredPick);
        expect(reads[1]).toMatch(duePick);
      });
    }, 30_000);

    it('picks again without a job another worker holds: the next job in order, after a lock by id that found the first pick held', async () => {
      await withQueue(async (queue) => {
        const { clock } = queue;
        const { driver, reads } = await recording(queue);

        clock.freeze();
        await queue.driver.push('paused', 'paused free', 0);
        await queue.driver.push('q', 'held 1', 0);
        await queue.driver.push('q', 'j3 late', 5);
        await queue.driver.push('q', 'j4 early', 1);
        clock.travel({ seconds: 10 });
        await whileHeld(queue, async () => {
          expect((await driver.reserveAny(['paused']))?.payload).toBe('j4 early');
        });
        expect(
          reads.filter((text) => lockPicked.test(text)),
          'the lock of the held job, then of the next',
        ).toHaveLength(2);
      });
    }, 30_000);

    it('takes the first job it can lock once its picks ran out: an expired claim before a due job', async () => {
      await withQueue(async (queue) => {
        const { clock, connections } = queue;
        const { driver, reads } = await recording(queue);

        clock.freeze();
        for (let n = 1; n <= PICK_ATTEMPTS; n += 1) await queue.driver.push('q', `held ${n}`, 0);
        await queue.driver.push('paused', 'paused', 0);
        await queue.driver.push('q', 'j6 due', 0);
        await queue.driver.push('q', 'j7 expired', 0);
        await sql`update jobs set reserved_at = 1000 where payload like 'held%'`.execute(connections!.get());
        await sql`update jobs set reserved_at = 2000 where payload = 'j7 expired'`.execute(connections!.get());
        clock.travel({ seconds: 10 });
        await whileHeld(queue, async () => {
          // The four picks go to the expired claims that are held; then the locking reads see the free expired claim first, not the due job.
          expect((await driver.reserveAny(['paused']))?.payload).toBe('j7 expired');
          expect(reads.filter((text) => lockPicked.test(text))).toHaveLength(PICK_ATTEMPTS);
          expect((await driver.reserveAny(['paused']))?.payload).toBe('j6 due');
          expect(await driver.reserveAny(['paused'])).toBeUndefined();
        });
      });
    }, 30_000);
  });

  // Each claim starts after the claims before it have written their rows and still hold them. They do not race, because InnoDB keeps the lock of a skip-locked
  // index read on the index entry of a job it skipped: a claim that has locked its row but not written it yet would wait for the fallback read of a claim that
  // the test holds open, and neither could go on.
  it('holds a different row in each of several claims that are open at once: they do not wait for each other (skip locked)', async () => {
    await withQueue(async ({ target, driver, clock, connections: queue }) => {
      const workers = 5;

      await driver.pushMany!(
        Array.from({ length: workers }, (_, n) => ({ queue: 'default', payload: `job ${n}`, delaySeconds: 0 })),
      );
      const own = Array.from({ length: workers }, () => databaseConnections(connectionOptions(target, 2)));
      const seen = own.map((): string[] => []);
      const releases: Array<PromiseWithResolvers<void>> = [];
      const claims: Array<Promise<unknown>> = [];

      expect(PICK_ATTEMPTS, 'the last claim loses every pick and falls back').toBe(workers - 1);
      try {
        for (let worker = 0; worker < workers; worker += 1) {
          const claimer = heldAtWrite(own[worker]!.get(), clock, seen[worker]);
          const claim = claimer.driver.reserve(['default']);
          let timer: ReturnType<typeof setTimeout> | undefined;

          releases.push(claimer.release);
          claims.push(claim);
          // Not a measurement: a claim that waits for a lock of an earlier one would otherwise stay silent until the lock wait of the server ends the test.
          await Promise.race([
            claimer.held(claim),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`claim ${worker} did not hold a row: it waits for a lock of an earlier claim`)),
                15_000,
              );
            }),
          ]).finally(() => clearTimeout(timer));
        }

        expect(await primaryLocks(queue!.get()), 'each open claim holds exactly one row of the primary key').toBe(workers);
        for (let worker = 0; worker < workers; worker += 1) {
          const locksById = seen[worker]!.filter((text) => lockPicked.test(text)).length;

          // A claim that lost k picks locked k rows by id that others held, then its own; the last one lost every pick and read the queue instead.
          if (worker < PICK_ATTEMPTS) expect(locksById, `claim ${worker}: ${worker} lost picks, then the win`).toBe(worker + 1);
          else {
            expect(locksById, 'the last claim: every pick lost').toBe(PICK_ATTEMPTS);
            expect(
              seen[worker]!.some((text) => lockedQueueRead.test(text)),
              'the last claim falls back to a locking read of the queue',
            ).toBe(true);
          }
        }

        for (const release of releases) release.resolve();
        const jobs = (await Promise.all(claims)) as Array<{ id: unknown; attempts: number } | undefined>;

        expect(new Set(jobs.map((job) => job?.id)).size, 'a different job in each claim').toBe(workers);
        expect(jobs.every((job) => job?.attempts === 1)).toBe(true);
      } finally {
        for (const release of releases) release.resolve();
        await Promise.allSettled(claims);
        for (const connections of own) await connections.destroy();
      }
    });
  }, 60_000);

  it('fails the write of a claim with 1205 while the transaction of the app that skipped its job in a locking read is open, and loses no job', async () => {
    await withQueue(async ({ target, driver, clock, connections }) => {
      await driver.push('default', 'only job', 0);
      const own = databaseConnections(connectionOptions(target, 2));
      const locked = Promise.withResolvers<void>();
      const write = Promise.withResolvers<void>();
      let paused = false;

      try {
        // A claim on a transaction this test opens (at READ COMMITTED, the one a claim joins), which waits two seconds for a lock at most on its connection.
        const claim = own
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            await sql`set session innodb_lock_wait_timeout = 2`.execute(trx);

            return new DatabaseQueueDriver(
              {
                db: watched(trx, {
                  // The claim has locked its job by id and has not written it yet: the app's claim runs now.
                  after: async (text) => {
                    if (paused || !lockPicked.test(text)) return;
                    paused = true;
                    locked.resolve();
                    await write.promise;
                  },
                }),
                driver: 'mysql',
                inTransaction: () => true,
                isolationLevel: () => 'read committed',
              },
              { retryAfterSeconds: 90, clock },
            ).reserve(['default']);
          });
        const failure = claim.then(
          () => undefined,
          (error: unknown) => error,
        );

        await Promise.race([locked.promise, claim]);
        await connections!
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            // Longer than the wait of the claim above, and short enough that a read that waited for the held job fails with 1205 instead of the test timing out.
            await sql`set session innodb_lock_wait_timeout = 5`.execute(trx);
            // The job is held by the other claim: the picks and the locking read skip it, and the locking read keeps the index entry of the job it skipped locked.
            expect(
              await (driver as DatabaseQueueDriver).using(trx).reserve(['default']),
              'the held job is skipped',
            ).toBeUndefined();
            write.resolve();
            expect(await failure, 'the write waits for the transaction of the app, which is still open').toMatchObject({
              errno: 1205,
            });
          });
        // The transaction of the app has ended: the job is free again, and the next claim writes without waiting.
        const next = new DatabaseQueueDriver({ db: own.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });

        expect((await next.reserve(['default']))?.payload).toBe('only job');
      } finally {
        write.resolve();
        await own.destroy();
      }
    });
  }, 30_000);

  it('claims by the unique index on id of a jobs table that has no primary key: reserve of a queue and reserveAny with except, plain and through a transaction of the app', async () => {
    await withQueue(async ({ connections, driver, clock }) => {
      const db = connections!.get<any>();

      await sql`alter table jobs drop primary key, add unique key jobs_id_unique (id)`.execute(db);
      for (const payload of ['a', 'b', 'c', 'd']) await driver.push('q', payload, 0);
      const database = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });

      expect((await database.reserve(['q']))?.payload, 'reserve of a queue').toBe('a');
      expect((await database.reserveAny(['other']))?.payload, 'reserveAny with except').toBe('b');
      await db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (trx: Connection<any>) => {
          expect((await database.using(trx).reserve(['q']))?.payload, 'reserve of a queue in a transaction').toBe('c');
          expect((await database.using(trx).reserveAny(['other']))?.payload, 'reserveAny with except in a transaction').toBe('d');
        });
    });
  });

  describe('inside a transaction of the app', () => {
    it('claims through it and without a transaction of its own: a rollback gives the job back, a commit keeps the claim', async () => {
      await withQueue(async ({ driver, connections }) => {
        const db = connections!.get<any>();
        const database = driver as DatabaseQueueDriver;

        await driver.push('default', 'a', 0);
        await db
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            expect((await database.using(trx).reserve(['default']))?.payload).toBe('a');
            expect(await database.using(trx).reserve(['default'])).toBeUndefined();
            throw new Error('rollback');
          })
          .catch(() => {});
        expect((await driver.counts!('default')).reserved).toBe(0);
        const claimed = await db
          .transaction()
          .setIsolationLevel('read committed')
          .execute((trx: Connection<any>) => database.using(trx).reserveAny());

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
        const database = new DatabaseQueueDriver(
          { db: failing, driver: 'mysql', inTransaction: () => true, isolationLevel: () => 'read committed' },
          { retryAfterSeconds: 90 },
        );

        await expect(database.reserve(['default'])).rejects.toMatchObject({ errno: 1213 });
        expect(tried).toBe(1);
      });
    });

    it('does not repeat release, extend, ack or the recording of a failed job there either, and not a hand-off with a plain connection', async () => {
      await withQueue(async ({ driver, connections }) => {
        for (const payload of ['r', 'e', 'a', 'h']) await driver.push('default', payload, 0);
        const [r, e, a, h] = [
          (await driver.reserve(['default']))!,
          (await driver.reserve(['default']))!,
          (await driver.reserve(['default']))!,
          (await driver.reserve(['default']))!,
        ];
        const once = async (
          match: RegExp,
          run: (database: DatabaseQueueDriver, store: DatabaseFailedJobStore) => Promise<unknown>,
          joined = true,
        ) => {
          let tried = 0;
          const db = watched(connections!.get(), { fail: (text) => (match.test(text) && ++tried > 0 ? deadlock() : undefined) });
          const connection = { db, driver: 'mysql' as const, ...(joined ? { inTransaction: () => true } : {}) };

          await expect(
            run(new DatabaseQueueDriver(connection, { retryAfterSeconds: 90 }), new DatabaseFailedJobStore(connection)),
          ).rejects.toMatchObject({ errno: 1213 });
          expect(tried, String(match)).toBe(1);
        };

        await once(/^update jobs set reserved_at = null/, (database) => database.release(r, 0));
        await once(/^update jobs set reserved_at = \?\s+where id/, (database) => database.extend(e));
        await once(/^delete from jobs where id = /, (database) => database.ack(a));
        await once(/^delete from jobs where id = /, (database) => database.fail(a));
        await once(/^insert into failed_jobs/, (_database, store) =>
          store.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 }),
        );
        // The hand-off is one transaction of the driver's own on a plain connection: its delete is no statement of its own, so a victim is not repeated.
        await once(
          /^delete from jobs where id = /,
          (database) => database.ack(h, [{ queue: 'default', payload: 'x', delaySeconds: 0 }]),
          false,
        );
        expect((await driver.counts!('default')).reserved).toBe(4);
      });
    });

    it.each([
      ['reserve', 'select id from jobs where queue = ', (database: DatabaseQueueDriver) => database.reserve(['q'])],
      [
        'reserveAny with except',
        'select id from jobs where reserved_at is null and available_at <= ',
        (database: DatabaseQueueDriver) => database.reserveAny(['other']),
      ],
    ] as const)(
      "%s: a lost pick whose job another worker took and committed since leaves no lock on it at READ COMMITTED: that worker's ack completes while the transaction of the app is open",
      async (_name, pick, claim) => {
        await withQueue(async ({ target, connections, driver, clock }) => {
          await driver.push('q', 'first', 0);
          await driver.push('q', 'second', 0);
          const own = databaseConnections(connectionOptions(target, 2));

          try {
            const worker = new DatabaseQueueDriver({ db: own.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });
            let taken: ReservedJob | undefined;

            await connections!
              .get<any>()
              .transaction()
              .setIsolationLevel('read committed')
              .execute(async (trx: Connection<any>) => {
                // The worker takes the job the claim picked, in its own transaction, once the pick has read it and before the claim locks it.
                const claiming = watched(trx, {
                  after: async (text) => {
                    if (taken !== undefined || !text.startsWith(pick)) return;
                    taken = await worker.reserve(['q']);
                  },
                });
                const claimed = await claim(
                  new DatabaseQueueDriver(
                    { db: claiming, driver: 'mysql', inTransaction: () => true, isolationLevel: () => 'read committed' },
                    { retryAfterSeconds: 90, clock },
                  ),
                );

                expect(taken?.payload, 'the worker took the job the claim had picked').toBe('first');
                expect(claimed?.payload, 'the claim goes on to the next job').toBe('second');
                expect(await primaryLocks(connections!.get()), 'the open transaction holds only the job it took').toBe(1);
                await own
                  .get<any>()
                  .transaction()
                  .execute(async (other: Connection<any>) => {
                    await sql`set session innodb_lock_wait_timeout = 2`.execute(other);
                    await new DatabaseQueueDriver(
                      { db: other, driver: 'mysql', inTransaction: () => true },
                      { retryAfterSeconds: 90, clock },
                    ).ack(taken!);
                  });
              });
            expect(await driver.size('q'), 'the acknowledged job is gone, the claimed one is kept').toBe(1);
          } finally {
            await own.destroy();
          }
        });
      },
      30_000,
    );

    it("takes a job committed after the first read of the app's transaction, which begun at READ COMMITTED sees it: a pick that finds a job claims it by its id", async () => {
      await withQueue(async ({ connections, driver }) => {
        await connections!
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            // The first read of the transaction.
            await sql`select count(*) from jobs`.execute(trx);
            await driver.push('q', 'late', 0);
            expect((await (driver as DatabaseQueueDriver).using(trx).reserve(['q']))?.payload).toBe('late');
          });
      });
    });

    it('takes a job committed after the first read with reserveAny that leaves a queue out', async () => {
      await withQueue(async ({ connections, driver, clock }) => {
        const claimer = new DatabaseQueueDriver({ db: connections!.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });

        await connections!
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            await sql`select count(*) from jobs`.execute(trx);
            await driver.push('paused', 'late paused', 0);
            await driver.push('q', 'late', 0);
            expect((await claimer.using(trx).reserveAny(['paused']))?.payload).toBe('late');
          });
      });
    }, 30_000);

    it.each([
      // reserve: the pick. reserveAny with except: the expired claims, then the due jobs, both plain reads.
      ['reserve', 1, (database: DatabaseQueueDriver) => database.reserve(['q'])],
      ['reserveAny with except', 2, (database: DatabaseQueueDriver) => database.reserveAny(['other'])],
    ] as const)('%s: a pick that finds nothing answers undefined and sends only the pick', async (_name, picks, claim) => {
      await withQueue(async ({ connections, driver, clock }) => {
        await driver.push('q', 'only', 0);
        await driver.push('other', 'left out', 0);
        const texts: string[] = [];
        const database = new DatabaseQueueDriver({ db: connections!.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });

        // The one job is taken first, so that the claim under test finds none.
        expect(await claim(database)).toBeDefined();
        await connections!
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => {
            expect(await claim(database.using(watched(trx, { fail: (text) => (texts.push(text), undefined) })))).toBeUndefined();
          });
        expect(
          texts.filter((text) => /\bjobs\b/.test(text)),
          'the statements on jobs: the picks, no locking read',
        ).toHaveLength(picks);
      });
    });
  });

  describe('a claim inside a transaction that was not begun at READ COMMITTED', () => {
    const claims = [
      ['reserve', (database: DatabaseQueueDriver) => database.reserve(['q'])],
      ['reserveAny', (database: DatabaseQueueDriver) => database.reserveAny()],
    ] as const;
    const mysqlInternal = { tableHasColumn, ambientConnectionKey, ambientTransactionIsolation };
    /** A transaction of the queue's connection that claims at `level` and with which handle, and what the driver sent. */
    const attempt = async (
      queue: MysqlQueue,
      how: 'trx' | 'ambient' | 'bare',
      asked: 'read committed' | 'repeatable read' | 'serializable' | 'none',
      claim: (database: DatabaseQueueDriver) => Promise<ReservedJob | undefined>,
    ) => {
      const level = asked === 'none' ? undefined : asked;
      const { connections, clock } = queue;
      const texts: string[] = [];
      const record = { fail: (text: string) => (texts.push(text), undefined) };
      const db = watched(connections!.get(), record);
      const connection = { ...databaseQueueConnection(connections!, 'default', 'mysql', mysqlInternal), db };
      const database = new DatabaseQueueDriver(connection, { retryAfterSeconds: 90, clock });

      const options = level === undefined ? {} : { isolationLevel: level };
      const outcome = await (
        how === 'ambient'
          ? connections!.transaction(() => claim(database), options)
          : how === 'trx'
            ? (level === undefined
                ? connections!.get<any>().transaction()
                : connections!.get<any>().transaction().setIsolationLevel(level)
              ).execute((trx: Connection<any>) => claim(database.using(watched(trx, record))))
            : // A connection the app hands over by hand: it says nothing of its level.
              connections!.transaction(
                () =>
                  claim(
                    new DatabaseQueueDriver(
                      { db, driver: 'mysql', inTransaction: () => connections!.inTransaction() },
                      { retryAfterSeconds: 90, clock },
                    ),
                  ),
                { isolationLevel: 'read committed' },
              )
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );

      return { outcome, statements: texts };
    };

    for (const [name, claim] of claims) {
      it.each([
        ['trx', 'none'],
        ['trx', 'repeatable read'],
        ['trx', 'serializable'],
        ['ambient', 'none'],
        ['ambient', 'repeatable read'],
        ['bare', 'read committed'],
      ] as const)(
        `${name} through ${'%s'} at %s: is refused with a QueueError before a statement is sent, and the job stays unreserved`,
        async (how, level) => {
          await withQueue(async (queue) => {
            await queue.driver.push('q', 'a', 0);
            const { outcome, statements } = await attempt(queue, how, level, claim);

            expect('error' in outcome ? outcome.error : undefined).toBeInstanceOf(QueueError);
            expect('error' in outcome ? (outcome.error as Error).message : '').toBe(CLAIM_ISOLATION);
            expect(statements, 'statements sent after the transaction began').toEqual([]);
            expect((await queue.driver.counts!('q')).reserved).toBe(0);
          });
        },
      );
    }

    for (const [name, claim] of claims) {
      it.each([
        ['trx', 'read committed'],
        ['ambient', 'read committed'],
      ] as const)(`${name} through ${'%s'} at %s: claims the job`, async (how, level) => {
        await withQueue(async (queue) => {
          await queue.driver.push('q', 'a', 0);
          const { outcome } = await attempt(queue, how, level, claim);

          expect('value' in outcome ? outcome.value?.payload : outcome).toBe('a');
          expect((await queue.driver.counts!('q')).reserved).toBe(1);
        });
      });
    }

    it('claims inside a nested transaction() of an outer one at READ COMMITTED (a savepoint keeps the level of the outermost)', async () => {
      await withQueue(async ({ connections, clock, driver }) => {
        await driver.push('q', 'a', 0);
        const database = new DatabaseQueueDriver(databaseQueueConnection(connections!, 'default', 'mysql', mysqlInternal), {
          retryAfterSeconds: 90,
          clock,
        });
        const job = await connections!.transaction(() => connections!.transaction(() => database.reserve(['q'])), {
          isolationLevel: 'read committed',
        });

        expect(job?.payload).toBe('a');
      });
    });

    it("under isolate() (a test's transaction) answers the level the app asked for: READ COMMITTED claims, no level is refused", async () => {
      await withQueue(async ({ connections, clock, driver }) => {
        await driver.push('q', 'a', 0);
        const database = new DatabaseQueueDriver(databaseQueueConnection(connections!, 'default', 'mysql', mysqlInternal), {
          retryAfterSeconds: 90,
          clock,
        });
        const isolated = await connections!.isolate();

        try {
          await expect(connections!.transaction(() => database.reserve(['q']))).rejects.toThrow(CLAIM_ISOLATION);
          const job = await connections!.transaction(() => database.reserve(['q']), { isolationLevel: 'read committed' });

          expect(job?.payload).toBe('a');
        } finally {
          await isolated.rollback();
        }
      });
    });

    it('refuses a driver that does not know it is inside the transaction of the app: its own transaction would be a savepoint, at the level of the app', async () => {
      await withQueue(async ({ connections, clock, driver }) => {
        await driver.push('q', 'a', 0);
        const texts: string[] = [];
        const database = new DatabaseQueueDriver(
          { db: watched(connections!.get(), { fail: (text) => (texts.push(text), undefined) }), driver: 'mysql' },
          { retryAfterSeconds: 90, clock },
        );

        await expect(connections!.transaction(() => database.reserve(['q']))).rejects.toThrow(CLAIM_ISOLATION);
        expect(
          texts.filter((text) => /\bjobs\b/.test(text)),
          'statements on jobs',
        ).toEqual([]);
        expect((await driver.counts!('q')).reserved).toBe(0);
        // Outside a transaction the same driver claims in one of its own.
        expect((await database.reserve(['q']))?.payload).toBe('a');
      });
    });

    it('passes on the rejection of the reader once the transaction has ended: neither a refusal nor undefined', async () => {
      await withQueue(async ({ connections, clock }) => {
        const database = new DatabaseQueueDriver({ db: connections!.get(), driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        const ended = await connections!
          .get<any>()
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx: Connection<any>) => trx);
        const outcome = await database
          .using(ended)
          .reserve(['q'])
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );

        expect('error' in outcome, 'the claim rejects').toBe(true);
        expect('error' in outcome ? outcome.error : undefined).toBeInstanceOf(Error);
        expect('error' in outcome ? (outcome.error as Error).message : '').not.toBe(CLAIM_ISOLATION);
      });
    });

    it('does not remember a level: on a pool of one connection a transaction without a level that follows one at READ COMMITTED is refused', async () => {
      await withQueue(async ({ target, clock }) => {
        const single = databaseConnections(connectionOptions(target, 1));

        try {
          const database = new DatabaseQueueDriver(databaseQueueConnection(single, 'default', 'mysql', mysqlInternal), {
            retryAfterSeconds: 90,
            clock,
          });

          await database.push('q', 'a', 0);
          await database.push('q', 'b', 0);
          expect((await single.transaction(() => database.reserve(['q']), { isolationLevel: 'read committed' }))?.payload).toBe(
            'a',
          );
          await expect(single.transaction(() => database.reserve(['q']))).rejects.toThrow(CLAIM_ISOLATION);
          expect(await database.size('q')).toBe(2);
        } finally {
          await single.destroy();
        }
      });
    }, 20_000);
  });

  describe('when InnoDB makes a statement or a claim a deadlock victim', () => {
    const failing = (db: Connection<any>, match: RegExp, count: number, error: () => Error = deadlock) => {
      let tried = 0;

      return {
        db: watched(db, { fail: (text) => (match.test(text) && tried++ < count ? error() : undefined) }),
        tried: () => tried,
      };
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
        const byQueue = await new DatabaseQueueDriver(
          { db: again.db, driver: 'mysql' },
          { retryAfterSeconds: 90, clock },
        ).reserve(['default']);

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

        await expect(
          new DatabaseQueueDriver({ db: always.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).reserve(['default']),
        ).rejects.toMatchObject({ errno: 1213 });
        expect(always.tried()).toBe(DEADLOCK_ATTEMPTS);
        // Nothing of the failed claims stayed: the job is still waiting, unclaimed.
        expect((await driver.counts!('default')).ready).toBe(1);
      });
    });

    it('does not repeat a claim for a lock wait timeout (1205), nor for a 1213 without its SQLSTATE', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'a', 0);
        for (const error of [
          () => Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, sqlState: 'HY000' }),
          () => Object.assign(new Error('Deadlock'), { errno: 1213 }),
        ]) {
          const run = failing(connections!.get(), claimSelect, 1, error);

          await expect(
            new DatabaseQueueDriver({ db: run.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).reserveAny(),
          ).rejects.toThrow();
          expect(run.tried()).toBe(1);
        }

        expect((await driver.counts!('default')).ready).toBe(1);
      });
    });

    it('repeats release, extend and the delete of an ack after a deadlock, and each answers from the run that applied', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        clock.freeze();
        for (const payload of ['r', 'e', 'a']) await driver.push('default', payload, 0);
        const [r, e, a] = [
          (await driver.reserve(['default']))!,
          (await driver.reserve(['default']))!,
          (await driver.reserve(['default']))!,
        ];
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
        const other = failing(connections!.get(), /^delete from jobs where id = /, 1, () =>
          Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205, sqlState: 'HY000' }),
        );

        await expect(
          new DatabaseQueueDriver({ db: other.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).fail(e),
        ).rejects.toThrow(/Lock wait/);
        expect(other.tried()).toBe(1);
      });
    });

    it('does not repeat a push, a pushMany or the hand-off of an ack: the caller is told, and nothing was queued', async () => {
      await withQueue(async ({ driver, connections, clock }) => {
        await driver.push('default', 'first', 0);
        const job = (await driver.reserve(['default']))!;

        for (const [statement, run] of [
          [/^insert into jobs/, (database: DatabaseQueueDriver) => database.push('default', 'x', 0)],
          [
            /^insert into jobs/,
            (database: DatabaseQueueDriver) => database.pushMany([{ queue: 'default', payload: 'x', delaySeconds: 0 }]),
          ],
          [
            /^insert into jobs/,
            (database: DatabaseQueueDriver) => database.ack(job, [{ queue: 'default', payload: 'x', delaySeconds: 0 }]),
          ],
        ] as const) {
          const attempt = failing(connections!.get(), statement, 100);

          await expect(
            run(new DatabaseQueueDriver({ db: attempt.db, driver: 'mysql' }, { retryAfterSeconds: 90, clock })),
          ).rejects.toMatchObject({ errno: 1213 });
          expect(attempt.tried()).toBe(1);
        }

        // The failed hand-off rolled the delete back: the job is still claimed, and nothing was queued.
        expect(await driver.size('default')).toBe(1);
        expect((await driver.counts!('default')).reserved).toBe(1);
      });
    });
  });

  describe('the failed jobs', () => {
    const failed = (n: number, patch: Partial<FailedJob> = {}): FailedJob => ({
      uuid: `00000000-0000-4000-8000-00000000000${n}`,
      connection: 'database',
      queue: 'default',
      job: 'test.note',
      payload: `{"n":${n}}`,
      exception: `boom ${n}`,
      failedAt: 1_000 + n,
      ...patch,
    });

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
        expect(
          await store.forgetIfUnchanged(failed(1, { exception: 'boom again', failedAt: 2_000, payload: '{"n":"again"}' })),
        ).toBe(true);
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
                new DatabaseFailedJobStore({ db: own.get(), driver: 'mysql' }).record(
                  failed(1, { exception: `worker ${worker} run ${n}`, failedAt: 3_000 + worker * 10 + n }),
                ),
              ),
            ),
          );

          // A deadlock victim that ran out of attempts is told so; nothing else may fail.
          for (const result of settled)
            if (result.status === 'rejected')
              expect(result.reason, String(result.reason)).toMatchObject({ errno: 1213, sqlState: '40001' });
          expect(settled.some((result) => result.status === 'fulfilled')).toBe(true);
          const { rows } = await sql<{
            n: number | string;
            exception: string;
          }>`select count(*) as n, min(exception) as exception from failed_jobs`.execute(connections!.get());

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
            db: watched(connections!.get(), {
              fail: (text) => (text.startsWith('update failed_jobs set') && tried++ < count ? deadlock() : undefined),
            }),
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
      'failed_jobs.payload': (collation: string) =>
        `alter table failed_jobs modify payload longtext not null collate ${collation}`,
      'failed_jobs.exception': (collation: string) =>
        `alter table failed_jobs modify exception longtext not null collate ${collation}`,
    };

    it('are the binary collation the stub migration gives them, so two names that differ in case are two queues', async () => {
      await withQueue(async ({ driver, connections, failed: store }) => {
        const { rows } = await sql<{
          table_name: string;
          column_name: string;
          collation_name: string;
        }>`select table_name as table_name, column_name as column_name, collation_name as collation_name from information_schema.columns
          where table_schema = database() and ((table_name = 'jobs' and column_name = 'queue') or (table_name = 'failed_jobs' and column_name in ('uuid', 'payload', 'exception')))`.execute(
          connections!.get(),
        );

        expect(rows.map((row) => `${row.table_name}.${row.column_name}`).sort()).toEqual([
          'failed_jobs.exception',
          'failed_jobs.payload',
          'failed_jobs.uuid',
          'jobs.queue',
        ]);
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
            const record = () =>
              store.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
            const touched = column.startsWith('jobs') ? () => queue.push('default', 'a', 0) : record;
            const refused = await touched().then(
              () => undefined,
              (error: unknown) => error as Error,
            );
            const [table, name] = column.split('.');

            expect(refused?.message).toContain(
              `[marmeon:D6] The table ${table} has the column ${name} with the collation "${collation}"`,
            );
            expect(refused?.message).toContain('utf8mb4_0900_bin');
            const count = async () =>
              Number(
                (
                  await sql<{
                    n: number | string;
                  }>`select (select count(*) from jobs) + (select count(*) from failed_jobs) as n`.execute(db)
                ).rows[0]!.n,
              );

            expect(await count()).toBe(0);
            // Every method is behind the check, the ones that only look included.
            const calls = column.startsWith('jobs')
              ? [
                  () => queue.size('q'),
                  () => queue.counts!('q'),
                  () => queue.queues(),
                  () => queue.clear!('q'),
                  () => queue.reserve(['q']),
                  () => queue.reserveAny!(),
                  () => queue.pushMany!([{ queue: 'q', payload: 'p', delaySeconds: 0 }]),
                  () => queue.extend!({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }),
                  () => queue.ack({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }),
                  () => queue.release({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }, 0),
                  () => queue.fail({ id: '1', queue: 'q', payload: '', attempts: 1, reservedAt: 0 }),
                ]
              : [
                  () => store.all(),
                  () => store.find('u'),
                  () => store.forget('u'),
                  () => store.flush(),
                  () => store.prune(5),
                  () =>
                    store.forgetIfUnchanged({
                      uuid: 'u',
                      connection: 'c',
                      queue: 'q',
                      job: 'j',
                      payload: 'p',
                      exception: 'e',
                      failedAt: 1,
                    }),
                ];

            for (const call of calls) await expect(call()).rejects.toThrow(/^\[marmeon:D6\]/);
            // Fixed: the next call checks again and works.
            await sql.raw(COLUMNS[column]('utf8mb4_0900_bin')).execute(db);
            await touched();
            expect(await count()).toBe(1);
          });
        });
      }
    }

    it('refuses an id named in another case, and prints a rename: dropping it would lose every job id', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();

        await sql`alter table jobs rename column id to Id`.execute(db);
        const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        const message = await queue.size('q').then(
          () => '',
          (error: unknown) => (error as Error).message,
        );

        expect(message).toContain(
          '[marmeon:D6] The table jobs has the column Id, which is the column id of the migration under another case',
        );
        expect(message).not.toContain('drop column');
        const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

        expect(statement).toBe('alter table jobs rename column `Id` to `id`');
        await sql.raw(statement).execute(db);
        await queue.push('q', 'a', 0);
        expect(await queue.size('q')).toBe(1);
      });
    });

    it('refuses a column named in another case, and prints a rename, not a drop: the statement puts the table right and keeps the data', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();

        await sql`alter table jobs rename column queue to Queue`.execute(db);
        const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        const message = await queue.push('q', 'a', 0).then(
          () => '',
          (error: unknown) => (error as Error).message,
        );

        expect(message).toContain(
          '[marmeon:D6] The table jobs has the column Queue, which is the column queue of the migration under another case',
        );
        expect(message).not.toContain('drop column');
        const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

        expect(statement).toBe('alter table jobs rename column `Queue` to `queue`');
        await sql.raw(statement).execute(db);
        await queue.push('q', 'a', 0);
        expect(await queue.size('q')).toBe(1);
      });
    });

    it('is made once for the driver, and by the first child that needs it: using(trx) remembers the answer on the driver it came from', async () => {
      await withQueue(async ({ connections, clock }) => {
        const asked: string[] = [];
        const db = watched(connections!.get(), {
          fail: (text) => (text.includes('information_schema.columns') ? (asked.push(text), undefined) : undefined),
        });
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
          await single
            .get<any>()
            .transaction()
            .execute(async (trx: Connection<any>) => {
              expect(await cold.using(trx).size('default')).toBe(0);
            });
        } finally {
          await single.destroy();
        }
      });
    }, 20_000);

    describe('asked by several calls at once', () => {
      /** The connection as the app's container wires it, with its check stopped at `stage` until `release` resolves: only the first call that gets there. */
      const stoppedAt = (connections: Connections, stage: string) => {
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let stopped = false;
        let shapes = 0;
        const stop = async (at: string) => {
          if (at !== stage || stopped) return;
          stopped = true;
          reached.resolve();
          await release.promise;
        };
        const wired = databaseQueueConnection(connections, 'default', 'mysql', {
          tableHasColumn,
          ambientConnectionKey,
          ambientTransactionIsolation,
        });

        return {
          reached,
          release,
          connection: {
            ...wired,
            db: watched(connections.get(), {
              after: async (text) => {
                // One statement on `information_schema.tables` per shape check: that of the first table, then that of the batches.
                if (text.includes('from information_schema.tables')) await stop(++shapes === 1 ? 'first shape' : 'batches shape');
              },
            }),
            hasPriority: async (through?: Connection<any>) => {
              await stop('priority');

              return wired.hasPriority!(through);
            },
            hasTables: async (through?: Connection<any>) => {
              await stop('tables');

              return wired.hasTables!(through);
            },
          },
        };
      };
      const late = () =>
        new Promise<string>((resolve) => setTimeout(() => resolve('waited for the other check'), 15_000).unref());

      it.each(['first shape', 'tables', 'batches shape', 'priority'])(
        'does not make a push inside a transaction wait for the check of another call: %s',
        async (stage) => {
          await withQueue(
            async ({ connections, clock }) => {
              const { connection, reached, release } = stoppedAt(connections!, stage);
              const driver = new DatabaseQueueDriver(connection, { retryAfterSeconds: 90, clock });
              const outside = driver.push('default', 'outside', 0);

              await reached.promise;
              const inside = connections!.transaction(() => driver.push('default', 'inside', 0)).then(() => 'pushed');

              try {
                expect(await Promise.race([inside, late()])).toBe('pushed');
              } finally {
                release.resolve();
                await Promise.allSettled([inside, outside]);
              }

              await expect(outside).resolves.toBeTypeOf('string');
              expect(await driver.size('default')).toBe(2);
            },
            { priorities: true, batches: true },
          );
        },
        30_000,
      );

      it.each(['first shape', 'tables', 'batches shape', 'priority'])(
        'does not make a push through using(trx) wait for the check of another call: %s',
        async (stage) => {
          await withQueue(
            async ({ connections, clock }) => {
              const { connection, reached, release } = stoppedAt(connections!, stage);
              const driver = new DatabaseQueueDriver(connection, { retryAfterSeconds: 90, clock });
              const outside = driver.push('default', 'outside', 0);

              await reached.promise;
              const inside = connections!
                .get<any>()
                .transaction()
                .execute((trx: Connection<any>) => driver.using(trx).push('default', 'inside', 0))
                .then(() => 'pushed');

              try {
                expect(await Promise.race([inside, late()])).toBe('pushed');
              } finally {
                release.resolve();
                await Promise.allSettled([inside, outside]);
              }

              await expect(outside).resolves.toBeTypeOf('string');
              expect(await driver.size('default')).toBe(2);
            },
            { priorities: true, batches: true },
          );
        },
        30_000,
      );

      it('does not make the failed-job store inside a transaction wait for the check of another call', async () => {
        await withQueue(async ({ connections }) => {
          const { connection, reached, release } = stoppedAt(connections!, 'first shape');
          const failed = new DatabaseFailedJobStore(connection);
          const outside = failed.all();

          await reached.promise;
          const inside = connections!.transaction(() => failed.all()).then((jobs) => jobs.length);

          try {
            expect(await Promise.race([inside, late()])).toBe(0);
          } finally {
            release.resolve();
            await Promise.allSettled([inside, outside]);
          }

          expect(await outside).toEqual([]);
        });
      }, 30_000);

      it('does not fail a call with the finished transaction of another call that started the check', async () => {
        await withQueue(
          async ({ connections, clock }) => {
            // Work a transaction started and nobody waited for: it goes on in the call chain of a transaction that has ended.
            const leftBehind = await connections!.transaction(async () => AsyncLocalStorage.snapshot());
            const { connection } = stoppedAt(connections!, 'nowhere');
            const driver = new DatabaseQueueDriver(connection, { retryAfterSeconds: 90, clock });
            const failed = new DatabaseFailedJobStore(connection);

            for (const [what, call, expected] of [
              ['size', () => driver.size('default'), 0],
              ['priorities', () => driver.priorities(), true],
              ['failed jobs', () => failed.all(), []],
            ] as const) {
              const first = Promise.resolve(leftBehind<unknown, []>(call)).then(
                () => 'answered',
                (error: unknown) => String(error),
              );
              const second = call();

              await expect(second, what).resolves.toEqual(expected);
              expect(await first, what).toMatch(/transaction/i);
            }
          },
          { priorities: true, batches: true },
        );
      }, 30_000);
    });

    it('names a missing column', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();

        await sql`alter table jobs rename column queue to queue_name`.execute(db);
        const fresh = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });

        await expect(fresh.size('default')).rejects.toThrow(
          /^\[marmeon:D6\] The table jobs has no column queue, and QUEUE_DRIVER=database/,
        );
      });
    });
  });

  describe('claims inside one transaction of the app', () => {
    it('never give the same job twice: a transaction does not skip its own locks, so the write is a compare-and-swap on what the read saw', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();
        const database = new DatabaseQueueDriver(
          {
            db,
            driver: 'mysql',
            inTransaction: () => connections!.inTransaction(),
            isolationLevel: () => 'read committed',
            transaction: (work, options) => connections!.transaction(() => work(), options),
          },
          { retryAfterSeconds: 90, clock },
        );

        await database.push('q', 'a', 0);
        await database.push('q', 'b', 0);
        const claimed = (jobs: (ReservedJob | undefined)[]) => jobs.flatMap((job) => (job === undefined ? [] : [job.id])).sort();
        const settled = async (label: string, jobs: (ReservedJob | undefined)[]) => {
          // Two jobs, two claims or more: exactly the two jobs, each once, each with its first attempt, and nothing else reserved.
          expect.soft(claimed(jobs), label).toHaveLength(2);
          expect.soft(new Set(claimed(jobs)).size, label).toBe(2);
          const { rows } = await sql<{
            attempts: number;
            reserved_at: unknown;
          }>`select attempts, reserved_at from jobs order by id`.execute(db);

          expect
            .soft(
              rows.map((row) => [row.attempts, row.reserved_at !== null]),
              label,
            )
            .toEqual([
              [1, true],
              [1, true],
            ]);
          await sql`update jobs set reserved_at = null, attempts = 0`.execute(db);
        };

        await settled(
          'connections.transaction',
          await connections!.transaction(() => Promise.all([database.reserve(['q']), database.reserve(['q'])]), {
            isolationLevel: 'read committed',
          }),
        );
        await settled(
          'using(trx)',
          await db
            .transaction()
            .setIsolationLevel('read committed')
            .execute((trx: Connection<any>) =>
              Promise.all([database.using(trx).reserve(['q']), database.using(trx).reserve(['q'])]),
            ),
        );
        await settled(
          'reserveAny',
          await connections!.transaction(
            () => Promise.all([database.reserveAny(), database.reserveAny(), database.reserveAny()]),
            { isolationLevel: 'read committed' },
          ),
        );
      });
    });
  });

  describe('tables that differ from the migrations', () => {
    const refused = async (touch: () => Promise<unknown>) =>
      (
        await touch().then(
          () => undefined,
          (error: unknown) => error as Error,
        )
      )?.message ?? '';
    const record = (store: DatabaseFailedJobStore) =>
      store.record({ uuid: 'u-1', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });

    it('accepts the tables of the first migration, and those of the first with the priority migration', async () => {
      await withQueue(async ({ driver, failed }) => {
        expect(await driver.size('q')).toBe(0);
        await record(failed as DatabaseFailedJobStore);
      });
      await withQueue(
        async ({ driver, failed }) => {
          expect(await driver.size('q')).toBe(0);
          await record(failed as DatabaseFailedJobStore);
        },
        { priorities: true },
      );
    });

    // One test per class of difference, each on a table of its own: refused with D6 naming it, before any write; the statement the message prints puts the table right.
    const MYISAM = 'alter table jobs modify queue varchar(200) not null collate utf8mb4_0900_bin, engine = MyISAM';
    const jobs: [label: string, statements: string[], message: string, priorities?: true][] = [
      ['a missing column', ['alter table jobs drop column created_at'], 'has no column created_at'],
      [
        'an extra column',
        ['alter table jobs add column extra int null'],
        'has a column, extra, that the migration does not create',
      ],
      [
        'a column of another type (char pads)',
        ['alter table jobs modify queue char(255) not null collate utf8mb4_0900_bin'],
        'has the column queue with the type "char(255)", not "varchar(255)"',
      ],
      [
        'a column of another collation',
        ['alter table jobs modify queue varchar(255) not null collate utf8mb4_0900_ai_ci'],
        'has the column queue with the collation "utf8mb4_0900_ai_ci", not utf8mb4_0900_bin',
      ],
      [
        'a nullable column',
        ['alter table jobs modify attempts int null'],
        'has the column attempts nullable, where the migration makes it not null',
      ],
      [
        'a column that must be nullable and is not',
        ['alter table jobs modify reserved_at bigint not null'],
        'has the column reserved_at not null, where the migration makes it nullable',
      ],
      [
        'a default the migration does not give',
        ['alter table jobs alter column attempts set default 5'],
        'has the column attempts with the default "5", where the migration has none',
      ],
      ['no auto_increment on the id', ['alter table jobs modify id bigint not null'], 'has the column id without AUTO_INCREMENT'],
      [
        'a generated column',
        ['alter table jobs drop column created_at, add column created_at bigint generated always as (0) virtual not null'],
        'has the column created_at with the extra "VIRTUAL GENERATED"',
      ],
      [
        'a missing index',
        ['drop index jobs_reserved_at_available_at_id_index on jobs'],
        'has no index on reserved_at, available_at, id, which the migration creates',
      ],
      [
        'an extra unique index',
        ['create unique index jobs_extra_unique on jobs (created_at, id)'],
        'has a further unique index, jobs_extra_unique, besides PRIMARY',
      ],
      [
        'an extra functional index',
        ['create index jobs_functional on jobs ((attempts + 1))'],
        'has an index, jobs_functional, on',
      ],
      [
        'an index in another column order',
        [
          'drop index jobs_reserved_at_available_at_id_index on jobs',
          'create index jobs_reserved_at_available_at_id_index on jobs (reserved_at, id, available_at)',
        ],
        'has an index, jobs_reserved_at_available_at_id_index, on `reserved_at`, `id`, `available_at`, that the migration does not create',
      ],
      ['another engine', [MYISAM], 'uses the engine "MyISAM", not InnoDB'],
      [
        'a foreign key onto the table',
        ['create table jobs_refs (j bigint not null, constraint jobs_refs_fk foreign key (j) references jobs (id))'],
        'is the target of the foreign key jobs_refs_fk of jobs_refs',
      ],
      [
        'a trigger',
        ['create trigger jobs_before_insert before insert on jobs for each row set new.attempts = 0'],
        'has the trigger jobs_before_insert',
      ],
      [
        'the priority column without its index',
        ['alter table jobs add column priority int not null default 0'],
        'has no index on queue, reserved_at, priority, available_at, id, which the migration creates',
      ],
      [
        'the priority index without its column',
        ['alter table jobs drop column priority'],
        'that the migration does not create',
        true,
      ],
      [
        'the priority column with another default',
        ['alter table jobs alter column priority set default 1'],
        'has the column priority with the default "1", where the migration has 0',
        true,
      ],
      [
        'a nullable priority column',
        ['alter table jobs modify priority int null default 0'],
        'has the column priority nullable, where the migration makes it not null',
        true,
      ],
    ];

    for (const [label, statements, message, priorities] of jobs) {
      it(`refuses jobs with ${label}, and writes nothing`, async () => {
        await withQueue(
          async ({ connections, clock }) => {
            const db = connections!.get<any>();

            for (const statement of statements) await sql.raw(statement).execute(db);
            const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });

            for (const call of [() => queue.push('q', 'a', 0), () => queue.reserveAny!(), () => queue.size('q')]) {
              const text = await refused(call);

              expect(text).toContain('[marmeon:D6] The table jobs ');
              expect(text).toContain(message);
              expect(text).toContain('QUEUE_DRIVER=database');
              expect(text).toContain('marmeon make:queue-table');
            }

            expect(Number((await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(db)).rows[0]!.n)).toBe(0);
          },
          priorities === undefined ? {} : { priorities },
        );
      });
    }

    // The statements of the queue name their indexes (`force index`): a table whose index has the right columns under another name is refused, and the statement printed fixes it.
    const HEAD = 'jobs_queue_reserved_at_priority_available_at_id_index';
    const DUE = 'jobs_queue_reserved_at_available_at_index';
    const FAIR = 'jobs_reserved_at_available_at_id_index';
    const indexes: [label: string, statements: string[], message: string][] = [
      [
        'the priority index under the name the advice of the shape check used to give',
        [`drop index ${HEAD} on jobs`, 'alter table jobs add index (queue, reserved_at, priority, available_at, id)'],
        `rename index \`queue\` to \`${HEAD}\``,
      ],
      [
        'the due index under another name',
        [`alter table jobs rename index ${DUE} to jobs_due`],
        `rename index \`jobs_due\` to \`${DUE}\``,
      ],
      [
        'a missing priority index',
        [`drop index ${HEAD} on jobs`],
        `add index \`${HEAD}\` (\`queue\`, \`reserved_at\`, \`priority\`, \`available_at\`, \`id\`)`,
      ],
      [
        'a missing due index',
        [`drop index ${DUE} on jobs`],
        `add index \`${DUE}\` (\`queue\`, \`reserved_at\`, \`available_at\`)`,
      ],
      [
        'the fair-claim index under another name',
        [`alter table jobs rename index ${FAIR} to jobs_fair`],
        `rename index \`jobs_fair\` to \`${FAIR}\``,
      ],
      [
        'a missing fair-claim index',
        [`drop index ${FAIR} on jobs`],
        `add index \`${FAIR}\` (\`reserved_at\`, \`available_at\`, \`id\`)`,
      ],
      ['an invisible fair-claim index', [`alter table jobs alter index ${FAIR} invisible`], `alter index \`${FAIR}\` visible`],
      ['an invisible due index', [`alter table jobs alter index ${DUE} invisible`], `alter index \`${DUE}\` visible`],
      ['an invisible priority index', [`alter table jobs alter index ${HEAD} invisible`], `alter index \`${HEAD}\` visible`],
    ];

    for (const [label, statements, message] of indexes) {
      it(`refuses jobs with ${label}, and the statement it prints makes every claim work`, async () => {
        await withQueue(
          async ({ connections, clock }) => {
            const db = connections!.get<any>();

            for (const statement of statements) await sql.raw(statement).execute(db);
            const queue = new DatabaseQueueDriver(
              { db, driver: 'mysql', hasPriority: async () => true },
              { retryAfterSeconds: 90, clock },
            );
            const text = await refused(() => queue.reserveAny!());

            expect(text).toContain('[marmeon:D6] The table jobs ');
            expect(text).toContain(message);
            expect(await refused(() => queue.reserve(['q']))).toContain(message);
            const fix = /To make it so, run (.+)\.$/.exec(text)![1]!;

            await sql.raw(fix).execute(db);
            await queue.push('q', 'a', 0, { priority: 2 });
            await queue.push('r', 'b', 0, { priority: -2 });
            expect((await queue.reserve(['q']))?.payload).toBe('a');
            expect((await queue.reserveAny!())?.payload).toBe('b');
          },
          { priorities: true },
        );
      });
    }

    const failedJobs: [label: string, statements: string[], message: string][] = [
      [
        'no unique uuid (a non-unique index instead)',
        ['alter table failed_jobs drop primary key, add index failed_jobs_uuid_index (uuid)'],
        'has no unique index on uuid',
      ],
      [
        'a composite unique uuid',
        ['alter table failed_jobs drop primary key, add primary key (uuid, `connection`)'],
        'has the unique index PRIMARY on more than one column',
      ],
      [
        'a prefix on the uuid index',
        ['alter table failed_jobs drop primary key, add primary key (uuid(10))'],
        'has the unique index PRIMARY on a prefix of `uuid`',
      ],
      [
        'a uuid of another type',
        [
          'alter table failed_jobs drop primary key, modify uuid char(64) not null collate utf8mb4_0900_bin, add primary key (uuid)',
        ],
        'has the column uuid with the type "char(64)", not "varchar(64)"',
      ],
      [
        'a payload of another type',
        ['alter table failed_jobs modify payload text not null collate utf8mb4_0900_bin'],
        'has the column payload with the type "text", not "longtext"',
      ],
      [
        'an extra unique index',
        ['create unique index failed_jobs_extra on failed_jobs (job, queue)'],
        'has a further unique index, failed_jobs_extra, besides PRIMARY',
      ],
      [
        'an extra column',
        ['alter table failed_jobs add column extra int null'],
        'has a column, extra, that the migration does not create',
      ],
      [
        'an auto_increment where the migration has none',
        ['alter table failed_jobs modify failed_at bigint not null auto_increment'],
        'has the column failed_at, which is AUTO_INCREMENT',
      ],
      ['another engine', ['alter table failed_jobs engine = MyISAM'], 'uses the engine "MyISAM", not InnoDB'],
      [
        'a trigger',
        ["create trigger failed_before_insert before insert on failed_jobs for each row set new.job = 'x'"],
        'has the trigger failed_before_insert',
      ],
    ];

    for (const [label, statements, message] of failedJobs) {
      it(`refuses failed_jobs with ${label}, and writes nothing`, async () => {
        await withQueue(async ({ connections }) => {
          const db = connections!.get<any>();

          for (const statement of statements) await sql.raw(statement).execute(db);
          const store = new DatabaseFailedJobStore({ db, driver: 'mysql' });

          for (const call of [() => record(store), () => store.all()]) {
            const text = await refused(call);

            expect(text).toContain('[marmeon:D6] The table failed_jobs ');
            expect(text).toContain(message);
            expect(text).toContain('QUEUE_FAILED_DRIVER=database');
          }

          expect(Number((await sql<{ n: number | string }>`select count(*) as n from failed_jobs`.execute(db)).rows[0]!.n)).toBe(
            0,
          );
        });
      });
    }

    it('refuses a table that is not there as missing', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();

        await sql`drop table jobs`.execute(db);
        expect(
          await refused(() => new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock }).size('q')),
        ).toContain('[marmeon:D6] The table jobs is missing');
      });
    });

    it('puts a table right with the statement the message prints, and the queue works after it', async () => {
      await withQueue(async ({ connections, clock }) => {
        const db = connections!.get<any>();

        await sql.raw('alter table jobs modify queue varchar(255) not null collate utf8mb4_0900_ai_ci').execute(db);
        const queue = new DatabaseQueueDriver({ db, driver: 'mysql' }, { retryAfterSeconds: 90, clock });
        const statement = /To make it so, run (.+)\.$/.exec(await refused(() => queue.push('q', 'a', 0)))?.[1];

        expect(statement).toBe('alter table jobs modify `queue` varchar(255) not null collate utf8mb4_0900_bin');
        await sql.raw(statement!).execute(db);
        await queue.push('q', 'a', 0);
        expect(await queue.size('q')).toBe(1);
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
            () =>
              store.forgetIfUnchanged({
                uuid: value as string,
                connection: 'c',
                queue: 'mail',
                job: 'j',
                payload: 'p',
                exception: 'e',
                failedAt: 1,
              }),
            () =>
              failed.record({
                uuid: value as string,
                connection: 'c',
                queue: 'mail',
                job: 'j',
                payload: 'p',
                exception: 'e',
                failedAt: 1,
              }),
            // `payload = 0` matches any text that starts with a non-digit, and `cast(5.4 as signed)` rounds.
            () =>
              store.forgetIfUnchanged({
                uuid: 'u-1',
                connection: 'c',
                queue: 'mail',
                job: 'j',
                payload: value as string,
                exception: 'e',
                failedAt: 1,
              }),
            () =>
              store.forgetIfUnchanged({
                uuid: 'u-1',
                connection: 'c',
                queue: 'mail',
                job: 'j',
                payload: 'p',
                exception: value as string,
                failedAt: 1,
              }),
          ];

          for (const [n, call] of calls.entries())
            await expect.soft(call(), `${String(value)} in call ${n}`).rejects.toBeInstanceOf(QueueError);
        }

        const { rows } = await sql<{
          n: number | string;
          r: number | string;
        }>`select (select count(*) from jobs) as n, (select count(*) from jobs where reserved_at is not null) as r`.execute(
          connections!.get(),
        );

        expect([Number(rows[0]!.n), Number(rows[0]!.r)]).toEqual([1, 0]);
        expect((await failed.all()).length).toBe(1);
        for (const failedAt of [5.4, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
          await expect
            .soft(
              store.forgetIfUnchanged({
                uuid: 'u-1',
                connection: 'c',
                queue: 'mail',
                job: 'j',
                payload: 'p',
                exception: 'e',
                failedAt,
              }),
              String(failedAt),
            )
            .rejects.toBeInstanceOf(QueueError);
        }

        expect((await failed.all()).length).toBe(1);
      });
    });
  });

  describe('batches, flows and results', () => {
    it('offers the store, settles a batch in it, and takes priorities and failed jobs as before', async () => {
      await withQueue(
        async ({ driver, failed }) => {
          expect(await driver.priorities?.()).toBe(true);
          const store = await driver.composition!();

          expect(store).toBeDefined();
          const uuid = () => crypto.randomUUID();
          const [id, member] = [uuid(), uuid()];

          await store!.create(
            [{ id, kind: 'batch', total: 1, allowFailures: false }],
            [{ queue: 'default', payload: '{}', delaySeconds: 0, priority: 3 }],
          );
          const job = (await driver.reserve(['default']))!;

          expect(await driver.ack(job, [], { batch: { id, member, job: member, outcome: 'succeeded' } })).toBe(true);
          expect(await store!.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
          await failed.record({ uuid: 'u', connection: 'c', queue: 'q', job: 'j', payload: 'p', exception: 'e', failedAt: 1 });
          expect((await failed.all()).length).toBe(1);
        },
        { priorities: true, batches: true },
      );
    });

    const drift = [
      [
        'a column the migration does not create',
        'alter table job_results add column extra int null',
        'alter table job_results drop column extra',
        /job_results.*extra/s,
      ],
      [
        'another unique key on the members',
        'alter table job_batch_members add unique key members_by_job (batch_id, job, state)',
        'alter table job_batch_members drop index members_by_job',
        /job_batch_members.*unique index/s,
      ],
      [
        'another unique key on the results',
        'alter table job_results add unique key results_by_job (job, uuid)',
        'alter table job_results drop index results_by_job',
        /job_results.*unique index/s,
      ],
      [
        'a text column with another collation',
        'alter table job_batch_members modify member varchar(36) not null collate utf8mb4_0900_ai_ci',
        'alter table job_batch_members modify member varchar(36) not null collate utf8mb4_0900_bin',
        /job_batch_members.*member.*collation/s,
      ],
      [
        'a trigger',
        'create trigger members_log before insert on job_batch_members for each row set new.job = new.job',
        'drop trigger members_log',
        /job_batch_members.*trigger/s,
      ],
    ] as const;

    it.each(drift)(
      'refuses every operation of a driver while a table has %s (D6): its first push, claim and count, and the store, and writes nothing',
      async (_what, statement, _fix, message) => {
        await withQueue(
          async ({ driver, connections, target, clock }) => {
            await sql.raw(statement).execute(connections!.get());
            await expect(driver.composition!()).rejects.toThrow(/^\[marmeon:D6\]/);
            await expect(driver.composition!()).rejects.toThrow(message);
            // A driver that has not looked at the tables yet: whichever call comes first stops, before anything is queued or claimed.
            const operations = [
              (fresh: DatabaseQueueDriver) => fresh.push('default', 'x', 0),
              (fresh: DatabaseQueueDriver) => fresh.pushMany([{ queue: 'default', payload: 'x', delaySeconds: 0 }]),
              (fresh: DatabaseQueueDriver) => fresh.reserve(['default']),
              (fresh: DatabaseQueueDriver) => fresh.reserveAny(),
              (fresh: DatabaseQueueDriver) => fresh.size('default'),
            ];

            for (const operation of operations) {
              const fresh = openDriver(target, connections!, { clock }).driver as DatabaseQueueDriver;

              await expect(operation(fresh)).rejects.toThrow(/^\[marmeon:D6\]/);
            }

            const { rows } = await sql<{
              n: number | string;
            }>`select (select count(*) from job_batches) + (select count(*) from jobs) as n`.execute(connections!.get());

            expect(Number(rows[0]!.n)).toBe(0);
            const id = crypto.randomUUID();
            const job = { id: '1', queue: 'default', payload: '', attempts: 1, reservedAt: 0 };

            await expect(driver.ack(job, [], { batch: { id, member: id, job: id, outcome: 'succeeded' } })).rejects.toThrow(
              /^\[marmeon:D6\]/,
            );
          },
          { priorities: true, batches: true },
        );
      },
    );

    it('checks the tables of batches at the first use of a child of using(trx) too, on a fresh parent: its push and its store refuse D6', async () => {
      await withQueue(
        async ({ connections, target, clock }) => {
          await sql`alter table job_batch_members add column extra int null`.execute(connections!.get());
          const fresh = () => openDriver(target, connections!, { clock }).driver as DatabaseQueueDriver;

          await expect(
            connections!
              .get()
              .transaction()
              .execute((trx: Transaction<any>) => fresh().using(trx).push('default', 'x', 0)),
          ).rejects.toThrow(/^\[marmeon:D6\].*job_batch_members/s);
          await expect(
            connections!
              .get()
              .transaction()
              .execute((trx: Transaction<any>) => fresh().using(trx).composition()),
          ).rejects.toThrow(/^\[marmeon:D6\].*job_batch_members/s);
          expect(
            Number((await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(connections!.get())).rows[0]!.n),
          ).toBe(0);
        },
        { priorities: true, batches: true },
      );
    });

    it('asks the schema once for all children of using(trx) of one parent: a second child runs no statement to know the store, and a drifted table is still refused for a fresh parent', async () => {
      await withQueue(
        async ({ connections, target, clock }) => {
          const parent = openDriver(target, connections!, { clock }).driver as DatabaseQueueDriver;
          const child = async () => {
            let statements = 0;

            await connections!
              .get()
              .transaction()
              .execute(async (trx: Transaction<any>) => {
                expect(await parent.using(watched(trx, { fail: () => (statements++, undefined) })).composition()).toBeDefined();
              });

            return statements;
          };

          expect(await child()).toBeGreaterThan(0);
          expect(await child()).toBe(0);
          await sql`alter table job_results add column extra int null`.execute(connections!.get());
          const fresh = openDriver(target, connections!, { clock }).driver as DatabaseQueueDriver;

          await expect(
            connections!
              .get()
              .transaction()
              .execute((trx: Transaction<any>) => fresh.using(trx).composition()),
          ).rejects.toThrow(/^\[marmeon:D6\].*job_results/s);
        },
        { priorities: true, batches: true },
      );
    });

    it.each(drift)(
      'does not remember the refusal for %s: the next call passes once the table is put right',
      async (_what, statement, fix) => {
        await withQueue(
          async ({ driver, connections, target, clock }) => {
            await sql.raw(statement).execute(connections!.get());
            const fresh = openDriver(target, connections!, { clock }).driver as DatabaseQueueDriver;

            await expect(fresh.push('default', 'x', 0)).rejects.toThrow(/^\[marmeon:D6\]/);
            await sql.raw(fix).execute(connections!.get());
            await expect(fresh.push('default', 'x', 0)).resolves.toBeTypeOf('string');
            expect(await driver.composition!()).toBeDefined();
          },
          { priorities: true, batches: true },
        );
      },
    );

    it('checks nothing and refuses nothing while the tables of batches do not exist: the first push and claim pass, and there is no store', async () => {
      await withQueue(
        async ({ driver }) => {
          await driver.push('default', 'x', 0);
          expect((await driver.reserve(['default']))?.payload).toBe('x');
          expect(await driver.composition!()).toBeUndefined();
        },
        { priorities: true, batches: false },
      );
    });

    // A settlement and every other write of the store run in a transaction of their own at READ COMMITTED, outside a transaction of the app.
    it('opens its transaction at READ COMMITTED for a settlement, a create, a cancel, an add and each chunk of a prune', async () => {
      await withQueue(
        async ({ driver, connections, clock }) => {
          const levels: (string | undefined)[] = [];
          const database = new DatabaseQueueDriver(
            {
              db: connections!.get(),
              driver: 'mysql',
              inTransaction: () => connections!.inTransaction(),
              transaction: (work, options) => {
                levels.push(options?.isolationLevel);

                return connections!.transaction(() => work(), options);
              },
              hasPriority: async () => true,
              hasTables: async () => true,
            },
            { retryAfterSeconds: 90, clock },
          );
          const store = (await database.composition())!;
          const [batch, other] = [crypto.randomUUID(), crypto.randomUUID()];
          const member = crypto.randomUUID();
          const taken = async (name: string, run: () => Promise<unknown>) => {
            levels.length = 0;
            await run();
            expect(levels.length, `${name} opens a transaction`).toBeGreaterThan(0);
            expect(
              levels.every((level) => level === 'read committed'),
              `${name}: ${levels.join(', ')}`,
            ).toBe(true);
          };

          await taken('create', () =>
            store.create(
              [
                { id: batch, kind: 'batch', total: 1, allowFailures: false },
                { id: other, kind: 'batch', total: 1, allowFailures: false },
              ],
              [{ queue: 'default', payload: '{}', delaySeconds: 0 }],
            ),
          );
          await taken('add', () => store.add(other, [{ queue: 'default', payload: '{}', delaySeconds: 0 }]));
          await taken('cancel', () => store.cancel(other));
          const job = (await driver.reserve(['default']))!;

          await taken('settlement', () =>
            database.ack(job, [], { batch: { id: batch, member, job: member, outcome: 'succeeded' } }),
          );
          await taken('prune', () =>
            store.prune({
              now: clock.now() + 10_000,
              finishedBefore: clock.now() + 10_000,
              cancelledBefore: clock.now() + 10_000,
              unfinishedBefore: clock.now() + 10_000,
            }),
          );
        },
        { priorities: true, batches: true },
      );
    });

    describe('a deadlock victim in a settlement', () => {
      const settle = async (
        test: (run: {
          database: DatabaseQueueDriver;
          job: ReservedJob;
          id: string;
          member: string;
          tried: () => number;
          follows: () => Promise<number>;
          connections: Connections;
        }) => Promise<void>,
      ) => {
        await withQueue(
          async ({ driver, connections, clock }) => {
            let tried = 0;
            const db = watched(connections!.get(), {
              fail: (text) => (text.startsWith('update job_batches set') && tried++ < 1 ? deadlock() : undefined),
            });
            const database = new DatabaseQueueDriver(
              {
                db,
                driver: 'mysql',
                inTransaction: () => connections!.inTransaction(),
                transaction: (work, options) => connections!.transaction(() => work(), options),
                hasPriority: async () => true,
                hasTables: async () => true,
              },
              { retryAfterSeconds: 90, clock },
            );
            const [id, member] = [crypto.randomUUID(), crypto.randomUUID()];

            await (await database.composition())!.create(
              // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
              [{ id, kind: 'batch', total: 1, allowFailures: false, then: { queue: 'follow', payload: '{}' } }],
              [{ queue: 'work', payload: '{}', delaySeconds: 0 }],
            );
            const job = (await driver.reserve(['work']))!;
            const follows = async () =>
              (
                await sql<{ n: number | string }>`select count(*) as n from jobs where queue = 'follow'`.execute(
                  connections!.get(),
                )
              ).rows[0]!.n as number;

            await test({
              database,
              job,
              id,
              member,
              tried: () => tried,
              follows: async () => Number(await follows()),
              connections: connections!,
            });
          },
          { priorities: true, batches: true },
        );
      };

      it('runs the settlement again whole: the ack answers true, and then is queued once', async () => {
        await settle(async ({ database, job, id, member, tried, follows }) => {
          expect(await database.ack(job, [], { batch: { id, member, job: member, outcome: 'succeeded' } })).toBe(true);
          expect(tried(), 'the statement failed once and ran again').toBe(2);
          expect(await follows()).toBe(1);
        });
      });

      it('does not run it again inside a transaction of the app: the deadlock reaches the caller, and nothing was written', async () => {
        await settle(async ({ database, job, id, member, tried, follows, connections }) => {
          await connections.transaction(async () => {
            await expect(
              database.ack(job, [], { batch: { id, member, job: member, outcome: 'succeeded' } }),
            ).rejects.toMatchObject({ errno: 1213 });
          });
          expect(tried()).toBe(1);
          expect(await follows()).toBe(0);
        });
      });
    });

    // The member row is read with a lock too: the transaction of the app took its snapshot of it before another settlement of the same member committed.
    it("counts a member once when the app's transaction read its row before another settlement of the same member committed", async () => {
      await withQueue(
        async ({ driver, connections, target, clock }) => {
          const second = databaseConnections(connectionOptions(target));
          const other = openDriver(target, second, { clock }).driver;

          try {
            const [id, one, two] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
            const app = new DatabaseQueueDriver(
              {
                db: connections!.get(),
                driver: 'mysql',
                inTransaction: () => connections!.inTransaction(),
                transaction: (work, options) => connections!.transaction(() => work(), options),
                hasPriority: async () => true,
                hasTables: async () => true,
              },
              { retryAfterSeconds: 90, clock },
            );

            await (await app.composition())!.create(
              [
                {
                  id,
                  kind: 'flow',
                  total: 2,
                  allowFailures: false,
                  members: [
                    { id: one, job: 'a.b' },
                    { id: two, job: 'a.b' },
                  ],
                  parent: { queue: 'follow', payload: '{}' },
                },
              ],
              [],
            );
            await driver.pushMany!([1, 2].map((n) => ({ queue: `copy-${n}`, payload: '{}', delaySeconds: 0 })));
            const [first, again] = [(await driver.reserve(['copy-1']))!, (await driver.reserve(['copy-2']))!];
            const settlement = { batch: { id, member: one, job: one, outcome: 'succeeded' as const } };

            await connections!.transaction(async () => {
              const seen = await sql<{
                state: string;
              }>`select state from job_batch_members where batch_id = ${id} and member = ${one}`.execute(connections!.get());

              expect(seen.rows[0]!.state, "the snapshot of the app's transaction").toBe('pending');
              expect(await other.ack(first, [], settlement)).toBe(true);
              expect(await app.ack(again, [], settlement)).toBe(true);
            });
            expect(await (await app.composition())!.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
          } finally {
            await second.destroy();
          }
        },
        { priorities: true, batches: true },
      );
    });

    // `sql_generate_invisible_primary_key`: a table without a primary key of its own gets the invisible column `my_row_id` with a primary key on it. The setting is the session's, so the tables are
    // created on a connection of their own that holds it for the statements, and never `set global`.
    it('runs on tables created by a server that generates invisible primary keys: the store is offered, a member settled twice counts once, then and finally are queued once each', async () => {
      await withQueue(
        async ({ driver, target }) => {
          const own = databaseConnections(connectionOptions(target, 1));

          try {
            await own
              .get<any>()
              .connection()
              .execute(async (db) => {
                await sql.raw('set session sql_generate_invisible_primary_key = 1').execute(db);
                await sql
                  .raw(
                    'create table job_batches (id varchar(36) not null primary key, kind varchar(8) not null, name varchar(255) null, total_jobs int not null, pending_jobs int not null, failed_jobs int not null, options longtext not null, created_at bigint not null, cancelled_at bigint null, finished_at bigint null, index job_batches_finished_at_created_at_index (finished_at, created_at))',
                  )
                  .execute(db);
                await sql
                  .raw(
                    'create table job_results (uuid varchar(64) not null primary key, batch_id varchar(36) null, job varchar(255) not null, result longtext not null, created_at bigint not null, expires_at bigint not null, index job_results_batch_id_index (batch_id), index job_results_expires_at_index (expires_at))',
                  )
                  .execute(db);
                await sql.raw('set session sql_generate_invisible_primary_key = 0').execute(db);
                await createWithGeneratedKey(
                  db,
                  'job_batch_members',
                  'batch_id varchar(36) not null, member varchar(36) not null, `position` int not null, job varchar(255) not null, state varchar(8) not null, failed_job_id varchar(36) null, unique key job_batch_members_batch_id_member_unique (batch_id, member), index job_batch_members_state_batch_id_index (state, batch_id)',
                );
              });
            const generated = await sql<{
              n: number | string;
            }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = 'job_batch_members' and column_name = 'my_row_id'`.execute(
              own.get(),
            );

            expect(Number(generated.rows[0]!.n), "the table has the generated key's form").toBe(1);
          } finally {
            await own.destroy();
          }

          const store = (await driver.composition!())!;
          const [id, one, two] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

          await store.create(
            [
              {
                id,
                kind: 'batch',
                total: 2,
                allowFailures: false,
                // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
                then: { queue: 'follow', payload: JSON.stringify({ label: 'then' }) },
                finally: { queue: 'follow', payload: JSON.stringify({ label: 'finally' }) },
              },
            ],
            [],
          );
          await driver.pushMany!([1, 2, 3].map((n) => ({ queue: `copy-${n}`, payload: '{}', delaySeconds: 0 })));
          const [a, b, c] = [
            (await driver.reserve(['copy-1']))!,
            (await driver.reserve(['copy-2']))!,
            (await driver.reserve(['copy-3']))!,
          ];
          const end = (job: ReservedJob, member: string) =>
            driver.ack(job, [], { batch: { id, member, job: member, outcome: 'succeeded' } });

          expect(await end(a, one)).toBe(true);
          expect(await end(b, one), 'the same member again').toBe(true);
          expect(await store.find(id)).toMatchObject({ pendingJobs: 1 });
          expect(await end(c, two)).toBe(true);
          expect(await store.find(id)).toMatchObject({ pendingJobs: 0 });
          const queued: string[] = [];

          for (let next = await driver.reserve(['follow']); next; next = await driver.reserve(['follow']))
            queued.push(next.payload);
          expect(queued.map((payload) => (JSON.parse(payload) as { label: string }).label).sort()).toEqual(['finally', 'then']);
        },
        { priorities: true, batches: false },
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
    (
      await sql<{
        name: string;
      }>`select table_name as name from information_schema.tables where table_schema = database() and table_name not in ('migrations', 'migration_interruption', 'migration_locks', 'handled') order by table_name`.execute(
        db(),
      )
    ).rows.map((row) => row.name);

  /** Every column and index of the queue's tables, as the schema reports them. */
  const shape = async () => ({
    columns: (
      await sql`select table_name as t, column_name as c, column_type as type, is_nullable as nullable, collation_name as collation, column_default as dflt from information_schema.columns where table_schema = database() and table_name in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_members', 'job_results') order by table_name, ordinal_position`.execute(
        db(),
      )
    ).rows,
    indexes: (
      await sql`select table_name as t, index_name as i, seq_in_index as n, column_name as c, non_unique as u from information_schema.statistics where table_schema = database() and table_name in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_members', 'job_results') order by table_name, index_name, seq_in_index`.execute(
        db(),
      )
    ).rows,
  });

  it('creates every table with the binary collation on the columns the queue matches, and takes them away again in down()', async () => {
    expect(await tables()).toEqual(['failed_jobs', 'job_batch_members', 'job_batches', 'job_results', 'jobs']);
    const { rows } = await sql<{
      table_name: string;
      column_name: string;
      collation_name: string;
    }>`select table_name as table_name, column_name as column_name, collation_name as collation_name from information_schema.columns
      where table_schema = database() and ((table_name = 'jobs' and column_name = 'queue') or (table_name = 'failed_jobs' and column_name in ('uuid', 'payload', 'exception')))`.execute(
      db(),
    );

    expect(rows.map((row) => `${row.table_name}.${row.column_name}:${row.collation_name}`).sort()).toEqual([
      'failed_jobs.exception:utf8mb4_0900_bin',
      'failed_jobs.payload:utf8mb4_0900_bin',
      'failed_jobs.uuid:utf8mb4_0900_bin',
      'jobs.queue:utf8mb4_0900_bin',
    ]);
    const types = await sql<{
      column_name: string;
      column_type: string;
    }>`select column_name as column_name, column_type as column_type from information_schema.columns where table_schema = database() and table_name = 'failed_jobs' and column_name in ('payload', 'exception')`.execute(
      db(),
    );

    expect(types.rows.map((row) => row.column_type)).toEqual(['longtext', 'longtext']);
    const priority = await sql<{
      column_name: string;
    }>`select column_name as column_name from information_schema.columns where table_schema = database() and table_name = 'jobs' and column_name = 'priority'`.execute(
      db(),
    );

    expect(priority.rows).toHaveLength(1);
    // The upserts of the store rest on this: `(batch_id, member)` is the only unique key of the members, and there is no primary key besides it.
    const keys = await sql<{
      name: string;
      columns: string;
    }>`select index_name as name, group_concat(column_name order by seq_in_index) as columns from information_schema.statistics
      where table_schema = database() and table_name = 'job_batch_members' and non_unique = 0 group by index_name`.execute(db());

    expect(keys.rows.map((row) => row.columns)).toEqual(['batch_id,member']);
    expect(keys.rows.map((row) => row.name)).not.toContain('PRIMARY');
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

// The golden shapes and the real stubs cannot drift apart: the stubs run into databases whose default collation is another, and what MySQL made of them is compared with the rows
// the constants stand for, exactly.
describe.runIf(MYSQL)('the golden shapes of the queue tables', () => {
  const rowsOf = (shape: typeof JOBS_TABLE_SHAPE, withAdded: boolean) => {
    const columns = [...shape.columns, ...(withAdded ? shape.added!.columns : [])];
    const indexes = [...shape.indexes, ...(withAdded ? shape.added!.indexes : [])].map((index) =>
      Array.isArray(index)
        ? { columns: index as readonly string[], name: undefined }
        : (index as { columns: readonly string[]; name: string | undefined }),
    );
    const key = (row: object) => JSON.stringify(Object.values(row));

    return {
      tables: [key({ table_name: shape.table, engine: 'InnoDB' })],
      columns: columns.map((column) =>
        key({
          table_name: shape.table,
          column_name: column.name,
          column_type: column.type,
          character_set_name: column.text ? 'utf8mb4' : null,
          collation_name: column.text ? 'utf8mb4_0900_bin' : null,
          is_nullable: column.nullable ? 'YES' : 'NO',
          extra: column.autoIncrement ? 'auto_increment' : '',
          column_default: column.default ?? null,
        }),
      ),
      statistics: [
        // The members have no primary key: the migration makes `(batch_id, member)` a unique index, which the table carries under that name.
        ...shape.unique.map((column, i) =>
          key({
            table_name: shape.table,
            index_name: shape.table === 'job_batch_members' ? 'job_batch_members_batch_id_member_unique' : 'PRIMARY',
            non_unique: 0,
            seq_in_index: i + 1,
            column_name: column,
            sub_part: null,
          }),
        ),
        ...indexes.flatMap(({ columns: parts, name }) =>
          parts.map((column, i) =>
            key({
              table_name: shape.table,
              index_name: name ?? `${shape.table}_${parts.join('_')}_index`,
              non_unique: 1,
              seq_in_index: i + 1,
              column_name: column,
              sub_part: null,
            }),
          ),
        ),
      ],
    };
  };

  for (const [withPriority, withBatches] of [
    [false, false],
    [true, false],
    [true, true],
  ] as const) {
    it(`are exactly what the stub migrations make${withPriority ? ' with the priority migration' : ''}${withBatches ? ' and the migration of batches' : ''}`, async () => {
      const { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION, QUEUE_PRIORITY_MIGRATION } = await import('../commands/failed.ts');
      const { freshMysql } = await import('../__fixtures__/targets.ts');
      const fresh = await freshMysql(
        [QUEUE_MIGRATION, ...(withPriority ? [QUEUE_PRIORITY_MIGRATION] : []), ...(withBatches ? [QUEUE_BATCHES_MIGRATION] : [])],
        { collation: 'utf8mb4_0900_ai_ci' },
      );
      const own = databaseConnections(connectionOptions({ kind: 'mysql', url: fresh.url }));

      try {
        const db = own.get<any>();

        for (const [shape, added] of [
          [JOBS_TABLE_SHAPE, withPriority],
          [FAILED_JOBS_TABLE_SHAPE, false],
          ...(withBatches ? COMPOSITION_TABLE_SHAPES.map((composition) => [composition, false] as const) : []),
        ] as const) {
          const where = sql`table_schema = database() and table_name = ${shape.table}`;
          const key = (row: object) => JSON.stringify(Object.values(row));
          const actual = {
            tables: (
              await sql`select table_name as table_name, engine as engine from information_schema.tables where ${where}`.execute(
                db,
              )
            ).rows.map((row) => key(row as object)),
            columns: (
              await sql`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name, is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where ${where}`.execute(
                db,
              )
            ).rows.map((row) => key(row as object)),
            statistics: (
              await sql`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part from information_schema.statistics where ${where}`.execute(
                db,
              )
            ).rows.map((row) => key(row as object)),
          };
          const expected = rowsOf(shape, added);

          for (const part of ['tables', 'columns', 'statistics'] as const)
            expect(actual[part].sort(), `${shape.table} ${part}`).toEqual(expected[part].sort());
        }
      } finally {
        await own.destroy();
        await fresh.close();
      }
    }, 60_000);
  }

  it('are exactly the shape of the members plus the invisible key, when the server generates one', async () => {
    const { QUEUE_MIGRATION } = await import('../commands/failed.ts');
    const { freshMysql } = await import('../__fixtures__/targets.ts');
    const fresh = await freshMysql([QUEUE_MIGRATION], { collation: 'utf8mb4_0900_ai_ci' });
    const own = databaseConnections(connectionOptions({ kind: 'mysql', url: fresh.url }, 1));

    try {
      const shape = COMPOSITION_TABLE_SHAPES.find(({ table }) => table === 'job_batch_members')!;

      await own
        .get<any>()
        .connection()
        .execute(async (db) => {
          // The statement the migration of the batch tables runs for this table, on the one connection that holds the setting.
          await createWithGeneratedKey(
            db,
            'job_batch_members',
            'batch_id varchar(36) not null, member varchar(36) not null, `position` int not null, job varchar(255) not null, state varchar(8) not null, failed_job_id varchar(36) null, unique key job_batch_members_batch_id_member_unique (batch_id, member), index job_batch_members_state_batch_id_index (state, batch_id)',
            'collate utf8mb4_0900_bin',
          );
        });
      const where = sql`table_schema = database() and table_name = ${shape.table}`;
      const key = (row: object) => JSON.stringify(Object.values(row));
      const columns = (
        await sql`select table_name as table_name, column_name as column_name, column_type as column_type, character_set_name as character_set_name, collation_name as collation_name, is_nullable as is_nullable, extra as extra, column_default as column_default from information_schema.columns where ${where}`.execute(
          own.get(),
        )
      ).rows.map((row) => key(row as object));
      const statistics = (
        await sql`select table_name as table_name, index_name as index_name, non_unique as non_unique, seq_in_index as seq_in_index, column_name as column_name, sub_part as sub_part from information_schema.statistics where ${where}`.execute(
          own.get(),
        )
      ).rows.map((row) => key(row as object));
      const expected = rowsOf(shape, false);

      expect(columns.sort()).toEqual(
        [
          ...expected.columns,
          key({
            table_name: shape.table,
            column_name: 'my_row_id',
            column_type: 'bigint unsigned',
            character_set_name: null,
            collation_name: null,
            is_nullable: 'NO',
            extra: 'auto_increment INVISIBLE',
            column_default: null,
          }),
        ].sort(),
      );
      expect(statistics.sort()).toEqual(
        [
          ...expected.statistics,
          key({
            table_name: shape.table,
            index_name: 'PRIMARY',
            non_unique: 0,
            seq_in_index: 1,
            column_name: 'my_row_id',
            sub_part: null,
          }),
        ].sort(),
      );
    } finally {
      await own.destroy();
      await fresh.close();
    }
  }, 60_000);

  it('are accepted for the table of the members that MySQL 9 gives no generated key, with the setting on (MySQL 9 and newer)', async ({
    skip,
  }) => {
    const { QUEUE_BATCHES_MIGRATION, QUEUE_MIGRATION } = await import('../commands/failed.ts');
    const { freshMysql } = await import('../__fixtures__/targets.ts');
    const fresh = await freshMysql([QUEUE_MIGRATION, QUEUE_BATCHES_MIGRATION], { collation: 'utf8mb4_0900_ai_ci' });
    const own = databaseConnections(connectionOptions({ kind: 'mysql', url: fresh.url }, 1));

    try {
      const version = (await sql<{ v: string }>`select version() as v`.execute(own.get())).rows[0]!.v;

      if (version.startsWith('8.')) return skip();
      await own
        .get<any>()
        .connection()
        .execute(async (db) => {
          await sql.raw('drop table job_batch_members').execute(db);
          await sql.raw('set session sql_generate_invisible_primary_key = 1').execute(db);
          try {
            // A table without a unique key gets the generated key on every version: the setting is on in this connection.
            await sql.raw('create table generated_key_probe (a int not null)').execute(db);
            const probe = await sql<{
              n: number | string;
            }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = 'generated_key_probe' and column_name = 'my_row_id'`.execute(
              db,
            );

            expect(Number(probe.rows[0]!.n), 'the setting reached this connection').toBe(1);
            await sql.raw('drop table generated_key_probe').execute(db);
            await sql
              .raw(
                'create table job_batch_members (batch_id varchar(36) not null, member varchar(36) not null, `position` int not null, job varchar(255) not null, state varchar(8) not null, failed_job_id varchar(36) null, unique key job_batch_members_batch_id_member_unique (batch_id, member), index job_batch_members_state_batch_id_index (state, batch_id)) collate utf8mb4_0900_bin',
              )
              .execute(db);
          } finally {
            await sql.raw('set session sql_generate_invisible_primary_key = 0').execute(db);
          }
        });
      const generated = await sql<{
        n: number | string;
      }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = 'job_batch_members' and column_name = 'my_row_id'`.execute(
        own.get(),
      );

      expect(Number(generated.rows[0]!.n), 'MySQL 9 adds no key to the members').toBe(0);
      await expect(
        requireMysqlTables(own.get(), COMPOSITION_TABLE_SHAPES, {
          what: 'QUEUE_DRIVER=database',
          command: 'marmeon make:queue-table',
        }),
      ).resolves.toBeUndefined();
    } finally {
      await own.destroy();
      await fresh.close();
    }
  }, 60_000);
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
