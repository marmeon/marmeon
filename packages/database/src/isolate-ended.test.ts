import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driversWithMysql, freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './index.ts';

// What `isolate().rollback()` says of the transaction it undoes. The MySQL cases run with MARMEON_TEST_MYSQL_URL (`pnpm test:mysql`).

describe.each(driversWithMysql)('the rollback of an isolated connection on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await connections.get().schema.createTable('kept').addColumn('id', 'integer', (column) => column.primaryKey()).execute();
  });
  afterAll(async () => close());

  const rows = async () => (await sql<{ id: number }>`select id from kept`.execute(connections.get())).rows.length;

  it('reports a transaction that its own statements left open as not ended', async () => {
    const isolation = await connections.isolate();
    await sql`insert into kept (id) values (1)`.execute(connections.get());
    expect(await isolation.rollback()).toEqual({ ended: false });
    expect(await rows()).toBe(0);
  });

  it(driver === 'mysql' ? 'reports a transaction that raw schema SQL committed as ended: the rows of the test are kept' : 'reports a transaction after raw schema SQL as not ended: it is undone with the rest', async () => {
    const isolation = await connections.isolate();
    await sql`insert into kept (id) values (2)`.execute(connections.get());
    await sql`create table scratch (id integer)`.execute(connections.get());
    expect(await isolation.rollback()).toEqual({ ended: driver === 'mysql' });
    expect(await rows()).toBe(driver === 'mysql' ? 1 : 0);
    await sql`drop table if exists scratch`.execute(connections.get());
    await sql`delete from kept`.execute(connections.get());
  });

  it('reports not ended again for a transaction that began after one that was ended', async () => {
    const isolation = await connections.isolate();
    await sql`insert into kept (id) values (3)`.execute(connections.get());
    expect(await isolation.rollback()).toEqual({ ended: false });
    expect(await rows()).toBe(0);
  });
});

describe.each(driversWithMysql)('the rollback of an isolated connection that was closed first, on %s', (driver) => {
  it(driver === 'mysql' ? 'still reports a transaction that raw schema SQL committed before the connections were closed' : 'reports not ended', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });
    try {
      await connections.get().schema.createTable('kept').addColumn('id', 'integer', (column) => column.primaryKey()).execute();
      const isolation = await connections.isolate();
      await sql`insert into kept (id) values (1)`.execute(connections.get());
      await sql`create table scratch (id integer)`.execute(connections.get());
      await connections.destroy();
      expect(await isolation.rollback()).toEqual({ ended: driver === 'mysql' });
    } finally {
      await close();
    }
  });
});

describe.runIf(driversWithMysql.includes('mysql' as never))('the rollback of an isolated connection while the connections are still closing', () => {
  it('reports a transaction that MySQL committed when destroy() was not awaited before the rollback, and the state was still unknown', async () => {
    const { connections, close } = await freshConnections('mysql', { managed: false });
    try {
      await connections.get().schema.createTable('kept').addColumn('id', 'integer', (column) => column.primaryKey()).execute();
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
});
