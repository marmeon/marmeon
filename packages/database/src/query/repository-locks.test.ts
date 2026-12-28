import type { Application } from '@marmeon/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { crewModules, type CrewTables, type Loose, seedCrews } from '../__fixtures__/crews.ts';
import { drivers, freshConnections, silent } from '../__fixtures__/databases.ts';
import { Connections, Migrator, sql } from '../index.ts';
import { Repository } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

class NorthSailors extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
  override query() {
    return super.query().where((sailor) => sailor.crew_id.eq(1));
  }
}

const GONE = new Date('2026-01-01T00:00:00Z');

describe.each(drivers.filter((driver) => driver !== 'sqlite'))('a write by id beside another connection, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let north: Loose;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules: crewModules(driver), root: '/' } as unknown as Application, connections).migrate();
    await seedCrews(connections.get(), driver);
    north = new NorthSailors(connections) as unknown as Loose;
    await north.count!();
  });
  afterAll(() => close());
  beforeEach(async () => {
    const db = connections.get<any>();

    await sql`delete from sailors where id > 10`.execute(db);
    await db
      .insertInto('sailors')
      .values([
        { id: 11, crew_id: 1, name: 'Di', pin: 'p' },
        { id: 12, crew_id: 1, name: 'Ed', pin: 'p', deleted_at: GONE },
      ])
      .execute();
  });

  /** Until a statement of this test's database waits for a lock. */
  async function waiting(): Promise<void> {
    const count =
      driver === 'pgsql'
        ? sql<{
            n: number;
          }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
        : sql<{
            n: number;
          }>`select count(*) as n from performance_schema.data_lock_waits w join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`;

    for (let tries = 0; tries < 200; tries++) {
      if (Number((await count.execute(connections.get())).rows[0]!.n) > 0) return;
      await sleep(25);
    }

    throw new Error('Nothing waits for a lock.');
  }

  const stored = async (id: number) =>
    (
      await sql<Record<string, unknown>>`select id, crew_id, name, deleted_at from sailors where id = ${id}`.execute(
        connections.get<any>(),
      )
    ).rows[0];

  const writes: readonly (readonly [string, number, (repository: Loose, id: number) => Promise<unknown>, unknown])[] = [
    ['update()', 11, (repository, id) => repository.update!(id, { name: 'mine' }), undefined],
    ['delete()', 11, (repository, id) => repository.delete!(id), false],
    ['forceDelete()', 11, (repository, id) => repository.forceDelete!(id), false],
    ['restore()', 12, (repository, id) => repository.restore!(id), false],
  ];

  it.each(writes)(
    '%s waits for the one that moves the row out of the repository, and then leaves it alone',
    async (_name, id, write, none) => {
      const before = await stored(id);
      let written: Promise<unknown> | undefined;

      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          await sql`update sailors set crew_id = 2 where id = ${id}`.execute(trx);
          // Outside of the transaction, on a connection of its own.
          written = write(north, id);
          await waiting();
        });

      expect(await written).toEqual(none);
      expect(await stored(id)).toEqual({ ...before, crew_id: 2 });
    },
  );

  it.each(writes)('%s holds the row from its read to its end', async (_name, id, write) => {
    // A repository bound to a connection that is no transaction opens one of its own too.
    for (const repository of [north, north.using!(connections.get()) as Loose]) {
      const outside = AsyncLocalStorage.snapshot();
      const order: string[] = [];
      let moved: Promise<unknown> | undefined;

      const stop = connections.onQuery(({ sql: text }) => {
        if (text.endsWith(' for update'))
          // Called where the transaction of the write is open, which `connections.get()` would join.
          moved ??= outside(() =>
            sql`update sailors set crew_id = 2 where id = ${id}`.execute(connections.get()).then(() => order.push('moved')),
          );
        else if (/^(?:update|delete)/.test(text) && !text.startsWith('update sailors set crew_id')) order.push('written');
      });

      try {
        await write(repository, id);
        await moved;
      } finally {
        stop();
      }

      expect(order).toEqual(['written', 'moved']);
      await sql`delete from sailors where id = ${id}`.execute(connections.get());
      await connections
        .get<any>()
        .insertInto('sailors')
        .values({ id, crew_id: 1, name: `again ${id}`, pin: 'p', deleted_at: id === 12 ? GONE : null })
        .execute();
    }
  });
});

// SQLite has no row locks: a transaction takes the one lock of the file before its first statement.
it('a write by id keeps another process from the row between its read and its end, on sqlite', async () => {
  const database = join(tempDir('marmeon-repository-locks-'), 'app.db');
  const connections = new Connections({ connections: { default: { driver: 'sqlite', database } }, root: '/', logger: silent });
  const other = new DatabaseSync(database, { timeout: 0 });
  const refused: unknown[] = [];

  try {
    await new Migrator({ modules: crewModules('sqlite'), root: '/' } as unknown as Application, connections).migrate();
    await seedCrews(connections.get(), 'sqlite');
    const north = new NorthSailors(connections) as unknown as Loose;

    await north.count!();
    connections.onQuery(({ sql: text }) => {
      if (!text.includes('__marmeon_key')) return;
      try {
        other.exec('update sailors set crew_id = 2 where id = 1');
      } catch (error) {
        refused.push((error as Error).message);
      }
    });
    for (const write of [
      () => north.update!(1, { name: 'mine' }),
      () => north.delete!(1),
      () => north.restore!(1),
      () => north.forceDelete!(1),
    ])
      expect(await write()).toBeTruthy();
    expect(refused).toEqual(Array(4).fill('database is locked'));
  } finally {
    other.close();
    await connections.destroy();
  }
});
