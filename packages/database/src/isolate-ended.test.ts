import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './index.ts';

// What `isolate().rollback()` says of the transaction it undoes. The MySQL cases run with MARMEON_TEST_MYSQL_URL (`pnpm test:mysql`).

describe.each(drivers)('the rollback of an isolated connection on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await connections
      .get()
      .schema.createTable('kept')
      .addColumn('id', 'integer', (column) => column.primaryKey())
      .execute();
  });
  afterAll(async () => close());

  // A case that fails must not leave its isolation or rows to the next one.
  let isolation: Awaited<ReturnType<Connections['isolate']>> | undefined;

  afterEach(async () => {
    try {
      await isolation?.rollback();
    } catch {
      // Already ended or closed: the delete below runs either way.
    }

    isolation = undefined;
    await sql`delete from kept`.execute(connections.get());
  });

  const rows = async () => (await sql<{ id: number }>`select id from kept`.execute(connections.get())).rows.length;

  it('reports a transaction that its own statements left open as not ended', async () => {
    const isolation = await connections.isolate();

    await sql`insert into kept (id) values (1)`.execute(connections.get());
    expect(await isolation.rollback()).toEqual({ ended: false });
    expect(await rows()).toBe(0);
  });

  it(
    driver === 'mysql'
      ? 'reports a transaction that raw schema SQL committed as ended: the rows of the test are kept'
      : 'reports a transaction after raw schema SQL as not ended: it is undone with the rest',
    async () => {
      const isolation = await connections.isolate();

      await sql`insert into kept (id) values (2)`.execute(connections.get());
      await sql`create table scratch (id integer)`.execute(connections.get());
      expect(await isolation.rollback()).toEqual({ ended: driver === 'mysql' });
      expect(await rows()).toBe(driver === 'mysql' ? 1 : 0);
      await sql`drop table if exists scratch`.execute(connections.get());
      await sql`delete from kept`.execute(connections.get());
    },
  );

  it.runIf(driver === 'pgsql')(
    'reports a transaction that a raw commit ended as ended: the rows of the test are kept',
    async () => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (4)`.execute(connections.get());
      await sql`commit`.execute(connections.get());
      expect(await isolation.rollback()).toEqual({ ended: true });
      expect(await rows()).toBe(1);
    },
  );

  it.runIf(driver === 'pgsql')(
    'reports a transaction that a raw rollback ended as ended: its rows are gone, and later statements commit at once',
    async () => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (6)`.execute(connections.get());
      await sql`rollback`.execute(connections.get());
      await sql`insert into kept (id) values (8)`.execute(connections.get());
      expect(await isolation.rollback()).toEqual({ ended: true });
      expect(await rows()).toBe(1);
    },
  );

  it.runIf(driver === 'pgsql').each(['commit; begin', 'commit and chain', 'end and chain', 'end', 'abort'])(
    'reports a transaction that raw `%s` replaced or ended as ended',
    async (text) => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (7)`.execute(connections.get());
      for (const statement of text.split('; ')) await sql.raw(statement).execute(connections.get());
      expect(await isolation.rollback()).toEqual({ ended: true });
    },
  );

  it.runIf(driver === 'pgsql')(
    'reports a commit that began a new transaction in which a statement failed as ended: the row before the commit is kept',
    async () => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (9)`.execute(connections.get());
      await sql`commit`.execute(connections.get());
      await sql`begin`.execute(connections.get());
      await sql`select * from no_such_table`.execute(connections.get()).then(
        () => expect.unreachable('the statement must fail'),
        () => undefined,
      );
      expect(await isolation.rollback()).toEqual({ ended: true });
      expect(await rows()).toBe(1);
    },
  );

  it.runIf(driver === 'sqlite').each([
    ['commit; begin', ['commit', 'begin']],
    ['commit; begin; insert', ['commit', 'begin', 'insert into kept (id) values (11)']],
    ['commit; begin; a failing statement', ['commit', 'begin', 'select * from no_such_table']],
  ] as const)(
    'reports a transaction that raw `%s` replaced as ended: the row before the commit is kept',
    async (_name, statements) => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (10)`.execute(connections.get());
      for (const statement of statements) {
        // Only the statement that is meant to fail may fail: `commit` and `begin` prove the new transaction opened.
        if (statement.includes('no_such_table'))
          await sql
            .raw(statement)
            .execute(connections.get())
            .then(
              () => expect.unreachable('the statement must fail'),
              () => undefined,
            );
        else await sql.raw(statement).execute(connections.get());
      }

      expect(await isolation.rollback()).toEqual({ ended: true });
      expect((await sql<{ id: number }>`select id from kept`.execute(connections.get())).rows.map((row) => row.id)).toEqual([10]);
    },
  );

  it.runIf(driver === 'pgsql')(
    'reports a transaction that a failed statement aborted as not ended: the rollback undoes it',
    async () => {
      isolation = await connections.isolate();
      await sql`insert into kept (id) values (5)`.execute(connections.get());
      await sql`select * from no_such_table`.execute(connections.get()).then(
        () => expect.unreachable('the statement must fail'),
        () => undefined,
      );
      expect(await isolation.rollback()).toEqual({ ended: false });
      expect(await rows()).toBe(0);
    },
  );

  it('reports not ended again for a transaction that began after one that was ended', async () => {
    const isolation = await connections.isolate();

    await sql`insert into kept (id) values (3)`.execute(connections.get());
    expect(await isolation.rollback()).toEqual({ ended: false });
    expect(await rows()).toBe(0);
  });
});

describe.each(drivers)('the rollback of an isolated connection that was closed first, on %s', (driver) => {
  it(
    driver === 'mysql'
      ? 'still reports a transaction that raw schema SQL committed before the connections were closed'
      : 'reports not ended',
    async () => {
      const { connections, close } = await freshConnections(driver, { managed: false });

      try {
        await connections
          .get()
          .schema.createTable('kept')
          .addColumn('id', 'integer', (column) => column.primaryKey())
          .execute();
        const isolation = await connections.isolate();

        await sql`insert into kept (id) values (1)`.execute(connections.get());
        await sql`create table scratch (id integer)`.execute(connections.get());
        await connections.destroy();
        expect(await isolation.rollback()).toEqual({ ended: driver === 'mysql' });
      } finally {
        await close();
      }
    },
  );
});

describe('the rollback of an isolated connection on sqlite that was closed after a raw commit', () => {
  it('reports the transaction as ended, and closing does not fail', async () => {
    const { connections, close } = await freshConnections('sqlite', { managed: false });

    try {
      await connections
        .get()
        .schema.createTable('kept')
        .addColumn('id', 'integer', (column) => column.primaryKey())
        .execute();
      const isolation = await connections.isolate();

      await sql`insert into kept (id) values (1)`.execute(connections.get());
      await sql`commit`.execute(connections.get());
      await connections.destroy();
      expect(await isolation.rollback()).toEqual({ ended: true });
    } finally {
      await close();
    }
  });
});

describe.runIf(drivers.includes('pgsql' as never))(
  'the rollback of an isolated connection that was closed after a raw commit, on pgsql',
  () => {
    it('still reports the transaction as ended', async () => {
      const { connections, close } = await freshConnections('pgsql', { managed: false });

      try {
        await connections
          .get()
          .schema.createTable('kept')
          .addColumn('id', 'integer', (column) => column.primaryKey())
          .execute();
        const isolation = await connections.isolate();

        await sql`insert into kept (id) values (1)`.execute(connections.get());
        await sql`commit`.execute(connections.get());
        await connections.destroy();
        expect(await isolation.rollback()).toEqual({ ended: true });
      } finally {
        await close();
      }
    });
  },
);

describe.runIf(drivers.includes('pgsql' as never))(
  'the rollback of an isolated connection while the connections are still closing, on pgsql',
  () => {
    it('reports a transaction that a raw commit ended when destroy() was not awaited before the rollback', async () => {
      const { connections, close } = await freshConnections('pgsql', { managed: false });

      try {
        await connections
          .get()
          .schema.createTable('kept')
          .addColumn('id', 'integer', (column) => column.primaryKey())
          .execute();
        const isolation = await connections.isolate();

        await sql`insert into kept (id) values (1)`.execute(connections.get());
        await sql`commit`.execute(connections.get());
        const destroying = connections.destroy();

        await new Promise((resolve) => setImmediate(resolve));
        expect(await isolation.rollback()).toEqual({ ended: true });
        await destroying;
      } finally {
        await close();
      }
    });
  },
);

describe.runIf(drivers.includes('mysql' as never))(
  'the rollback of an isolated connection while the connections are still closing',
  () => {
    it('reports a transaction that MySQL committed when destroy() was not awaited before the rollback, and the state was still unknown', async () => {
      const { connections, close } = await freshConnections('mysql', { managed: false });

      try {
        await connections
          .get()
          .schema.createTable('kept')
          .addColumn('id', 'integer', (column) => column.primaryKey())
          .execute();
        await sql`create table scratch (id integer)`.execute(connections.get());
        const isolation = await connections.isolate();

        await sql`insert into kept (id) values (1)`.execute(connections.get());
        // The failed statement commits the transaction on MySQL and leaves its state unknown: the rollback asks the server first, so it reports late.
        await sql`create table scratch (id integer)`.execute(connections.get()).then(
          () => expect.unreachable('the second create table must fail'),
          () => undefined,
        );
        const destroying = connections.destroy();

        // The close takes the transaction over, and its rollback is still on its way to the server.
        await new Promise((resolve) => setImmediate(resolve));
        expect(await isolation.rollback()).toEqual({ ended: true });
        await destroying;
      } finally {
        await close();
      }
    });
  },
);
