import { setTimeout as sleep } from 'node:timers/promises';
import { outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { CommittedTransactionError, sql, type ControlledTransaction, type Kysely, type KyselyPlugin } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import { OPEN_NESTED, OPEN_UNIT } from './driver.ts';
import { Repository } from './repository.ts';
import type { Transaction } from './builder.ts';

// What is still under way when the callback of a transaction settles or a connection is released. The cases on the servers run in
// `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.

const servers = drivers.filter((driver) => driver !== 'sqlite');

interface EndTables {
  end_rows: { id: number };
}

class Rows extends Repository<'end_rows', EndTables> {
  static table = 'end_rows' as const;
}

/** A hang is a failure, not a stuck suite. */
function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  return Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`hung for ${ms} ms`)))]);
}

async function open(driver: 'sqlite' | 'pgsql' | 'mysql', poolMax: number) {
  const fresh = await freshDatabase(driver, { managed: false });
  const connect = (max: number) =>
    new Connections({ connections: { default: { ...fresh.options, poolMax: max } as never }, root: '/', logger: silent });
  const connections = connect(poolMax);
  // What is committed, seen from a connection that takes no part.
  const observer = driver === 'sqlite' ? connections : connect(1);

  await sql`create table end_rows (id integer primary key)`.execute(connections.get());

  return {
    connections,
    ids: async () =>
      (await sql<{ id: number }>`select id from end_rows order by id`.execute(observer.get())).rows.map((row) => Number(row.id)),
    close: async () => {
      if (observer !== connections) await observer.destroy();
      await connections.destroy();
      await fresh.drop();
    },
  };
}

const insert = (on: Kysely<any>, id: number) => on.insertInto('end_rows').values({ id }).execute();

describe.runIf(servers.length > 0).each(servers)(
  'a level still running when the callback of its transaction returns, on %s',
  (driver) => {
    let connections: Connections;
    let ids: () => Promise<number[]>;
    let close: () => Promise<void>;
    let db: Kysely<any>;
    /** The schema the table is in, for `withSchema()`. */
    let schema: string;

    beforeAll(async () => {
      ({ connections, ids, close } = await open(driver, 3));
      db = connections.get();
      const name = driver === 'pgsql' ? sql`current_schema()` : sql`database()`;

      schema = (await sql<{ name: string }>`select ${name} as name`.execute(db)).rows[0]!.name;
    });
    afterAll(() => close());
    beforeEach(async () => {
      await db.deleteFrom('end_rows').execute();
    });

    /** A statement that runs long enough to be under way when the callback returns. */
    const slowInsert = (on: Kysely<any>, id: number) =>
      driver === 'pgsql'
        ? sql`insert into end_rows (id) select ${sql.lit(id)} from pg_sleep(0.3)`.execute(on)
        : sql`insert into end_rows (id) select ${sql.lit(id)} from (select sleep(0.3) as slept) as waited`.execute(on);

    type Level = (trx: Transaction<any>, work: () => Promise<unknown>) => Promise<unknown>;
    type Entry = (callback: (trx: Transaction<any>) => Promise<void>) => Promise<unknown>;
    const throughConnections: Entry = (callback) => connections.transaction((trx: Transaction<any>) => callback(trx));
    const throughKysely: Entry = (callback) => db.transaction().execute((trx) => callback(trx as never));
    const unit: Level = (trx, work) => new Rows(connections).using(trx as never).transaction(work);
    const nested: Level = (_trx, work) => connections.transaction(work);
    const nestedKysely: Level = (_trx, work) => db.transaction().execute(work);

    /**
     * In `entry`, starts `level` and returns from the callback while its first statement runs. Its second statement on the trx is sent after
     * that: Kysely refuses it, so the level fails and ends before the commit reaches the driver.
     */
    const leaveRunning = async (entry: Entry, level: Level) => {
      let left!: Promise<unknown>;
      const run = entry(async (trx) => {
        await insert(trx, 1);
        const started = Promise.withResolvers<void>();
        const returned = Promise.withResolvers<void>();

        left = level(trx, async () => {
          const running = slowInsert(trx, 2);

          started.resolve();
          await Promise.all([running, returned.promise.then(() => insert(trx, 3))]);
        });
        left.catch(() => undefined);
        await started.promise;
        setImmediate(returned.resolve);
      });

      return { run, left: () => left };
    };

    it.each([
      ['a write through the trx, in connections.transaction()', throughConnections, unit, OPEN_UNIT],
      ['a write through the trx, in db.transaction()', throughKysely, unit, OPEN_UNIT],
      ['a nested transaction(), in connections.transaction()', throughConnections, nested, OPEN_NESTED],
      ['a db.transaction(), in connections.transaction()', throughConnections, nestedKysely, OPEN_NESTED],
    ] as const)('is not committed although the level has ended by then: %s', async (_what, entry, level, message) => {
      const { run, left } = await leaveRunning(entry, level);
      const error = await within(run).then(
        () => 'committed',
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(TransactionError);
      expect((error as Error).message).toContain(message);
      // Refused when it was sent, not merely rolled back with the rest.
      await expect(left()).rejects.toThrow(
        entry === throughKysely ? 'Transaction is already committing' : 'ran after that transaction was',
      );
      expect(await ids()).toEqual([]);
    });

    /** Starts a write through `handle` whose second statement is sent after `trx.commit()`, then commits. */
    const commitOver = async (handle: ControlledTransaction<any>, trx = handle) => {
      const started = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      const left = new Rows(connections).using(handle as never).transaction(async () => {
        const running = slowInsert(handle, 2);

        started.resolve();
        await Promise.all([running, returned.promise.then(() => insert(handle, 3))]);
      });

      left.catch(() => undefined);
      await started.promise;
      setImmediate(returned.resolve);
      const error = await within(trx.commit().execute()).then(
        () => 'committed',
        (thrown: unknown) => thrown,
      );

      await expect(left).rejects.toThrow('Transaction is already committing');

      return error;
    };
    const unchanged: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => result,
    };

    it.each([
      ['the trx itself', async (trx: ControlledTransaction<any>) => trx],
      ['a handle derived by withSchema()', async (trx: ControlledTransaction<any>) => trx.withSchema(schema)],
      ['a handle derived by withPlugin()', async (trx: ControlledTransaction<any>) => trx.withPlugin(unchanged)],
      ['a handle returned by savepoint()', async (trx: ControlledTransaction<any>) => trx.savepoint('mine').execute()],
    ])('is not committed by the commit() of a startTransaction(), for %s', async (_what, derive) => {
      const trx = await db.startTransaction().execute();

      await insert(trx, 1);
      const error = await commitOver((await derive(trx)) as ControlledTransaction<any>);

      expect(error).toBeInstanceOf(TransactionError);
      expect((error as Error).message).toContain(OPEN_UNIT);
      // The transaction is in an unknown state for Kysely: only rollback() goes on.
      await expect(trx.commit().execute()).rejects.toThrow('Transaction is in an unknown state');
      await trx.rollback().execute();
      expect(await ids()).toEqual([]);
    });

    it('is not committed by the commit() of a startTransaction() opened inside connections.transaction()', async () => {
      await within(
        connections.transaction(async () => {
          await insert(db, 7);
          const trx = await db.startTransaction().execute();

          await insert(trx, 1);
          const error = await commitOver(trx);

          expect((error as Error).message).toContain(OPEN_UNIT);
          await trx.rollback().execute();
          await insert(db, 8);
        }),
      );
      expect(await ids()).toEqual([7, 8]);
    });

    it.each(['connections.transaction()', 'db.transaction()', 'the commit() of a startTransaction()'] as const)(
      'commits a write that ran at the end of %s and finished with its own commit while the end waited',
      async (entry) => {
        let left!: Promise<unknown>;
        let held!: Promise<unknown>;
        const proceed = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        /**
         * Starts a write that releases its savepoint when `proceed` says so, then holds the queue of the trx until `finish` does: the end
         * waits for that, so the order is the test's.
         */
        const start = async (trx: Transaction<any>) => {
          await insert(trx, 1);
          const entered = Promise.withResolvers<void>();

          left = new Rows(connections).using(trx as never).transaction(async () => {
            entered.resolve();
            await proceed.promise;
          });
          left.catch(() => undefined);
          await entered.promise;
          held = trx.getExecutor().provideConnection(() => finish.promise);
        };
        let ended: Promise<unknown>;

        if (entry === 'the commit() of a startTransaction()') {
          const trx = await db.startTransaction().execute();

          await start(trx);
          ended = trx.commit().execute();
        } else {
          const returned = Promise.withResolvers<void>();
          const callback = async (trx: Transaction<any>) => {
            await start(trx);
            setImmediate(returned.resolve);
          };

          ended =
            entry === 'db.transaction()'
              ? db.transaction().execute((trx) => callback(trx as never))
              : connections.transaction((trx: Transaction<any>) => callback(trx));
          await returned.promise;
        }

        ended.catch(() => undefined);
        proceed.resolve();
        await within(left);
        finish.resolve();
        await within(ended);
        await held;
        expect(await ids()).toEqual([1]);
      },
    );

    const ENTRIES = ['connections.transaction()', 'db.transaction()', 'the commit() of a startTransaction()'] as const;
    /**
     * Runs `body` in `entry` and ends it when `body` returns: the callback returns, or `commit()` is called. `returned` runs once the end
     * is under way.
     */
    const ending = async (
      entry: (typeof ENTRIES)[number],
      body: (trx: Transaction<any>) => Promise<void>,
      returned: () => Promise<void> = async () => {},
    ) => {
      let ended: Promise<unknown>;
      let controlled: ControlledTransaction<any> | undefined;

      if (entry === 'the commit() of a startTransaction()') {
        controlled = await db.startTransaction().execute();
        await body(controlled);
        ended = controlled.commit().execute();
      } else {
        const settled = Promise.withResolvers<void>();
        const callback = async (trx: Transaction<any>) => {
          await body(trx);
          setImmediate(settled.resolve);
        };

        ended =
          entry === 'db.transaction()'
            ? db.transaction().execute((trx) => callback(trx as never))
            : connections.transaction((trx: Transaction<any>) => callback(trx));
        await Promise.race([settled.promise, ended]);
      }

      const outcome = within(ended).then(
        () => 'committed',
        (thrown: unknown) => thrown,
      );

      await returned();
      const result = await outcome;

      if (result !== 'committed') await controlled?.rollback().execute();

      return result;
    };

    /** Long enough for a write to have joined the queue of the trx, which it does not do at once: the statement ahead of it still runs. */
    const joined = () => new Promise((resolve) => setImmediate(resolve));

    describe.each(ENTRIES)('a write of the trx that still waits its turn at the end of %s', (entry) => {
      it.each(['transaction()', 'tryInsert()'] as const)('and then fails, as a %s: nothing is committed', async (how) => {
        const sent: Promise<unknown>[] = [];
        const error = await ending(entry, async (trx) => {
          const bound = new Rows(connections).using(trx as never);

          sent.push(slowInsert(trx, 2));
          sent.push(
            how === 'tryInsert()' ? bound.tryInsert({ id: 3 }) : bound.transaction((repository) => repository.insert({ id: 3 })),
          );
          for (const one of sent) one.catch(() => undefined);
          await joined();
          sent.push(insert(trx, 4));
          for (const one of sent) one.catch(() => undefined);
        });

        await Promise.allSettled(sent);
        expect(error).toBeInstanceOf(TransactionError);
        expect((error as Error).message).toContain(OPEN_UNIT);
        expect(await ids()).toEqual([]);
      });

      it('and ends with its own commit: the transaction commits', async () => {
        const finish = Promise.withResolvers<void>();
        let slow!: Promise<unknown>;
        let queued!: Promise<unknown>;
        let held!: Promise<unknown>;
        const result = await ending(
          entry,
          async (trx) => {
            slow = slowInsert(trx, 2);
            queued = new Rows(connections).using(trx as never).transaction(async () => {});
            queued.catch(() => undefined);
            await joined();
            // Holds the queue of the trx, so the end waits until the write has ended.
            held = trx.getExecutor().provideConnection(() => finish.promise);
          },
          async () => {
            await within(queued);
            finish.resolve();
          },
        );

        await Promise.all([slow, held]);
        expect(result).toBe('committed');
        expect(await ids()).toEqual([2]);
      });
    });

    it.each(ENTRIES)('commits at %s when every write was awaited, also those that failed and were handled', async (entry) => {
      const result = await ending(entry, async (trx) => {
        const bound = new Rows(connections).using(trx as never);
        const boom = new Error('handled');
        const failing = () =>
          bound.transaction(async (repository) => {
            await repository.insert({ id: 8 });
            throw boom;
          });

        await insert(trx, 1);
        await bound.transaction((repository) => repository.insert({ id: 2 }));
        expect(await bound.tryInsert({ id: 2 })).toMatchObject({ ok: false });
        await expect(failing()).rejects.toBe(boom);
        // A level inside a level, with a failed one in it.
        await bound.transaction(async (repository) => {
          await expect(failing()).rejects.toBe(boom);
          await repository.transaction((inner) => inner.insert({ id: 3 }));
        });
        if (entry === 'connections.transaction()') {
          await connections.transaction(async () => {
            await expect(failing()).rejects.toBe(boom);
          });
          // After a nested transaction() at the same depth has ended.
          await expect(failing()).rejects.toBe(boom);
          await insert(trx, 4);
        }
      });

      expect(result).toBe('committed');
      expect(await ids()).toEqual(entry === 'connections.transaction()' ? [1, 2, 3, 4] : [1, 2, 3]);
    });

    it.each(['transaction()', 'startTransaction()'] as const)(
      'is not committed when a later %s of a db.connection() handle fails, after an earlier one of it committed',
      async (how) => {
        let work!: Promise<unknown>;
        const error = await within(
          connections.transaction(async (trx: Transaction<any>) => {
            const running = Promise.withResolvers<void>();
            const returned = Promise.withResolvers<void>();
            const boom = new Error('the second one fails');
            const second = async (on: Kysely<any>) => {
              await insert(on, 3);
              running.resolve();
              await returned.promise;
            };

            await insert(trx, 1);
            work = db.connection().execute(async (connection) => {
              if (how === 'transaction()') {
                await connection.transaction().execute((first) => insert(first, 2));
                await connection.transaction().execute(async (next) => {
                  await second(next);
                  throw boom;
                });
              } else {
                const first = await connection.startTransaction().execute();

                await insert(first, 2);
                await first.commit().execute();
                const next = await connection.startTransaction().execute();

                await second(next);
                await next.rollback().execute();
              }
            });
            work.catch(() => undefined);
            await running.promise;
            void slowInsert(trx, 4).catch(() => undefined);
            setImmediate(returned.resolve);
          }),
        ).then(
          () => 'committed',
          (thrown: unknown) => thrown,
        );

        await work.catch(() => undefined);
        expect(error).toBeInstanceOf(TransactionError);
        expect((error as Error).message).toContain('[marmeon:D24]');
        expect(await ids()).toEqual([]);
      },
    );

    it('is not committed when it is the level of a nested transaction, whose callback returned', async () => {
      const { run } = await leaveRunning((callback) => connections.transaction(() => connections.transaction(callback)), unit);

      await expect(within(run)).rejects.toThrow(OPEN_UNIT);
      expect(await ids()).toEqual([]);
    });
  },
);

describe.each(drivers)('a write of a startTransaction() with commit() called right after it, on %s', (driver) => {
  let connections: Connections;
  let ids: () => Promise<number[]>;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, ids, close } = await open(driver, 3));
  });
  afterAll(() => close());

  it.each(['transaction()', 'tryInsert()'] as const)('is not committed without it, as a %s', async (how) => {
    const trx = await connections.get<any>().startTransaction().execute();
    const bound = new Rows(connections).using(trx as never);
    const unit: Promise<unknown> =
      how === 'tryInsert()' ? bound.tryInsert({ id: 3 }) : bound.transaction((repository) => repository.insert({ id: 3 }));

    unit.catch(() => undefined);
    const error = await within(trx.commit().execute()).then(
      () => 'committed',
      (thrown: unknown) => thrown,
    );

    await Promise.allSettled([unit]);
    if (error !== 'committed') await trx.rollback().execute();
    expect(error).toBeInstanceOf(TransactionError);
    expect((error as Error).message).toContain(OPEN_UNIT);
    expect(await ids()).toEqual([]);
  });
});

describe.each(drivers)('a transaction left running inside connections.transaction() after that one ended, on %s', (driver) => {
  let connections: Connections;
  let ids: () => Promise<number[]>;
  let close: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    ({ connections, ids, close } = await open(driver, 3));
    db = connections.get();
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('end_rows').execute();
  });

  /**
   * Starts `level` in connections.transaction() without awaiting it, and ends that one while the callback of `level` still runs. `late` is
   * sent on the trx of `level` then, from the call chain of that callback or from one that holds no transaction.
   */
  const outlived = async (
    level: (callback: (inner: Transaction<any>) => Promise<void>) => Promise<unknown>,
    end: 'throws' | 'returns',
    from: 'outsideTransaction()' | 'a chain without a transaction',
  ) => {
    const captured = Promise.withResolvers<Transaction<any>>();
    const ended = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<unknown>();
    const late = (inner: Transaction<any>) =>
      insert(inner, 3).then(
        () => sent.resolve('sent'),
        (error: unknown) => sent.resolve(error),
      );
    let nested!: Promise<unknown>;

    await within(
      connections.transaction(async () => {
        nested = level(async (inner) => {
          await insert(inner, 2);
          captured.resolve(inner);
          await ended.promise;
          if (from === 'outsideTransaction()') await outsideTransaction(() => late(inner));
          else await sent.promise;
        });
        nested.catch(() => undefined);
        await captured.promise;
        if (end === 'throws') throw new Error('the outer one fails');
      }),
    ).catch(() => undefined);
    ended.resolve();
    if (from === 'a chain without a transaction') void late(await captured.promise);
    const error = await within(sent.promise);

    await within(Promise.allSettled([nested]));

    return error;
  };

  describe.each(['throws', 'returns'] as const)('which %s', (end) => {
    it.each(['outsideTransaction()', 'a chain without a transaction'] as const)(
      'refuses a statement on the trx of a nested transaction(), sent from %s',
      async (from) => {
        const error = await outlived((callback) => connections.transaction(callback), end, from);

        expect(error).toBeInstanceOf(TransactionFinishedError);
        expect(await ids()).toEqual([]);
      },
    );

    it.each(['outsideTransaction()', 'a chain without a transaction'] as const)(
      'refuses a statement on the trx of a db.transaction(), sent from %s',
      async (from) => {
        const error = await outlived((callback) => db.transaction().execute((trx) => callback(trx as never)), end, from);

        expect(error).toBeInstanceOf(TransactionError);
        expect(await ids()).toEqual([]);
      },
    );
  });

  it('tells a late statement that a nested transaction() was rolled back, when its end rolled it back', async () => {
    let inner!: Transaction<any>;
    let refused: unknown;

    await within(
      connections.transaction(async () => {
        refused = await connections
          .transaction(async (trx: Transaction<any>) => {
            inner = trx;
            await db
              .transaction()
              .execute(async () => {
                throw new CommittedTransactionError();
              })
              .catch(() => undefined);
          })
          .catch((error: unknown) => error);

        await expect(insert(inner, 3)).rejects.toThrow('ran after that transaction was rolled back');
      }),
    );

    expect((refused as Error).message).toContain('[marmeon:D24]');
    expect(await ids()).toEqual([]);
  });
});

describe.each(drivers)('a db.connection() released while a begin of its handle is under way, on %s', (driver) => {
  let connections: Connections;
  let ids: () => Promise<number[]>;
  let close: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    ({ connections, ids, close } = await open(driver, 1));
    db = connections.get();
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('end_rows').execute();
  });

  it.each(['fails at once', 'returns at once'] as const)(
    'waits for it, undoes the transaction and tells the caller, when the callback %s',
    async (how) => {
      let begun!: Promise<unknown>;
      const error = await within(
        db.connection().execute(async (connection) => {
          begun = connection.startTransaction().execute();
          begun.catch(() => undefined);
          if (how === 'fails at once') await Promise.all([begun, Promise.reject(new Error('A failed'))]);
        }),
      ).then(
        () => 'released',
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(TransactionError);
      expect((error as Error).message).toContain('[marmeon:D24]');
      // The next request gets the one connection of the pool, outside any transaction.
      await within(insert(db, 7));
      await within(insert(db, 8));
      expect(await ids()).toEqual([7, 8]);
    },
  );
});

describe.runIf(drivers.includes('pgsql'))(
  'a statement sent while the commit of connections.transaction() is under way, on pgsql',
  () => {
    let connections: Connections;
    let ids: () => Promise<number[]>;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ connections, ids, close } = await open('pgsql', 3));
      const db = connections.get();

      // A commit that takes a while and is then refused.
      await sql`create table end_slow (id integer)`.execute(db);
      await sql`create function end_refuse() returns trigger language plpgsql
      as $$ begin perform pg_sleep(0.3); raise exception 'refused at commit'; end $$`.execute(db);
      await sql`create constraint trigger end_slow_refused after insert on end_slow
      deferrable initially deferred for each row execute function end_refuse()`.execute(db);
    });
    afterAll(() => close());

    it('is not told that the transaction was committed, which it then is not', async () => {
      let late!: Promise<unknown>;

      await expect(
        within(
          connections.transaction(async (trx: Transaction<any>) => {
            await insert(trx, 1);
            await sql`insert into end_slow values (1)`.execute(trx);
            late = new Promise((resolve) => setImmediate(resolve)).then(() =>
              insert(trx, 2).then(
                () => 'ran',
                (error: unknown) => error,
              ),
            );
          }),
        ),
      ).rejects.toThrow('refused at commit');
      const error = await late;

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain('ran after that transaction was finished');
      expect(await ids()).toEqual([]);
    });
  },
);

describe.runIf(drivers.includes('pgsql'))(
  'a db.connection() released while a commit of its handle is under way, on pgsql',
  () => {
    let connections: Connections;
    let ids: () => Promise<number[]>;
    let close: () => Promise<void>;
    let db: Kysely<any>;

    beforeAll(async () => {
      ({ connections, ids, close } = await open('pgsql', 1));
      db = connections.get();
      await sql`create table end_children (parent integer not null references end_rows (id) deferrable initially deferred)`.execute(
        db,
      );
    });
    afterAll(() => close());

    it('waits for it: a commit that the database refuses is the caller’s, and the next request’s writes are its own', async () => {
      let commit!: Promise<unknown>;
      const error = await within(
        db.connection().execute(async (connection) => {
          const trx = await connection.startTransaction().execute();

          await sql`insert into end_children values (404)`.execute(trx);
          commit = trx.commit().execute();
          commit.catch(() => undefined);
        }),
      ).then(
        () => 'released',
        (thrown: unknown) => thrown,
      );

      await expect(commit).rejects.toThrow('foreign key');
      expect(error).toBeInstanceOf(TransactionError);
      expect((error as Error).message).toContain('[marmeon:D24]');
      await within(insert(db, 7));
      expect(await ids()).toEqual([7]);
    });
  },
);

// MySQL only: Postgres has no cursor in Marmeon's dialect, and SQLite streams selects only.
describe.runIf(drivers.includes('mysql'))(
  'a streamed write that has not reached the driver when the callback settles, on mysql',
  () => {
    let connections: Connections;
    let ids: () => Promise<number[]>;
    let close: () => Promise<void>;
    let db: Kysely<any>;

    beforeAll(async () => {
      ({ connections, ids, close } = await open('mysql', 3));
      db = connections.get();
    });
    afterAll(() => close());
    beforeEach(async () => {
      await db.deleteFrom('end_rows').execute();
    });

    /** A statement that waits for the schema before the driver gets it. */
    const write = (on: Kysely<any>, id: number) =>
      on
        .insertInto('end_rows')
        .columns(['id'])
        .expression(on.selectNoFrom(sql.lit(id).as('id')));

    it.each([
      ['rolls back', 'plain', []],
      ['commits', 'plain', [1, 2]],
      ['rolls back', 'with an aborted signal', []],
      ['commits', 'with an aborted signal', [1, 2]],
    ] as const)('runs inside the transaction that %s, %s', async (end, how, expected) => {
      for (let round = 0; round < 12; round++) {
        await db.deleteFrom('end_rows').execute();
        const boom = new Error('the callback failed');
        const abort = new AbortController();
        let first!: Promise<unknown>;
        let failure: unknown;
        const sent: string[] = [];
        const stop = connections.onQuery((query) => void sent.push(query.sql));

        await within(
          // The connection stays held after the transaction, so that a statement let loose would still find it.
          db.connection().execute(async (connection) => {
            await connection
              .transaction()
              .execute(async (trx) => {
                await insert(trx, 1);
                connections.metadata('default').invalidate();
                const stream = write(trx, 2).stream(how === 'plain' ? undefined : { chunkSize: 1, signal: abort.signal });

                first = stream[Symbol.asyncIterator]().next();
                void first.then(
                  () => void sent.push('answered'),
                  () => undefined,
                );
                if (how !== 'plain') {
                  // Aborted while the statement waits for the schema: the outer next() answers at once, the statement is still on its way.
                  await new Promise((resolve) => setImmediate(resolve));
                  abort.abort();
                }

                if (end === 'rolls back') throw boom;
              })
              .catch((error: unknown) => (failure = error));
            // Long enough for a statement that was let loose to arrive.
            await sleep(20);
          }),
        );

        await first.catch(() => undefined);
        stop();
        expect(failure).toBe(end === 'rolls back' ? boom : undefined);
        // Sent before the commit, so part of the transaction: the row alone would not tell.
        if (end === 'commits' && how === 'plain') {
          expect(sent).toContain('answered');
          expect(sent.indexOf('answered')).toBeLessThan(sent.indexOf('commit'));
        }

        // Aborting ends Kysely's iteration, so this stream is in the query log.
        if (end === 'commits' && how !== 'plain') {
          const streamed = 'insert into `end_rows` (`id`) select 2 as `id`';

          expect(sent).toContain(streamed);
          expect(sent.indexOf(streamed)).toBeLessThan(sent.indexOf('commit'));
        }

        expect(await ids()).toEqual(expected);
      }
    });
  },
);
