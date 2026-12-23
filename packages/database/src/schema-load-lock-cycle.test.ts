import { setTimeout as delay } from 'node:timers/promises';
import { outsideTransaction } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { Connection, Transaction } from './builder.ts';
import type { Connections } from './connections.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL. SQLite has one connection: no two transactions at once.
const servers = drivers.filter((driver) => driver !== 'sqlite');

/** How long a statement may take before the test takes it for stuck: far above the second a caller waits for another connection's load. */
const STUCK_MS = 10_000;

type Trx = Connection<any> | Transaction<any>;
type Server = (typeof servers)[number];

/** Statements of the database of `connections` that wait for a lock, asked outside every transaction. */
const waitingStatements = async (connections: Connections, driver: Server) => {
  const waiting =
    driver === 'pgsql'
      ? sql<{
          n: string;
        }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
      : sql<{
          n: string;
        }>`select count(*) as n from performance_schema.data_lock_waits w join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`;

  return Number((await outsideTransaction(() => waiting.execute(connections.get()))).rows[0]!.n);
};

/** A statement that needs the schema (it is an `insert ... select`). */
const needsSchema = (trx: Trx, id: number) =>
  trx
    .insertInto('late_rows' as never)
    .columns(['id'] as never)
    .expression(trx.selectNoFrom(sql.lit(id).as('id')) as never)
    .execute();

describe.runIf(servers.length > 0)('a schema load on the connection of a transaction that waits for a row lock', () => {
  describe.each(servers.flatMap((driver) => [true, false].map((managed) => ({ driver, managed }))))(
    'on $driver, managed: $managed',
    ({ driver, managed }) => {
      let connections: Connections;
      let close: () => Promise<void>;

      beforeAll(async () => {
        ({ connections, close } = await freshConnections(driver, { managed }));
        await sql`create table locked_rows (id integer primary key, note varchar(10))`.execute(connections.get());
        await sql`create table late_rows (id integer primary key)`.execute(connections.get());
        await sql`insert into locked_rows values (1, 'start')`.execute(connections.get());
      });

      afterAll(async () => {
        await close();
      });

      const lockWaits = () => waitingStatements(connections, driver);

      // Both statements go through `connections.get()`: the driver then loads before it takes the connection's turn, so a statement that hangs does
      // not keep the rollback behind it, and a failing run can end its transactions.
      it.each([
        ['a statement it awaits', true],
        ['a statement on its trx that it does not await', false],
      ])(
        'does not keep the transaction that holds the lock waiting for it: %s',
        async (_, awaited) => {
          await sql`delete from late_rows`.execute(connections.get());
          const locked = Promise.withResolvers<void>();
          const sent = Promise.withResolvers<void>();
          let otherFinished = false;

          const holder = connections.transaction(async (trx) => {
            await sql`update locked_rows set note = 'holder' where id = 1`.execute(trx);
            locked.resolve();
            await sent.promise;
            if (!awaited) {
              // The end of the transaction waits for this one.
              void needsSchema(trx, 2).catch(() => undefined);

              return;
            }

            const statement = needsSchema(connections.get(), 2);
            const stuck = new AbortController();

            statement.catch(() => undefined);
            try {
              await Promise.race([
                statement,
                delay(STUCK_MS, undefined, { signal: stuck.signal }).then(() => {
                  throw new Error('the statement of the transaction that holds the lock waits for the load of the other one');
                }),
              ]);
            } finally {
              stuck.abort();
            }

            // The other one still waits for the lock: the statement did not wait for its connection.
            expect(otherFinished).toBe(false);
          });
          const other = locked.promise.then(() =>
            connections.transaction(async (trx) => {
              const update = sql`update locked_rows set note = 'other' where id = 1`.execute(trx);

              void update.then(
                () => (otherFinished = true),
                () => undefined,
              );
              let statement: Promise<unknown>;

              try {
                await vi.waitFor(async () => expect(await lockWaits()).toBeGreaterThan(0), { timeout: STUCK_MS });
                const metadata = connections.metadata();

                metadata.reload();
                const refresh = vi.spyOn(metadata, 'refresh');

                statement = needsSchema(connections.get(), 3);
                statement.catch(() => undefined);
                // Its load has started, on this connection, behind the update.
                await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
                refresh.mockRestore();
                sent.resolve();
              } catch (error) {
                // Here, not once this transaction has ended: its rollback waits for the update, and the update for the holder.
                sent.reject(error);
                throw error;
              }

              await update;
              await statement;
            }),
          );

          holder.catch((error: unknown) => locked.reject(error));
          const [held, waited] = await Promise.allSettled([holder, other]);

          expect(held).toEqual({ status: 'fulfilled', value: undefined });
          expect(waited).toEqual({ status: 'fulfilled', value: undefined });
          const note = await sql<{ note: string }>`select note from locked_rows where id = 1`.execute(connections.get());
          const late = await sql<{ id: number }>`select id from late_rows order by id`.execute(connections.get());

          expect(note.rows).toEqual([{ note: 'other' }]);
          expect(late.rows.map((row) => Number(row.id))).toEqual([2, 3]);
        },
        60_000,
      );
    },
  );
});

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

// Postgres aborts the transaction at a lock timeout, MySQL rolls it back at a deadlock: the load that follows fails on either.
describe.runIf(servers.length > 0)('a schema load inside a transaction whose statement fails', () => {
  describe.each(
    servers.flatMap((driver) =>
      ['connections.transaction()', 'db.transaction()'].flatMap((form) =>
        [true, false].map((managed) => ({ driver, form, managed })),
      ),
    ),
  )('on $driver, $form, managed: $managed', ({ driver, form, managed }) => {
    let connections: Connections;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ connections, close } = await freshConnections(driver, { managed }));
      await sql`create table locked_rows (id integer primary key, note varchar(10))`.execute(connections.get());
      await sql`create table late_rows (id integer primary key)`.execute(connections.get());
      for (let id = 1; id <= 10; id++) await sql`insert into locked_rows values (${id}, 'start')`.execute(connections.get());
    });

    afterAll(async () => {
      await close();
    });

    it('does not fail a statement outside a transaction that waited for the load', async () => {
      const locked = Promise.withResolvers<void>();
      const fail = Promise.withResolvers<void>();
      const over = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let waiter: Promise<unknown> | undefined;
      let late: unknown;
      let held: Promise<unknown> | undefined;

      const holder = connections.transaction(async (trx) => {
        // Many rows: MySQL picks the other transaction, with fewer, as the victim of the deadlock.
        await sql`update locked_rows set note = 'holder' where id >= 2`.execute(trx);
        locked.resolve();
        await fail.promise;
        if (driver === 'mysql') await sql`update locked_rows set note = 'holder' where id = 1`.execute(trx);
        await over.promise;
      });
      const work = async (trx: Trx) => {
        if (driver === 'pgsql') await sql`set local lock_timeout = '300ms'`.execute(trx);
        else await sql`update locked_rows set note = 'other' where id = 1`.execute(trx);
        const update = settle(sql`update locked_rows set note = 'other' where id = 2`.execute(trx));

        await vi.waitFor(async () => expect(await waitingStatements(connections, driver)).toBeGreaterThan(0), {
          timeout: STUCK_MS,
        });
        // A connection of its own, taken while the metadata is fresh: its statement asks for the schema only when it runs.
        const outside = Promise.withResolvers<Trx>();

        held = outsideTransaction(() =>
          connections
            .get()
            .connection()
            .execute(async (db) => {
              outside.resolve(db as Trx);
              await release.promise;
            }),
        );
        const db = await outside.promise;
        const metadata = connections.metadata();

        metadata.reload();
        const refresh = metadata.refresh.bind(metadata);
        const spy = vi.spyOn(metadata, 'refresh').mockImplementationOnce((...args) => {
          const load = refresh(...args);

          // Asks while the load of this transaction is the current one.
          waiter = settle(outsideTransaction(() => needsSchema(db, 9)));

          return load;
        });
        const statement = settle(needsSchema(form === 'db.transaction()' ? trx : connections.get(), 3));

        // On `trx` the load starts after the update failed; on `connections.get()` it queues behind the update.
        if (form === 'db.transaction()') fail.resolve();
        await vi.waitFor(() => expect(waiter).toBeDefined(), { timeout: STUCK_MS });
        fail.resolve();
        await update;
        late = await statement;
        spy.mockRestore();
        throw new Error('rolled back');
      };
      const failing = settle(
        locked.promise.then(() =>
          form === 'db.transaction()' ? connections.get().transaction().execute(work) : connections.transaction(work),
        ),
      );

      try {
        await failing;
        // The statement of the transaction got the error of its own transaction.
        expect(late).toBeInstanceOf(Error);
        expect(await waiter).toBeUndefined();
      } finally {
        fail.resolve();
        over.resolve();
        release.resolve();
        await settle(holder);
        await held;
      }

      const rows = await sql<{ id: number }>`select id from late_rows order by id`.execute(connections.get());

      expect(rows.rows.map((row) => Number(row.id))).toEqual([9]);
    }, 60_000);
  });
});

// An isolation's statements share one pinned connection, inside its transaction.
describe.runIf(servers.includes('pgsql'))('a schema load on the connection of an isolation, on pgsql', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('pgsql', { managed: false }));
    await sql`create table late_rows (id integer primary key)`.execute(connections.get());
  });

  afterAll(async () => {
    await close();
  });

  it('does not fail a statement that waited for a load which a failed statement aborted', async () => {
    const isolation = await connections.isolate();

    try {
      const metadata = connections.metadata();
      const failed = Promise.withResolvers<void>();
      const both = Promise.withResolvers<void>();
      const rolledBack = settle(
        connections.transaction(async () => {
          await settle(sql`select 1 / 0`.execute(connections.get()));
          failed.resolve();
          await both.promise;
          throw new Error('rolled back');
        }),
      );

      await failed.promise;
      metadata.reload();
      const refresh = metadata.refresh.bind(metadata);
      let calls = 0;

      // Both ask before the database answers the first load, so the rollback queues behind that load's first query.
      vi.spyOn(metadata, 'refresh').mockImplementation((...args) => {
        const load = refresh(...args);

        if (++calls === 2) both.resolve();

        return load;
      });
      // From outside the transaction's call chain: on the pinned connection, without its frame.
      const first = settle(needsSchema(connections.get(), 1));
      const second = settle(needsSchema(connections.get(), 2));

      await rolledBack;
      expect(await first).toMatchObject({ code: '25P02' });
      expect(await second).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      await isolation.rollback();
    }
  });
});
