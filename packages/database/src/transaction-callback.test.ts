import {
  ConnectionBuilder,
  ControlledTransaction,
  DummyDriver,
  Kysely,
  sql,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  TransactionBuilder,
  type DatabaseConnection,
} from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './connections.ts';
import { claimCallbackMark, currentCallbackMark, insideCallback, runAsCallback } from './transaction-callback.ts';

// SQLite only: the wrapper sits on Kysely's TransactionBuilder, which no dialect changes.
describe('the mark of a db.transaction() callback', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('sqlite', { managed: false }));
  });

  afterAll(async () => {
    await close();
  });

  it('is set inside the callback, and the mark of a nested db.transaction() has the outer one as its parent', async () => {
    const marks: Array<ReturnType<typeof currentCallbackMark>> = [];

    // Inside a transaction() the nested db.transaction() joins it as a savepoint; on a lone SQLite connection it could not run otherwise.
    await connections.transaction(async () => {
      await connections
        .get()
        .transaction()
        .execute(async () => {
          marks.push(currentCallbackMark());
          await connections
            .get()
            .transaction()
            .execute(async () => {
              marks.push(currentCallbackMark());
            });
        });
    });

    const [outer, inner] = marks;

    expect(outer).toBeDefined();
    expect(inner).toBeDefined();
    expect(inner).not.toBe(outer);
    expect(inner!.parent).toBe(outer);
    expect(insideCallback(outer!)).toBe(false);
  });

  it('never reaches the caller of an un-awaited execute(), right after the call or after an await', async () => {
    const run = connections
      .get()
      .transaction()
      .execute(async () => {});

    expect(currentCallbackMark()).toBeUndefined();
    await Promise.resolve();
    expect(currentCallbackMark()).toBeUndefined();
    await run;
    expect(currentCallbackMark()).toBeUndefined();
  });

  it('never reaches the caller on a db.connection() handle, where Kysely begins synchronously in the caller (the path an enterWith design fails)', async () => {
    await connections
      .get()
      .connection()
      .execute(async (handle) => {
        const run = handle.transaction().execute(async () => {});

        expect(currentCallbackMark()).toBeUndefined();
        await Promise.resolve();
        expect(currentCallbackMark()).toBeUndefined();
        await run;
        expect(currentCallbackMark()).toBeUndefined();
      });
  });

  it("leaves the caller's store unchanged around db.startTransaction(), which runs under a claimed mark", async () => {
    const trx = await connections.get().startTransaction().execute();

    expect(currentCallbackMark()).toBeUndefined();
    await trx.commit().execute();
    expect(currentCallbackMark()).toBeUndefined();
  });

  it('is claimed once', async () => {
    // Kysely without Marmeon's driver: the driver itself claims the mark of a transaction it begins.
    const bare = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });

    await bare.transaction().execute(async () => {
      const mark = currentCallbackMark();

      expect(mark).toBeDefined();
      // The callback claimed it before it ran: a begin inside it is no begin of this execute().
      expect(claimCallbackMark()).toBeUndefined();
    });
    expect(claimCallbackMark()).toBeUndefined();
    runAsCallback(() => {
      const mark = currentCallbackMark();

      expect(claimCallbackMark()).toBe(mark);
      expect(claimCallbackMark()).toBeUndefined();
    });
  });

  it('keeps no chain of finished marks: a poller that starts its next db.transaction() from the callback of the last one stays at a bounded depth', async () => {
    const bare = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });
    const depths: number[] = [];
    let finished!: () => void;
    const done = new Promise<void>((resolve) => (finished = resolve));
    const poll = (left: number): Promise<void> =>
      bare.transaction().execute(async () => {
        let depth = 0;

        for (let mark = currentCallbackMark(); mark; mark = mark.parent) depth++;
        depths.push(depth);
        if (left > 0) setImmediate(() => void poll(left - 1));
        else finished();
      });

    await poll(300);
    await done;
    await new Promise((resolve) => setImmediate(resolve));

    expect(depths).toHaveLength(301);
    expect(Math.max(...depths)).toBeLessThanOrEqual(3);
  });

  it('sets no mark on a db.connection() callback: work in it counts as inside a transaction no more than around it', async () => {
    await connections
      .get()
      .connection()
      .execute(async () => {
        expect(currentCallbackMark()).toBeUndefined();
      });
    await connections.transaction(async () => {
      await connections
        .get()
        .transaction()
        .execute(async () => {
          const mark = currentCallbackMark();

          await connections
            .get()
            .connection()
            .execute(async () => {
              expect(currentCallbackMark()).toBe(mark);
            });
        });
    });
  });

  it('gives a db.connection() back only after a statement that nobody awaited has finished', async () => {
    const events: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const connection: DatabaseConnection = {
      async executeQuery() {
        await gate;
        events.push('statement finished');

        return { rows: [] };
      },
      // oxlint-disable-next-line require-yield -- a fake connection that streams no chunk
      async *streamQuery() {},
    };
    const bare = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () =>
          Object.assign(new DummyDriver(), {
            acquireConnection: async () => connection,
            releaseConnection: async () => void events.push('released'),
          }),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });
    const run = bare.connection().execute(async (handle) => {
      void sql`select 1`.execute(handle);
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);
    open();
    await run;
    expect(events).toEqual(['statement finished', 'released']);
  });

  it('leaves a controlled transaction of a Kysely that Marmeon does not own as it was', async () => {
    const sent: string[] = [];
    const foreign = new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () =>
          Object.assign(new DummyDriver(), {
            commitTransaction: async () => void sent.push('commit'),
          }),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });
    const trx = await foreign.startTransaction().execute();

    await trx.commit().execute();

    expect(sent).toEqual(['commit']);
    expect(trx.isCommitted).toBe(true);
    await expect(trx.commit().execute()).rejects.toThrow('Transaction is already committed');
  });

  it('is wrapped once, and one store serves two copies of the module', async () => {
    const before = TransactionBuilder.prototype.execute;
    const connectionBefore = ConnectionBuilder.prototype.execute;
    const commitBefore = ControlledTransaction.prototype.commit;

    vi.resetModules();
    const copy = await import('./transaction-callback.ts');

    expect(copy.currentCallbackMark).not.toBe(currentCallbackMark);
    expect(TransactionBuilder.prototype.execute).toBe(before);
    expect(ConnectionBuilder.prototype.execute).toBe(connectionBefore);
    expect(ControlledTransaction.prototype.commit).toBe(commitBefore);
    await connections
      .get()
      .transaction()
      .execute(async () => {
        expect(copy.currentCallbackMark()).toBeDefined();
        expect(copy.currentCallbackMark()).toBe(currentCallbackMark());
      });
    // The guard that the wrapper of the first copy put on the handle is found by the second one.
    const guard = await import('./handle-guard.ts');

    await connections
      .get()
      .transaction()
      .execute(async (trx) => {
        expect(() => guard.refuseAfterEnd(trx, () => undefined)).not.toThrow();
      });
  });
});

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('a startTransaction() that a db.connection() callback leaves open, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  const labels = async () =>
    (await sql<{ label: string }>`select label from left_open`.execute(connections.get())).rows.map((row) => row.label);
  /** `open`: left open. `commit`: committed. `unawaited`: not even its begin is awaited. */
  const leave = (end: 'commit' | 'open' | 'unawaited') => {
    const run = connections
      .get()
      .connection()
      .execute(async (handle) => {
        const begin = handle.startTransaction().execute();

        if (end === 'unawaited') {
          begin.catch(() => undefined);

          return;
        }

        const trx = await begin;

        await sql`insert into left_open values (${end})`.execute(trx);
        if (end === 'commit') await trx.commit().execute();
      });

    // A hang is told as one.
    return Promise.race([run, new Promise((_, reject) => setTimeout(() => reject(new Error('hung for 3000 ms')), 3000).unref())]);
  };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await sql`create table left_open (label varchar(10) not null)`.execute(connections.get());
  });
  afterAll(() => close());

  it.each(['open', 'unawaited'] as const)(
    'is rolled back with D24 when the callback returns (%s), and the next query runs',
    async (end) => {
      await expect(leave(end)).rejects.toThrow(/\[marmeon:D24\]/);
      expect(await labels()).not.toContain('open');
    },
    5000,
  );

  it('is kept when the callback commits it', async () => {
    await leave('commit');
    expect(await labels()).toContain('commit');
  }, 5000);
});
