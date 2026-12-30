import type { Application } from '@marmeon/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { tempDir, workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { crewModules, type CrewTables, type Loose, seedCrews } from '../__fixtures__/crews.ts';
import { drivers, freshConnections, silent } from '../__fixtures__/databases.ts';
import { Connections, Migrator, RecordNotFoundError, sql } from '../index.ts';
import { widen, widenedModule, type WidenedTables } from './__fixtures__/widened.ts';
import { and, exists, has, Repository } from './index.ts';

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
    await new Migrator(
      { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-locks-') } as unknown as Application,
      connections,
    ).migrate();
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
    await new Migrator(
      { modules: crewModules('sqlite'), root: workspaceTempDir('marmeon-query-locks-') } as unknown as Application,
      connections,
    ).migrate();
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

// Two scopes that ask another table, and one that asks its own.
class NamedByExists extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
  override query() {
    return super
      .query()
      .where((sailor) => exists(this.db.from('crews').where((crew) => and(crew.id.eq(sailor.crew_id), crew.name.eq('north')))));
  }
}
class NamedByHas extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
  override query() {
    return super
      .query()
      .where((sailor) => has(sailor as never, 'crew' as never, (q: any) => q.where((crew: any) => crew.name.eq('north'))));
  }
}
class OfItsOwnTable extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
  override query() {
    return super.query().where((sailor) =>
      exists(
        this.db
          .from({ o: 'sailors' })
          .where(({ o }) => and(o.id.eq(sailor.id), o.crew_id.eq(1)))
          .select(({ o }) => ({ id: o.id })),
      ),
    );
  }
}

// Crews that another table gives the repository.
class SailedByExists extends Repository<'crews', CrewTables> {
  static table = 'crews' as const;
  override query() {
    return super
      .query()
      .where((crew) => exists(this.db.from('sailors').where((sailor) => and(sailor.crew_id.eq(crew.id), sailor.name.eq('Di')))));
  }
}
class SailedByHas extends Repository<'crews', CrewTables> {
  static table = 'crews' as const;
  override query() {
    return super
      .query()
      .where((crew) => has(crew as never, 'sailors' as never, (q: any) => q.where((sailor: any) => sailor.name.eq('Di'))));
  }
}

const scopedWrites: readonly (readonly [string, number, (repository: Loose, id: number) => Promise<unknown>, unknown])[] = [
  ['update()', 11, (repository, id) => repository.update!(id, { name: 'mine' }), undefined],
  ['tryUpdate()', 11, (repository, id) => repository.tryUpdate!(id, { name: 'mine' }), { ok: false, error: { kind: 'missing' } }],
  ['delete()', 11, (repository, id) => repository.delete!(id), false],
  ['forceDelete()', 11, (repository, id) => repository.forceDelete!(id), false],
  ['restore()', 12, (repository, id) => repository.restore!(id), false],
];

describe.each(drivers.filter((driver) => driver !== 'sqlite'))(
  'a write by id whose scope asks for another table, on %s',
  (driver) => {
    let connections: Connections;
    let close: () => Promise<void>;
    let repositories: Loose[];

    beforeAll(async () => {
      ({ connections, close } = await freshConnections(driver));
      await new Migrator(
        {
          modules: [...crewModules(driver), widenedModule],
          root: workspaceTempDir('marmeon-query-locks-'),
        } as unknown as Application,
        connections,
      ).migrate();
      await widen(connections, driver);
      await seedCrews(connections.get(), driver);
      repositories = [new NamedByExists(connections), new NamedByHas(connections)] as unknown as Loose[];
      for (const repository of repositories) await repository.count!();
    });
    afterAll(() => close());
    beforeEach(async () => {
      const db = connections.get<any>();

      await sql`delete from sailors where id > 10`.execute(db);
      await sql`delete from widened`.execute(db);
      await sql`update crews set name = 'north' where id = 1`.execute(db);
      await db
        .insertInto('sailors')
        .values([
          { id: 11, crew_id: 1, name: 'Di', pin: 'p' },
          { id: 12, crew_id: 1, name: 'Ed', pin: 'p', deleted_at: GONE },
        ])
        .execute();
    });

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

    it.each(scopedWrites)(
      '%s changes nothing where the other table changed while it waited for the row',
      async (_name, id, write, none) => {
        for (const repository of repositories) {
          const before = await stored(id);
          let written: Promise<unknown> | undefined;

          await sql`update crews set name = 'north' where id = 1`.execute(connections.get());
          await connections
            .get<any>()
            .transaction()
            .execute(async (trx) => {
              await sql`select * from sailors where id = ${id} for update`.execute(trx);
              await sql`update crews set name = 'gone' where id = 1`.execute(trx);
              written = write(repository, id);
              await waiting();
            });

          expect(await written).toEqual(none);
          expect(await stored(id)).toEqual(before);
        }
      },
    );

    it.each(scopedWrites)(
      '%s changes nothing where the other table changed before it, in a transaction with an older snapshot',
      async (_name, id, write, none) => {
        for (const repository of repositories) {
          const before = await stored(id);
          const outside = AsyncLocalStorage.snapshot();

          await sql`update crews set name = 'north' where id = 1`.execute(connections.get());
          const written = await connections.transaction(async () => {
            await sql`select count(*) from crews`.execute(connections.get());
            await outside(() => sql`update crews set name = 'gone' where id = 1`.execute(connections.get()));

            return write(repository, id);
          });

          expect(written).toEqual(none);
          expect(await stored(id)).toEqual(before);
        }
      },
    );

    it.each(scopedWrites)('%s works in four calls at once where the scope reads its own table', async (_name, _id, own) => {
      // The names are unique, so the updates of two rows set another column.
      const write = _name.endsWith('pdate()')
        ? (repository: Loose, id: number) => repository[_name.slice(0, -2)]!(id, { aboard: true })
        : own;
      const repository = new OfItsOwnTable(connections) as unknown as Loose;

      for (let round = 0; round < 6; round++) {
        await sql`delete from sailors where id > 10`.execute(connections.get());
        await connections
          .get<any>()
          .insertInto('sailors')
          .values(
            [21, 22].map((id) => ({
              id,
              crew_id: 1,
              name: `n${id}`,
              pin: 'p',
              deleted_at: _name === 'restore()' ? GONE : null,
            })),
          )
          .execute();
        await expect(Promise.all([21, 22, 22, 21].map((id) => write(repository, id)))).resolves.toHaveLength(4);
      }
    });

    const linked = async () => (await sql`select id from sailors where name = 'Una'`.execute(connections.get())).rows.length;
    const link = (repository: Loose) => repository.relation!(1, 'sailors').create({ id: 30, name: 'Una', pin: 'p' });
    const crews = () => [new SailedByExists(connections), new SailedByHas(connections)] as unknown as Loose[];
    const renamed = (name: string, db: any) => sql`update sailors set name = ${name} where id = 11`.execute(db);

    it('relation() writes no link where the other table changed while it waited for the row', async () => {
      for (const repository of crews()) {
        await repository.count!();
        await renamed('Di', connections.get());
        let written: Promise<unknown> | undefined;

        await connections
          .get<any>()
          .transaction()
          .execute(async (trx) => {
            await sql`select * from crews where id = 1 for update`.execute(trx);
            await renamed('gone', trx);
            written = link(repository).catch((error: unknown) => error);
            await waiting();
          });

        expect(await written).toBeInstanceOf(RecordNotFoundError);
        expect(await linked()).toBe(0);
      }
    });

    it('relation() writes no link where the other table changed before it, in a transaction with an older snapshot', async () => {
      for (const repository of crews()) {
        const outside = AsyncLocalStorage.snapshot();

        await repository.count!();
        await renamed('Di', connections.get());
        const written = await connections
          .transaction(async () => {
            await sql`select count(*) from sailors`.execute(connections.get());
            await outside(() => renamed('gone', connections.get()));

            return link(repository);
          })
          .catch((error: unknown) => error);

        expect(written).toBeInstanceOf(RecordNotFoundError);
        expect(await linked()).toBe(0);
      }
    });

    it('relation() works in four calls at once where the scope reads its own table', async () => {
      class OfItsOwnCrews extends Repository<'crews', CrewTables> {
        static table = 'crews' as const;
        override query() {
          return super.query().where((crew) =>
            exists(
              this.db
                .from({ o: 'crews' })
                .where(({ o }) => and(o.id.eq(crew.id), o.name.ne('gone')))
                .select(({ o }) => ({ id: o.id })),
            ),
          );
        }
      }
      const repository = new OfItsOwnCrews(connections) as unknown as Loose;

      for (let round = 0; round < 6; round++) {
        await sql`delete from sailors where id > 10`.execute(connections.get());
        const calls = [1, 2, 2, 1].map((crew, at) =>
          repository.relation!(crew, 'sailors').create({ id: 30 + at, name: `n${at}`, pin: 'p' }),
        );

        await expect(Promise.all(calls)).resolves.toHaveLength(4);
      }
    });

    it.runIf(driver === 'pgsql')('rolls back where a second row of the key joins the scope while the write waits', async () => {
      class Widened extends Repository<'widened', WidenedTables> {
        static table = 'widened' as const;
        override query() {
          return super.query().where((row) => row.name.ne('theirs'));
        }
      }
      const repository = new Widened(connections) as unknown as Loose;
      const rows = async () =>
        (await sql`select tenant_id, name from widened order by tenant_id`.execute(connections.get())).rows;
      let written: Promise<unknown> | undefined;

      await sql`insert into widened (id, tenant_id, name) values (1, 1, 'a')`.execute(connections.get());
      await repository.count!();
      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          await sql`select * from widened where tenant_id = 1 for update`.execute(trx);
          written = repository.update!(1, { name: 'mine' }).catch((error: unknown) => error);
          await waiting();
          // A statement that was started before does not see it; the write that follows does.
          await sql`insert into widened (id, tenant_id, name) values (1, 2, 'b')`.execute(trx);
        });

      expect(await written).toBeInstanceOf(TypeError);
      expect(((await written) as Error).message).toBe(
        'update() would have changed 2 rows of widened for one value of its primary key, so it was rolled back.',
      );
      expect(await rows()).toEqual([
        { tenant_id: 1, name: 'a' },
        { tenant_id: 2, name: 'b' },
      ]);
    });
  },
);
