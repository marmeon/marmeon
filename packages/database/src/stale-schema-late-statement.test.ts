import { outsideTransaction, TransactionFinishedError } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections, type QueryEvent } from './connections.ts';
import type { Connection, Transaction } from './builder.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** A statement that needs the schema (it is an `insert ... select`); every run of the builder shares one query id. */
const lateStatement = (trx: Connection<any> | Transaction<any>, id: number) =>
  trx
    .insertInto('late_rows' as never)
    .columns(['id'] as never)
    .expression(trx.selectNoFrom(sql.lit(id).as('id')) as never);
const lateInsert = (trx: Parameters<typeof lateStatement>[0], id: number) => lateStatement(trx, id).execute();

describe.each(drivers)(
  'a statement of a transaction that waits for the schema until after the transaction ended, on %s',
  (driver) => {
    let connections: Connections;
    let close: () => Promise<void>;
    let log: QueryEvent[];
    let stop: () => void;
    let sideTables = 0;

    const rows = async () =>
      (await sql<{ id: number }>`select id from late_rows order by id`.execute(connections.get())).rows.map((row) =>
        Number(row.id),
      );
    const sentLate = () =>
      log.filter((event) => event.connection === 'default' && event.sql.includes('select 2') && event.error === undefined);

    beforeAll(async () => {
      ({ connections, close } = await freshConnections(driver, { managed: false }));
      await sql`create table late_rows (id integer primary key)`.execute(connections.get());
      // The control: the table takes this write, so an empty result later is not a broken table.
      await connections.transaction(async (trx) => {
        await sql`insert into late_rows values (0)`.execute(trx);
      });
    });

    afterAll(async () => {
      await close();
    });

    beforeEach(async () => {
      await sql`delete from late_rows`.execute(connections.get());
      log = [];
      stop = connections.onQuery((event) => void log.push(event));
    });

    afterEach(() => stop());

    /**
     * Makes the schema metadata stale so that the next statement that needs it waits for it. SQLite and MySQL: `arm()` invalidates it, called right
     * before the statement (a transaction's own `begin` loads it again). Postgres: another call chain holds a schema change in an open transaction
     * until `release()`, so the late statement waits for that transaction's end.
     */
    async function stale(): Promise<{ arm: () => void; release: () => Promise<void> }> {
      if (driver !== 'pgsql') return { arm: () => connections.metadata('default').invalidate(), release: async () => {} };

      const changed = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const name = `side_${sideTables++}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
      const other = outsideTransaction(() =>
        connections.transaction(async (trx) => {
          await sql`create table ${sql.id(name)} (id integer)`.execute(trx);
          changed.resolve();
          await finish.promise;
        }),
      );

      await changed.promise;

      return {
        arm: () => {},
        release: async () => {
          finish.resolve();
          await other;
        },
      };
    }

    it.each([
      ['commit', 'committed', [1]],
      ['rollback', 'rolled back', []],
      ['savepoint', 'rolled back', [9]],
    ] as const)('refuses the statement that comes after a %s, and writes no row for it', async (mode, state, expected) => {
      let held!: Awaited<ReturnType<typeof stale>>;
      let late!: Promise<unknown>;
      const start = async (trx: Transaction<any>) => {
        await sql`insert into late_rows values (1)`.execute(trx);
        const sent = Promise.withResolvers<void>();

        // Through a handle of the connection: the trx refuses a late statement in Kysely already, and the driver's refusal is the one under
        // test. The handle has its connection before the schema goes stale, so the statement waits for the schema on it.
        void settle(
          connections
            .get()
            .connection()
            .execute(async (connection) => {
              held = await stale();
              held.arm();
              late = lateInsert(connection, 2);
              late.catch(() => undefined);
              sent.resolve();
            }),
        );
        await sent.promise;
      };
      const request = connections.transaction(async (trx: Transaction<any>) => {
        if (mode === 'savepoint') {
          await connections
            .transaction(async (inner: Transaction<any>) => {
              await start(inner);
              throw new Error('rolled back');
            })
            .catch(() => undefined);
          await sql`insert into late_rows values (9)`.execute(trx);

          return;
        }

        await start(trx);
        if (mode === 'rollback') throw new Error('rolled back');
      });

      await settle(request);
      await held.release();
      const error = await settle(late);

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain(`was ${state}`);
      expect(await rows()).toEqual(expected);
      expect(sentLate()).toEqual([]);
    });

    it.each([
      ['commit', [1, 2]],
      ['rollback', []],
      ['savepoint', [9]],
    ] as const)(
      'runs a statement of the trx that is under way at a %s inside the transaction, so that its row follows it',
      async (mode, expected) => {
        const held = await stale();
        let late!: Promise<unknown>;
        const start = async (trx: Transaction<any>) => {
          await sql`insert into late_rows values (1)`.execute(trx);
          held.arm();
          late = settle(lateInsert(trx, 2));
        };
        const request = settle(
          connections.transaction(async (trx: Transaction<any>) => {
            if (mode === 'savepoint') {
              await settle(
                connections.transaction(async (inner: Transaction<any>) => {
                  await start(inner);
                  throw new Error('rolled back');
                }),
              );
              await sql`insert into late_rows values (9)`.execute(trx);

              return;
            }

            await start(trx);
            if (mode === 'rollback') throw new Error('rolled back');
          }),
        );

        // Postgres: the other transaction's schema change ends first, because the end of this one waits for the statement.
        await held.release();
        await request;
        expect(await late).toBeUndefined();
        expect(await rows()).toEqual(expected);
      },
    );

    it('lets a statement that is awaited inside the open transaction go through while the schema is changing or stale', async () => {
      const held = await stale();
      const request = connections.transaction(async (trx: Transaction<any>) => {
        held.arm();
        await lateInsert(trx, 2);
      });

      await held.release();
      await request;
      expect(await rows()).toEqual([2]);
    });

    it('refuses the late run of a savepoint that rolled back and lets the same builder run by the transaction around it go through', async () => {
      const held = await stale();
      let inSavepoint!: Promise<unknown>;
      const request = connections.transaction(async (trx: Transaction<any>) => {
        const statement = lateStatement(trx, 2);

        await connections
          .transaction(async () => {
            held.arm();
            inSavepoint = statement.execute();
            inSavepoint.catch(() => undefined);
            throw new Error('rolled back');
          })
          .catch(() => undefined);
        held.arm();
        const inOuter = statement.execute();

        // Postgres: the other transaction's schema change ends, so both statements are resolved.
        await held.release();
        await inOuter;
      });

      await request;
      const error = await settle(inSavepoint);

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain('was rolled back');
      expect(await rows()).toEqual([2]);
    });

    it.runIf(driver === 'sqlite')(
      'sends the statement of infrastructure that starts in a transaction and writes after it ended, on the one connection of SQLite',
      async () => {
        const gate = Promise.withResolvers<void>();
        let work!: Promise<unknown>;

        await connections.transaction(async (trx) => {
          await sql`insert into late_rows values (1)`.execute(trx);
          work = (async () => {
            await gate.promise;
            connections.metadata('default').invalidate();
            await lateInsert(connections.infrastructure('default'), 3);
          })();
          work.catch(() => undefined);
        });
        gate.resolve();
        await work;
        expect(await rows()).toEqual([1, 3]);
      },
    );

    it('lets an awaited statement through connections.get() go through inside the open transaction while the schema is changing or stale', async () => {
      const held = await stale();
      const request = connections.transaction(async () => {
        held.arm();
        await lateInsert(connections.get(), 2);
      });

      await held.release();
      await request;
      expect(await rows()).toEqual([2]);
    });
  },
);

// A third transaction waits for the schema load that a late statement started on the connection of a transaction that is over.
describe.runIf(drivers.includes('pgsql'))('a schema load that starts in a transaction and runs after its end, on pgsql', () => {
  let connections: Connections;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshDatabase('pgsql', { managed: false });

    drop = fresh.drop;
    // One connection of the pool: the third transaction gets the connection that the first one released.
    connections = new Connections({
      connections: { default: { ...fresh.options, poolMax: 1 } as never },
      root: '/',
      logger: silent,
    });
    await sql`create table late_rows (id integer primary key)`.execute(connections.get());
  });

  afterAll(async () => {
    await connections.destroy();
    await drop();
  });

  beforeEach(async () => {
    await sql`delete from late_rows`.execute(connections.get());
  });

  it.each([
    ['commit', 'committed'],
    ['rollback', 'rolled back'],
    ['savepoint', 'rolled back'],
  ] as const)('refuses the late statement after a %s and lets the transaction that comes next commit', async (mode, state) => {
    let late!: Promise<unknown>;
    const start = async (trx: Transaction<any>) => {
      await sql`select 1`.execute(trx);
      const sent = Promise.withResolvers<void>();

      // Through a handle that has its connection before the schema goes stale: the trx refuses a late statement in Kysely already.
      void settle(
        connections
          .get()
          .connection()
          .execute(async (connection) => {
            connections.metadata('default').invalidate();
            late = lateInsert(connection, 2);
            late.catch(() => undefined);
            sent.resolve();
          }),
      );
      await sent.promise;
    };
    const first = connections.transaction(async (trx: Transaction<any>) => {
      if (mode === 'savepoint') {
        await connections
          .transaction(async (inner: Transaction<any>) => {
            await start(inner);
            throw new Error('rolled back');
          })
          .catch(() => undefined);
        await sql`insert into late_rows values (9)`.execute(trx);

        return;
      }

      await start(trx);
      if (mode === 'rollback') throw new Error('rolled back');
    });
    const third = connections.transaction(async (trx) => {
      await sql`select 1`.execute(trx);
    });

    await settle(first);
    const thirdError = await settle(third);
    const error = await settle(late);

    expect(thirdError).toBeUndefined();
    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as Error).message).toContain(`was ${state}`);
    expect(
      (await sql<{ id: number }>`select id from late_rows order by id`.execute(connections.get())).rows.map((row) => row.id),
    ).toEqual(mode === 'savepoint' ? [9] : []);
  });
});
