import type { Application } from '@marmeon/core';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { HOLDS_VALUE } from '@marmeon/validation/internal';
import {
  Berths as KyselyBerths,
  crewModules,
  type CrewTables,
  type Loose,
  PORT,
  Lockers as KyselyLockers,
  Ports as KyselyPorts,
  Sailors as KyselySailors,
  seedCrews,
  Tariffs as KyselyTariffs,
} from '../__fixtures__/crews.ts';
import { appOf, drivers, freshConnections, freshDatabase, silent, unfresh } from '../__fixtures__/databases.ts';
import { databaseSolutions } from '../solutions.ts';
import {
  type Generated,
  Migrator,
  RecordNotFoundError,
  type Timestamp,
  Repository as KyselyRepository,
  type Secret,
  sql as kyselySql,
  Connections,
} from '../index.ts';
import { kin, type KinTables } from './__fixtures__/kin.ts';
import { widen, widenedModule, type WidenedTables } from './__fixtures__/widened.ts';
import { migrated } from './__fixtures__/written.ts';
import { cteNode, select, source } from './nodes.ts';
import { conditionsOnly } from './repository-query.ts';
import { all, and, constant, databaseOf, exists, has, not, or, paginate, related, Repository, sql } from './index.ts';

class Sailors extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
}
class Crews extends Repository<'crews', CrewTables> {
  static table = 'crews' as const;
}
class Ports extends Repository<'ports', CrewTables> {
  static table = 'ports' as const;
}
class Tariffs extends Repository<'tariffs', CrewTables> {
  static table = 'tariffs' as const;
}
class Berths extends Repository<'berths', CrewTables> {
  static table = 'berths' as const;
}
class Lockers extends Repository<'lockers', CrewTables> {
  static table = 'lockers' as const;
}
class Tolls extends Repository<'tolls', CrewTables> {
  static table = 'tolls' as const;
}

/** A crew's view: an OR in it, so a condition that is added without parentheses would let others in. */
class NorthSailors extends Sailors {
  override query() {
    return super.query().where((sailor) => or(sailor.crew_id.eq(1), sailor.crew_id.eq(-1)));
  }
}
class NorthCrews extends Crews {
  override query() {
    return super.query().where((crew) => crew.id.eq(1));
  }
}

// Three ways a scope is a value of the object. Every one of them is set to crew 1 after the repository is built and bound.
let asked = 0;

/** A copy has the same number of conditions, with another value. A relation and a subquery are part of the scope. */
class OtherCrew extends Sailors {
  crew = 2;
  override query() {
    asked++;

    return super
      .query()
      .where((s) =>
        and(
          s.crew_id.eq(this.crew),
          has(s as never, 'crew' as never),
          exists(this.db.from('crews').where((c) => c.id.eq(s.crew_id))),
        ),
      );
  }
}
/** A copy has no condition at all. */
class FieldCrew extends Sailors {
  crew: number | undefined;
  override query() {
    const { crew } = this;

    asked++;

    return crew === undefined ? super.query() : super.query().where((s) => s.crew_id.eq(crew));
  }
}
/** A condition of the class, and one more for what was assigned. */
class OwnerCrew extends Sailors {
  crew: number | undefined;
  override query() {
    const { crew } = this;
    const base = super.query().where((s) => s.id.lt(100));

    asked++;

    return crew === undefined ? base : base.where((s) => s.crew_id.eq(crew));
  }
}
const assigned = [
  ['the same number of conditions', OtherCrew],
  ['a condition from a field', FieldCrew],
  ['a class condition and a field', OwnerCrew],
] as const;

function crewOne<R extends OtherCrew | FieldCrew | OwnerCrew>(repository: R): R {
  repository.crew = 1;

  return repository;
}

const loose = (repository: object) => repository as unknown as Loose;
const GONE = new Date('2026-01-01T00:00:00Z');
const ctx = {} as never;
const scoped = (id: number) => ({ ctx, scope: { param: 'crew', parent: { id }, column: 'crew_id' } });

function missing(error: unknown): undefined {
  if (!(error instanceof RecordNotFoundError)) throw error;
}

async function collected<R>(batches: AsyncIterable<R[]>): Promise<R[]> {
  const rows: R[] = [];

  for await (const batch of batches) rows.push(...batch);

  return rows;
}

// The Postgres and MySQL cases run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('a repository of the query builder on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  /** The statements, but those that begin or end a transaction. */
  let sent: string[] = [];
  let sailors: Loose;
  let north: Loose;

  const stored = async (id: number) =>
    (await connections.get<any>().withoutPlugins().selectFrom('sailors').selectAll().where('id', '=', id).execute())[0];
  const seedWritten = async () => {
    const db = connections.get<any>();

    await kyselySql`delete from sailors where id > 10`.execute(db);
    await db
      .insertInto('sailors')
      .values([
        { id: 11, crew_id: 1, name: 'Di', pin: 'p' },
        { id: 12, crew_id: 2, name: 'Ed', pin: 'p' },
        { id: 13, crew_id: 1, name: 'Fay', pin: 'p', deleted_at: new Date('2026-01-01T00:00:00Z') },
        { id: 14, crew_id: 2, name: 'Gus', pin: 'p', deleted_at: new Date('2026-01-01T00:00:00Z') },
      ])
      .execute();
    sent = [];
  };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator(
      { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
      connections,
    ).migrate();
    await seedCrews(connections.get(), driver);
    await connections
      .get<any>()
      .insertInto('sailors')
      .values({ id: 4, crew_id: 1, name: 'Zed', pin: 'pin-4', deleted_at: new Date('2026-01-01T00:00:00Z') })
      .execute();
    sailors = loose(new Sailors(connections));
    north = loose(new NorthSailors(connections));
    connections.onQuery(({ sql: text }) => {
      if (!/^(?:begin|commit|rollback|savepoint|release|start)/i.test(text)) sent.push(text);
    });
  });
  afterAll(() => close());
  beforeEach(async () => {
    await kyselySql`delete from sailors where id > 10`.execute(connections.get());
    sent = [];
  });

  describe('soft-deleted rows', () => {
    it('are not in query(), and are with withTrashed() and on the database itself', async () => {
      const repository = new Sailors(connections);

      expect((await repository.query().rows()).map(({ id }) => id).toSorted()).toEqual([1, 2, 3]);
      expect((await repository.query().withTrashed().rows()).map(({ id }) => id).toSorted()).toEqual([1, 2, 3, 4]);
      expect(await databaseOf<CrewTables>(connections).from('sailors').rows()).toHaveLength(4);
      expect(await repository.count()).toBe(3);
      expect(await loose(repository).find!(4)).toBeUndefined();
      expect((await repository.paginate(repository.query())).meta.total).toBe(3);
      expect(await collected(repository.chunk(2))).toHaveLength(3);
      expect(await collected(repository.chunk(2, (query) => query.withTrashed()))).toHaveLength(4);
    });

    it('are left out by the first query of a process and in a transaction of its own', async () => {
      const repository = new Sailors(connections);
      const known = unfresh(connections);

      try {
        expect(await repository.query().rows()).toHaveLength(3);
      } finally {
        known();
      }

      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(await repository.using(trx).query().rows()).toHaveLength(3);
          expect(await repository.using(trx).count()).toBe(3);
        });
    });

    it('withTrashed() keeps every other condition', async () => {
      const rows = await new NorthSailors(connections).query().withTrashed().rows();

      expect(rows.map(({ id }) => id).toSorted()).toEqual([1, 2, 4]);
    });

    it('a table without soft deletes has every row, with and without withTrashed()', async () => {
      expect(await new Tariffs(connections).query().rows()).toHaveLength(2);
      expect(await new Tariffs(connections).query().withTrashed().rows()).toHaveLength(2);
    });

    it('are left out of a query that is part of another one', async () => {
      const repository = new Sailors(connections);
      const db = databaseOf<CrewTables>(connections);

      expect(
        await db
          .from({ s: repository.query().select((s) => ({ id: s.id })) })
          .select(({ s }) => ({ id: s.id }))
          .rows(),
      ).toHaveLength(3);
      expect(
        await db
          .from('crews')
          .where((crew) => exists(repository.query().where((s) => and(s.crew_id.eq(crew.id), s.name.eq('Zed')))))
          .rows(),
      ).toHaveLength(0);
      expect(
        await db
          .from('crews')
          .where((crew) =>
            exists(
              repository
                .query()
                .withTrashed()
                .where((s) => and(s.crew_id.eq(crew.id), s.name.eq('Zed'))),
            ),
          )
          .rows(),
      ).toHaveLength(1);
    });
  });

  it('a write that asks a repository only for some row changes every row, so it is refused', async () => {
    const repository = new Sailors(connections);
    const db = databaseOf<CrewTables>(connections);

    await expect(
      db
        .update('crews')
        .set({ name: 'x' })
        .where(() => exists(repository.query()))
        .run(),
    ).rejects.toThrow('every row');
    expect(
      await db
        .update('crews')
        .set({ name: 'south' })
        .where((crew) => and(crew.id.gt(1), exists(repository.query().where((s) => s.crew_id.eq(crew.id)))))
        .run(),
    ).toBe(1);
  });

  const reads: readonly (readonly [string, (repository: Loose, id: number, name: string) => Promise<unknown>])[] = [
    ['find()', (repository, id) => repository.find!(id)],
    ['findOrFail()', (repository, id) => repository.findOrFail!(id)],
    ['findOrFail() with a relation', (repository, id) => repository.findOrFail!(id, { with: ['crew'] })],
    ['exists()', (repository, id) => repository.exists!(id)],
    ['findBy()', (repository, _id, name) => repository.findBy!('name', name)],
    ['firstWhere()', (repository, id, name) => repository.firstWhere!({ id, name, deleted_at: null })],
    ['resolveRouteBinding()', (repository, id) => repository.resolveRouteBinding!(String(id), { ctx })],
    [
      'resolveRouteBinding() with a scope',
      (repository, id) => repository.resolveRouteBinding!(String(id), scoped(id === 3 ? 2 : 1)),
    ],
    ['findByRouteKey()', (repository, id) => repository.findByRouteKey!(String(id))],
  ];

  // Rows 11 and 13 are the crew's, 12 and 14 those of another one; 13 and 14 are soft-deleted.
  const writes: readonly (readonly [string, number, number, (repository: Loose, id: number) => Promise<unknown>, unknown])[] = [
    ['update()', 11, 12, (repository, id) => repository.update!(id, { name: `new ${id}` }), undefined],
    [
      'tryUpdate()',
      11,
      12,
      async (repository, id) => {
        const result = await repository.tryUpdate!(id, { name: `new ${id}` });

        return result.ok ? result.value : result.error;
      },
      { kind: 'missing' },
    ],
    ['delete()', 11, 12, (repository, id) => repository.delete!(id), false],
    ['forceDelete()', 11, 12, (repository, id) => repository.forceDelete!(id), false],
    ['forceDelete() of a soft-deleted row', 13, 14, (repository, id) => repository.forceDelete!(id), false],
    ['restore()', 13, 14, (repository, id) => repository.restore!(id), false],
  ];

  describe('an overridden query()', () => {
    describe.each(['a connection', 'using(trx)', 'a schema not known yet'])('on %s', (place) => {
      const at = async <R>(run: (repository: Loose) => Promise<R>): Promise<R> => {
        if (place === 'using(trx)')
          return connections
            .get<any>()
            .transaction()
            .execute((trx) => run(north.using!(trx) as Loose));
        const known = place === 'a connection' ? () => undefined : unfresh(connections);

        try {
          return await run(north);
        } finally {
          known();
        }
      };

      it.each(reads)('narrows %s', async (_name, read) => {
        expect(await read(sailors, 3, 'Cy')).toBeTruthy();
        expect(await at((repository) => read(repository, 1, 'Ada'))).toBeTruthy();
        expect([undefined, false]).toContain(await at((repository) => read(repository, 3, 'Cy').catch(missing)));
      });

      it('narrows pluck(), count(), chunk() and paginate()', async () => {
        expect(((await at((repository) => repository.pluck!('name'))) as string[]).toSorted()).toEqual(['Ada', 'Bo']);
        expect(await at((repository) => repository.count!())).toBe(2);
        expect(await at((repository) => collected(repository.chunk!(1)))).toHaveLength(2);
        expect(
          await at((repository) =>
            collected(repository.chunk!(1, (query: any) => query.where((s: any) => or(s.id.eq(3), s.id.eq(1))))),
          ),
        ).toHaveLength(1);
        expect(
          ((await at((repository) => repository.paginate!(repository.query!()))) as { meta: { total: number } }).meta.total,
        ).toBe(2);
      });
    });

    it('narrows the row a relation is written for, not the related rows', async () => {
      const crews = loose(new NorthCrews(connections));

      await expect(crews.relation!(2, 'sailors').create({ name: 'Una', pin: 'p' })).rejects.toBeInstanceOf(RecordNotFoundError);
      expect(await new Sailors(connections).findBy('name', 'Una')).toBeUndefined();
    });

    it.each(writes)('narrows %s: the row of another crew is as if it were not there', async (_name, own, other, write, none) => {
      for (const place of ['alone', 'using', 'joined', 'bound to a connection'] as const) {
        await seedWritten();
        const before = [await stored(own), await stored(other)];
        const at = <R>(run: (repository: Loose) => Promise<R>): Promise<R> =>
          place === 'alone'
            ? run(north)
            : place === 'bound to a connection'
              ? run(north.using!(connections.get()) as Loose)
              : place === 'joined'
                ? connections.transaction(() => run(north))
                : connections
                    .get<any>()
                    .transaction()
                    .execute((trx) => run(north.using!(trx) as Loose));

        expect(await at((repository) => write(repository, other))).toEqual(none);
        expect(await at((repository) => write(repository, 999))).toEqual(none);
        expect(await stored(other)).toEqual(before[1]);
        expect(await at((repository) => write(repository, own))).not.toEqual(none);
        expect(await stored(own)).not.toEqual(before[0]);
      }
    });

    it('an update may move the row out of the repository, and gives it as it is stored', async () => {
      await seedWritten();
      expect(await north.update!(11, { crew_id: 2 })).toMatchObject({ id: 11, crew_id: 2 });
      expect(await north.find!(11)).toBeUndefined();
      expect(await north.update!(11, { crew_id: 1 })).toBeUndefined();
      expect((await stored(11))!.crew_id).toBe(2);
    });

    it('may have an order, which count() leaves out', async () => {
      class Sorted extends NorthSailors {
        override query() {
          return super.query().orderBy((sailor) => sailor.name, 'desc');
        }
      }
      const sorted = loose(new Sorted(connections));

      expect(await sorted.count!()).toBe(2);
      expect(await sorted.pluck!('name')).toEqual(['Bo', 'Ada']);
      expect(await collected(sorted.chunk!(1))).toMatchObject([{ name: 'Ada' }, { name: 'Bo' }]);
    });

    it('does not narrow what is inserted', async () => {
      await seedWritten();
      expect(await north.insert!({ id: 15, crew_id: 2, name: 'Hal', pin: 'p' })).toMatchObject({ crew_id: 2 });
    });
  });

  describe('the conditions of a write and a read', () => {
    class Of extends Sailors {
      crew = 1;
      override query() {
        const { crew } = this;

        return super.query().where((s) => s.crew_id.eq(crew));
      }
    }

    it.each(writes)('%s keeps the conditions that held at the call', async (_name, own, _other, write, none) => {
      const repository = new Of(connections);

      await seedWritten();
      const running = write(loose(repository), own);

      repository.crew = 2;
      expect(await running).not.toEqual(none);
    });

    it.each(['of its connections', 'bound to one'])(
      'tryUpdate() of a repository %s keeps the conditions that held at the call, also with an update() of its own',
      async (place) => {
        class Own extends Of {
          override async update(...args: Parameters<Of['update']>) {
            await this.exists(args[0]);

            return super.update(...args);
          }
        }

        const base = new Own(connections);
        const repository = place === 'bound to one' ? (base.using(connections.get() as never) as Own) : base;
        const call = async (id: number) => {
          repository.crew = 1;
          const running = loose(repository).tryUpdate!(id, { name: `new ${id}` });

          repository.crew = 2;

          return running;
        };

        await seedWritten();
        expect(await call(12)).toMatchObject({ error: { kind: 'missing' } });
        expect((await stored(12))!.name).toBe('Ed');
        // A copy has the state the constructor gives, a repository of connections runs the override on itself and reads it later.
        if (place === 'bound to one') expect(await call(11)).toMatchObject({ ok: true });
      },
    );

    it.each([
      [1, true],
      [2, false],
    ])('relation() reads the row %i by the conditions that held at the call', async (id, own) => {
      class OfCrew extends Crews {
        port = 1;
        override query() {
          const { port } = this;

          return super.query().where((crew) => crew.id.eq(port));
        }
      }
      const repository = new OfCrew(connections);
      const writer = loose(repository).relation!(id, 'sailors');

      await seedWritten();
      repository.port = 2;
      const written = writer.create({ id: 90, name: 'Una', pin: 'p' });

      if (own) await expect(written).resolves.toBeTruthy();
      else await expect(written).rejects.toBeInstanceOf(RecordNotFoundError);
    });

    it.each(reads.filter(([name]) => !name.startsWith('resolveRouteBinding() with') && name !== 'findByRouteKey()'))(
      '%s keeps the conditions that held at the call',
      async (_name, read) => {
        const repository = new Of(connections);
        const running = read(loose(repository), 1, 'Ada');

        repository.crew = 2;
        expect(await running).toBeTruthy();
      },
    );
  });

  describe('what counts as narrowed', () => {
    const update = async (repository: object) => {
      await seedWritten();
      const row = await loose(repository).update!(12, { name: 'x' });

      return { row, statements: sent.length };
    };
    const own = (query: any) => query.where((s: any) => s.crew_id.eq(1));

    it('a query() that only calls super.query() writes with the statements of a class without one', async () => {
      class Same extends Sailors {
        override query() {
          return super.query();
        }
      }
      class Sorted extends Sailors {
        override query() {
          return super.query().orderBy((s) => s.name);
        }
      }
      const plain = await update(new Sailors(connections));

      expect(plain.row).toMatchObject({ name: 'x' });
      // One `update … returning`, with no read before it. MySQL locks and reads back, so there the texts are compared.
      if (driver !== 'mysql') expect(plain.statements).toBe(1);
      const texts = [...sent];

      expect(await update(new Same(connections))).toEqual(plain);
      expect(sent).toEqual(texts);
      expect(await update(new Sorted(connections))).toEqual(plain);
    });

    it('a class field, a class between and a prototype that is changed later narrow', async () => {
      class Field extends Sailors {
        override query = () => own(Sailors.prototype.query.call(this));
      }
      class Below extends NorthSailors {}
      class Patched extends Sailors {}

      expect((await update(new Field(connections))).row).toBeUndefined();
      expect((await update(new Below(connections))).row).toBeUndefined();
      const patched = new Patched(connections);

      expect((await update(patched)).row).toBeDefined();
      Patched.prototype.query = function (this: Patched) {
        return own(Sailors.prototype.query.call(this));
      };

      expect((await update(patched)).row).toBeUndefined();
    });

    it('using() refuses a copy that would lose what was assigned to the repository', async () => {
      class Of extends Sailors {
        crew: number | undefined;
        override query() {
          const { crew } = this;

          return crew === undefined ? super.query() : super.query().where((s) => s.crew_id.eq(crew));
        }
      }
      const repository = new Of(connections);

      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(await repository.using(trx).count()).toBeGreaterThan(2);
          repository.crew = 1;
          expect(() => repository.using(trx)).toThrow('Of.using() builds a new repository, and its query() no longer leaves out');
        });
    });

    it('a query() that throws, or is async, writes nothing', async () => {
      class Closed extends Sailors {
        override query(): never {
          throw new Error('closed');
        }
      }
      class Late extends Sailors {
        // @ts-expect-error -- a promise is no query
        override async query() {
          return 1;
        }
      }

      await seedWritten();
      for (const [Class, message] of [
        [Closed, 'closed'],
        [Late, 'Late.query() has to return a query of its own table'],
      ] as const)
        for (const write of ['update', 'delete', 'forceDelete', 'restore'])
          await expect(loose(new Class(connections as never))[write]!(12, { name: 'x' })).rejects.toThrow(message);
      expect(sent).toEqual([]);
      expect((await stored(12))!.name).toBe('Ed');
    });
  });

  describe('a scope assigned to the object', () => {
    const boundTo = (Class: (typeof assigned)[number][1]) =>
      crewOne(new Class(connections).using(connections.get() as never) as OtherCrew);

    describe.each(assigned)('%s, on a repository bound to a connection', (_label, Class) => {
      it.each(writes)('keeps %s to it, and calls query() once', async (_name, own, other, write, none) => {
        await seedWritten();
        const repository = loose(boundTo(Class));
        const before = [await stored(own), await stored(other)];

        asked = 0;
        expect(await write(repository, other)).toEqual(none);
        expect(asked).toBe(1);
        expect(await stored(other)).toEqual(before[1]);
        asked = 0;
        expect(await write(repository, own)).not.toEqual(none);
        expect(asked).toBe(1);
        expect(await stored(own)).not.toEqual(before[0]);
      });

      it('keeps the writers of a relation to it', async () => {
        class Fleet extends Crews {
          only: number | undefined;
          override query() {
            const { only } = this;

            return only === undefined ? super.query() : super.query().where((c) => c.id.eq(only));
          }
        }
        class Same extends Crews {
          only = 2;
          override query() {
            return super.query().where((c) => c.id.eq(this.only));
          }
        }
        for (const Crew of Class === OtherCrew ? [Same] : [Fleet]) {
          await seedWritten();
          const crews = new Crew(connections).using(connections.get() as never) as Fleet;

          crews.only = 1;
          await expect(loose(crews).relation!(2, 'sailors').create({ name: 'Una', pin: 'p' })).rejects.toBeInstanceOf(
            RecordNotFoundError,
          );
          expect(await new Sailors(connections).findBy('name', 'Una')).toBeUndefined();
          await loose(crews).relation!(1, 'sailors').create({ id: 90, name: 'Una', pin: 'p' });
          expect(await new Sailors(connections).findBy('name', 'Una')).toMatchObject({ crew_id: 1 });
          await kyselySql`delete from sailors where name = 'Una'`.execute(connections.get());
        }
      });
    });

    it('a class default beside the assigned value leaves r no row in the callback of transaction()', async () => {
      await seedWritten();
      const repository = boundTo(OtherCrew);
      const before = [await stored(11), await stored(12)];

      await repository.transaction(async (r) => {
        for (const id of [11, 12]) {
          expect(await loose(r).find!(id)).toBeUndefined();
          expect(await loose(r).update!(id, { name: 'x' })).toBeUndefined();
          expect(await loose(r).delete!(id)).toBe(false);
        }
      });
      expect([await stored(11), await stored(12)]).toEqual(before);
    });

    it.each(assigned.slice(1))('transaction() refuses %s: r.query() would leave nothing out', async (_label, Class) => {
      await expect(boundTo(Class).transaction(async () => 1)).rejects.toThrow('no longer leaves out');
    });

    it('tryUpdate() calls an overridden update(), and refuses a copy that would lose the scope', async () => {
      let called = 0;

      class Counted extends OtherCrew {
        override update(...args: Parameters<OtherCrew['update']>) {
          called++;

          return super.update(...args);
        }
      }
      class Lost extends FieldCrew {
        override update(...args: Parameters<FieldCrew['update']>) {
          return super.update(...args);
        }
      }

      await seedWritten();
      const counted = crewOne(new Counted(connections).using(connections.get() as never) as Counted);

      expect(await loose(counted).tryUpdate!(12, { name: 'x' })).toMatchObject({ error: { kind: 'missing' } });
      expect(called).toBe(1);
      const lost = crewOne(new Lost(connections).using(connections.get() as never) as Lost);

      await expect(loose(lost).tryUpdate!(12, { name: 'x' })).rejects.toThrow('no longer leaves out');
      expect((await stored(12))!.name).toBe('Ed');
    });

    it('a write calls query() once on every path', async () => {
      await seedWritten();
      const repository = crewOne(new FieldCrew(connections));
      const places = [
        (run: (r: Loose) => unknown) => run(loose(repository)),
        (run: (r: Loose) => unknown) =>
          connections.transaction(async () => {
            await run(loose(repository));
          }),
        (run: (r: Loose) => unknown) => {
          const bound = loose(boundTo(FieldCrew));

          asked = 0;

          return run(bound);
        },
        (run: (r: Loose) => unknown) =>
          connections
            .get<any>()
            .transaction()
            .execute(async (trx) => {
              const bound = new OtherCrew(connections).using(trx as never) as OtherCrew;

              asked = 0;
              await run(loose(bound));
            }),
      ];

      for (const [index, at] of places.entries())
        for (const [name, own, , write] of writes) {
          await seedWritten();
          asked = 0;
          await at((r) => write(r, own));
          expect([index, name, asked]).toEqual([index, name, 1]);
        }
    });

    it('using() refuses a copy when query() of the repository throws and that of the copy does not', async () => {
      class Broken extends Sailors {
        broken = false;
        override query() {
          if (this.broken) throw new Error('broken');

          return super.query();
        }
      }
      class Closed extends Sailors {
        override query(): never {
          throw new Error('closed');
        }
      }
      class Assigned extends Sailors {
        closed: boolean | undefined;
        override query() {
          if (this.closed === undefined) throw new Error('not set');

          return super.query();
        }
      }
      const broken = new Broken(connections);

      broken.broken = true;
      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(() => broken.using(trx)).toThrow('query() of this one throws while that of the new one does not');
          expect(() => new Closed(connections).using(trx)).not.toThrow();
          const set = new Assigned(connections);

          set.closed = true;
          expect(() => set.using(trx)).not.toThrow();
        });
    });

    it('using() counts the conditions through and()', async () => {
      class Nested extends Sailors {
        owner: number | undefined;
        override query() {
          const { owner } = this;

          return super.query().where((s) => (owner === undefined ? s.crew_id.eq(1) : and(s.crew_id.eq(1), s.id.eq(owner))));
        }
      }
      const repository = new Nested(connections);

      repository.owner = 11;
      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(() => repository.using(trx)).toThrow('no longer leaves out');
        });
    });
  });

  // Both scopes are correlated: whether a sailor is in them is asked of its crew, row by row.
  describe('a copy app code holds in the callback of transaction()', () => {
    let calls = 0;

    class Teamed extends Sailors {
      team = 1;
      only: number | undefined;
      override query() {
        calls++;
        const { team, only } = this;
        const base = super
          .query()
          .where((s) =>
            and(
              has(s as never, 'crew' as never),
              exists(this.db.from('crews').where((c) => and(c.id.eq(s.crew_id), c.id.eq(team)))),
            ),
          );

        return only === undefined ? base : base.where((s) => s.id.eq(only));
      }
    }
    const fresh = () => new Teamed(connections);
    const bound = () => new Teamed(connections).using(connections.get() as never) as Teamed;
    const all = () => connections.get<any>().withoutPlugins().selectFrom('sailors').selectAll().orderBy('id').execute();
    const reads = async (r: Teamed, id: number, name: string) => ({
      find: (await loose(r).find!(id))?.id,
      findBy: (await loose(r).findBy!('name', name))?.id,
      exists: await loose(r).exists!(id),
      count: await r.count(),
      pluck: ((await loose(r).pluck!('id')) as number[]).toSorted((a, b) => a - b),
      chunk: (await collected(loose(r).chunk!(1))).map((row: any) => row.id),
      trashed: (await collected(loose(r).chunk!(1, (q: any) => q.withTrashed()))).map((row: any) => row.id),
    });
    const change = async (r: Teamed, id: number, gone: number) => ({
      update: (await loose(r).update!(id, { name: 'u' }))?.id,
      tryUpdate: (await loose(r).tryUpdate!(id, { name: 't' })).ok,
      restore: await loose(r).restore!(gone),
      delete: await loose(r).delete!(id),
      forceDelete: await loose(r).forceDelete!(id),
    });
    const nothing = {
      find: undefined,
      findBy: undefined,
      exists: false,
      count: 0,
      pluck: [],
      chunk: [],
      trashed: [],
    };

    it('has to pass both query() where the callback changes what the scope is read from', async () => {
      for (const [id, name, gone] of [
        [11, 'Di', 13],
        [12, 'Ed', 14],
      ] as const) {
        await seedWritten();
        const before = await all();

        await bound().transaction(async (r) => {
          r.team = 2;
          expect(await reads(r, id, name)).toEqual(nothing);
          expect(await change(r, id, gone)).toEqual({
            update: undefined,
            tryUpdate: false,
            restore: false,
            delete: false,
            forceDelete: false,
          });
        });
        expect(await all()).toEqual(before);
      }
    });

    it('answers like a repository of connections where the callback adds a condition', async () => {
      const seen = [];

      for (const make of [bound, fresh]) {
        await seedWritten();
        await make().transaction(async (r) => {
          r.only = 11;
          seen.push([await reads(r, 1, 'Ada'), await reads(r, 11, 'Di'), await change(r, 1, 13), await change(r, 11, 13)]);
        });
        seen.push(await all().then((rows) => rows.map(({ id, name, deleted_at }) => [id, name, deleted_at !== null])));
      }

      expect(seen[0]).toEqual(seen[2]);
      expect(seen[1]).toEqual(seen[3]);
      expect(seen[0]).toMatchObject([
        { find: undefined, count: 1, pluck: [11], chunk: [11], trashed: [11] },
        { find: 11, findBy: 11, exists: true },
        { update: undefined, delete: false, forceDelete: false },
        { update: 11, tryUpdate: true, delete: true, forceDelete: true },
      ]);
    });

    it('keeps to both for each row outside, and calls each query() once', async () => {
      await seedWritten();
      await bound().transaction(async (r) => {
        expect(await reads(r, 3, 'Cy')).toMatchObject({ find: undefined, pluck: [1, 2, 11], trashed: [1, 2, 4, 11, 13] });
        calls = 0;
        await loose(r).find!(1);
        expect(calls).toBe(2);
        calls = 0;
        await loose(r).update!(11, { name: 'x' });
        expect(calls).toBe(2);
      });
    });

    it('keeps the writers of a relation to both', async () => {
      class Fleet extends Crews {
        only: number | undefined;
        override query() {
          const { only } = this;
          const base = super.query().where((c) => c.id.lt(100));

          return only === undefined ? base : base.where((c) => c.id.eq(only));
        }
      }
      for (const crews of [new Fleet(connections).using(connections.get() as never) as Fleet, new Fleet(connections)]) {
        await seedWritten();
        await crews.transaction(async (r) => {
          r.only = 2;
          await expect(loose(r).relation!(1, 'sailors').create({ id: 90, name: 'Una', pin: 'p' })).rejects.toBeInstanceOf(
            RecordNotFoundError,
          );
          await loose(r).relation!(2, 'sailors').create({ id: 91, name: 'Vi', pin: 'p' });
        });
        expect(await new Sailors(connections).findBy('name', 'Una')).toBeUndefined();
        expect(await new Sailors(connections).findBy('name', 'Vi')).toMatchObject({ crew_id: 2 });
      }
    });

    it.each([
      ['constant(true)', (_s: any) => constant(true)],
      ['notIn() of no value', (s: any) => s.crew_id.notIn([])],
    ])('using() takes %s for no condition, so a copy that has only that is refused', async (_name, everyone) => {
      class Chosen extends Sailors {
        crew: number | undefined;
        override query() {
          const { crew } = this;

          return super.query().where((s) => (crew === undefined ? (everyone(s) as never) : s.crew_id.eq(crew)));
        }
      }
      const repository = new Chosen(connections);

      repository.crew = 1;
      expect(await loose(repository).find!(3)).toBeUndefined();
      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(() => repository.using(trx)).toThrow(TypeError);
          expect(await loose(new Chosen(connections).using(trx)).find!(3)).toMatchObject({ id: 3 });
        });
    });

    it('using() refuses a new repository with fewer conditions than either', async () => {
      await bound().transaction(async (r) => {
        r.only = 1;
        // SQLite has one connection, which this transaction holds: there the other handle is the connection itself.
        if (driver !== 'sqlite')
          await connections
            .get<any>()
            .transaction()
            .execute(async (other) => {
              expect(() => r.using(other)).toThrow('no longer leaves out');
            });
        expect(() => r.using(connections.get() as never)).toThrow('no longer leaves out');
      });
    });

    it('using() allows a new repository where nothing was changed', async () => {
      let made: Teamed | undefined;

      await bound().transaction(async (r) => {
        made = r.using(connections.get() as never) as Teamed;
      });
      expect(await made!.count()).toBe(2);
    });

    it('using() refuses where a condition was added to the original', async () => {
      const repository = bound();

      await repository.transaction(async (r) => {
        repository.only = 1;
        expect(() => r.using(connections.get() as never)).toThrow('no longer leaves out');
      });
    });

    it('keeps exists() and unique() to both', async () => {
      const repository = bound();
      const asks = async (r: Teamed) => {
        const ask = (kind: 'exists' | 'unique') => (r as any)[HOLDS_VALUE]({ kind, column: 'name', value: 'Ada' });

        return { exists: await ask('exists'), unique: await ask('unique') };
      };

      await repository.transaction(async (r) => {
        expect(await asks(r)).toEqual({ exists: true, unique: false });
        for (const changed of [repository, r]) {
          changed.only = 2;
          expect(await asks(r)).toEqual({ exists: false, unique: true });
          changed.only = undefined;
        }
      });
    });

    it('keeps an overridden insert() that tryInsert() calls to both', async () => {
      const found: unknown[] = [];

      class Narrowing extends Teamed {
        override async insert(...args: Parameters<Teamed['insert']>) {
          this.team = 2;
          found.push(await loose(this).find!(1));

          return super.insert(...args);
        }
      }
      const repository = new Narrowing(connections).using(connections.get() as never) as Narrowing;

      await seedWritten();
      expect(await loose(repository).tryInsert!({ id: 92, crew_id: 1, name: 'Wim', pin: 'p' })).toMatchObject({ ok: true });
      expect(found).toEqual([undefined]);
    });

    it('keeps an overridden update() that tryUpdate() calls to both', async () => {
      class Narrowing extends Teamed {
        override update(...args: Parameters<Teamed['update']>) {
          this.only = 11;

          return super.update(...args);
        }
      }
      for (const repository of [
        new Narrowing(connections).using(connections.get() as never) as Narrowing,
        new Narrowing(connections),
      ]) {
        await seedWritten();
        expect(await loose(repository).tryUpdate!(1, { name: 'x' })).toMatchObject({ error: { kind: 'missing' } });
        expect((await stored(1))!.name).toBe('Ada');
        // A repository of connections runs the override on itself.
        repository.only = undefined;
      }
    });

    it('throws where either query() throws', async () => {
      class Shut extends Teamed {
        shut = false;
        override query() {
          if (this.shut) throw new Error('shut');

          return super.query();
        }
      }
      const repository = new Shut(connections).using(connections.get() as never) as Shut;

      await repository.transaction(async (r) => {
        r.shut = true;
        await expect(loose(r).find!(1)).rejects.toThrow('shut');
        await expect(loose(r).delete!(1)).rejects.toThrow('shut');
        r.shut = false;
        repository.shut = true;
        await expect(loose(r).find!(1)).rejects.toThrow('shut');
        await expect(loose(r).delete!(1)).rejects.toThrow('shut');
        repository.shut = false;
      });
    });
  });

  describe('a copy whose query() threw when it was built', () => {
    let team: number | undefined;

    class Contextual extends Sailors {
      crew: number | undefined;
      override query() {
        if (team === undefined) throw new Error('no team');
        const of = team;
        const { crew } = this;
        const base = super.query().where((s) => s.crew_id.eq(of));

        return crew === undefined ? base : base.where((s) => s.id.eq(crew));
      }
    }

    it('is judged again when it is first read or written through', async () => {
      for (const call of [
        (r: Loose) => r.find!(1),
        (r: Loose) => r.update!(1, { name: 'x' }),
        (r: Loose) => r.tryUpdate!(1, { name: 'x' }),
        (r: Loose) => collected(r.chunk!(1)),
      ]) {
        team = undefined;
        const repository = new Contextual(connections);

        repository.crew = 2;
        const copy = loose(repository.using(connections.get() as never));
        const again = loose((copy as unknown as Contextual).using(connections.get() as never));

        await expect(call(copy)).rejects.toThrow('no team');
        team = 1;
        await expect(call(copy)).rejects.toThrow('no longer leaves out');
        await expect(call(again)).rejects.toThrow('no longer leaves out');
      }

      expect((await stored(1))!.name).toBe('Ada');
    });

    const calls = [
      ['find()', (r: Loose) => r.find!(2)],
      ['update()', (r: Loose) => r.update!(2, { name: 'x' })],
      ['delete()', (r: Loose) => r.delete!(2)],
    ] as const;

    it.each(calls)('refuses %s two copies away from where the condition was assigned', async (_name, call) => {
      team = undefined;
      const repository = new Contextual(connections);
      const copy = repository.using(connections.get() as never) as Contextual;

      copy.crew = 1;
      const again = loose(copy.using(connections.get() as never));
      const before = await stored(2);

      team = 1;
      await expect(call(again)).rejects.toThrow('no longer leaves out');
      // A judgement that failed is not forgotten.
      await expect(call(again)).rejects.toThrow('no longer leaves out');
      expect(await stored(2)).toEqual(before);
    });

    it.each(calls)('refuses %s through using() in the callback of its transaction()', async (_name, call) => {
      team = undefined;
      const repository = new Contextual(connections);

      repository.crew = 1;
      const copy = repository.using(connections.get() as never) as Contextual;
      const before = await stored(2);

      team = 1;
      let made: object | undefined;

      // Used after the callback: SQLite has one connection, which the transaction holds.
      await copy.transaction(async (r) => {
        made = r.using(connections.get() as never);
      });
      await expect(call(loose(made!))).rejects.toThrow('no longer leaves out');
      expect(await stored(2)).toEqual(before);
    });

    it('is refused by using() and transaction() at once where both query() answer by then', async () => {
      team = undefined;
      const copy = new Contextual(connections).using(connections.get() as never) as Contextual;

      team = 1;
      copy.crew = 1;
      expect(() => copy.using(connections.get() as never)).toThrow('no longer leaves out');
      await expect(copy.transaction(async (r) => r.query().rows())).rejects.toThrow('no longer leaves out');
    });

    it('works where it then leaves out what the other one does', async () => {
      team = undefined;
      const copy = new Contextual(connections).using(connections.get() as never);

      team = 1;
      expect(await copy.count()).toBe(2);
    });
  });

  it.each(assigned)('every insert writes on a repository bound to a connection with %s', async (_label, Class) => {
    const repository = loose(crewOne(new Class(connections).using(connections.get() as never) as OtherCrew));
    const row = (id: number) => ({ id, crew_id: 2, name: `n${id}`, pin: 'p' });

    await repository.insert!(row(101));
    expect(await repository.tryInsert!(row(102))).toMatchObject({ ok: true });
    expect(await repository.insertMany!([row(103)])).toBe(1);
    expect(await repository.insertMany!([row(104)], { returning: ['id'] })).toEqual([{ id: 104 }]);
    expect(await repository.tryInsertMany!([row(105)])).toMatchObject({ ok: true });
    expect(await repository.insertMissing!([row(106)], { on: ['id'] })).toBe(1);
    expect(await new Sailors(connections).count()).toBe(9);
  });

  describe('a query() that gives something else', () => {
    const db = () => databaseOf<CrewTables>(connections);
    const wrong: readonly (readonly [string, (repository: Sailors, base: () => any) => unknown, string])[] = [
      ['nothing', () => undefined, 'It returned nothing'],
      ['null', () => null, 'It returned null'],
      ['an object', () => ({ where: 1 }), 'It returned something else'],
      ['a promise', async () => 1, 'It returned a promise'],
      ['a rejected promise', () => Promise.reject(new Error('x')), 'It returned a promise'],
      ['the table itself', () => db().from('sailors'), 'has to return a query of its own table'],
      [
        'a derived table of that name',
        (_r, base) =>
          db()
            .from({ sailors: base() })
            .select(({ sailors: s }) => ({ id: (s as any).id })),
        'has to return a query of its own table',
      ],
      ['a Kysely query', () => connections.get<CrewTables>().selectFrom('sailors'), 'comes from'],
      [
        'a write',
        () =>
          db()
            .deleteFrom('sailors')
            .where((s) => s.id.eq(1)),
        'delete',
      ],
      ['another table', () => new Crews(connections).query(), 'another table, connection or transaction'],
      [
        'a join',
        (_r, base) =>
          db()
            .from({ s: 'sailors' })
            .innerJoin({ x: base() }, ({ s, x }) => s.id.eq((x as any).id))
            .select(({ s }) => ({ id: s.id })),
        'has to return a query of its own table',
      ],
      ['a proxy', (_r, base) => new Proxy(base(), {}), 'has to return a query of its own table'],
      ['a limit', (_r, base) => base().limit(1), 'and it has limit()'],
      ['an offset', (_r, base) => base().offset(1), 'and it has offset()'],
      ['distinct rows', (_r, base) => base().distinct(), 'and it has distinct()'],
      ['a lock', (_r, base) => base().forUpdate(), 'and it has a lock'],
      ['queries put together', (_r, base) => base().union(() => base()), 'It returned queries put together by union()'],
      [
        'queries put together, in an order and cut',
        (_r, base) =>
          base()
            .unionAll(() => base())
            .orderBy((s: any) => s.id)
            .limit(5),
        'It returned queries put together by union()',
      ],
      ['an aggregate', (_r, base) => base().select((_s: any, fn: any) => ({ n: fn.count() })), 'and it has an aggregate'],
    ];

    it.each(wrong)('%s is refused by every method and nothing is sent', async (_name, give, message) => {
      class Wrong extends Sailors {
        override query(): any {
          return give(this, () => super.query());
        }
      }
      const repository = loose(new Wrong(connections));

      await sailors.count!();
      sent = [];
      for (const [, read] of reads) await expect(read(repository, 1, 'Ada')).rejects.toThrow(message);
      for (const run of [
        () => repository.pluck!('name'),
        () => repository.count!(),
        () => collected(repository.chunk!(5)),
        () => repository.update!(1, { name: 'x' }),
        () => repository.delete!(1),
        () => repository.forceDelete!(1),
        () => repository.restore!(1),
      ])
        await expect((async () => run())()).rejects.toThrow(message);
      // Sailors has no relation that is written. A crew's `query()` of this name is its own, so that one case is left out.
      if (_name !== 'another table') {
        class WrongCrews extends Crews {
          override query(): any {
            return give(this as never, () => super.query());
          }
        }
        await expect(
          loose(new WrongCrews(connections)).relation!(1, 'sailors').create({ name: 'Una', pin: 'p' }),
        ).rejects.toThrow(message);
      }

      expect(sent).toEqual([]);
    });

    it('a query of another transaction is refused', async () => {
      const outside = new Sailors(connections).query();

      class Outside extends Sailors {
        override query(): any {
          return outside;
        }
      }
      await connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          await expect(new Outside(connections).using(trx).count()).rejects.toThrow('another table, connection or transaction');
        });
    });
  });

  describe('chunk()', () => {
    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2'])('refuses %s as a size', async (size) => {
      await expect(collected(loose(new Sailors(connections)).chunk!(size))).rejects.toThrow(RangeError);
      expect(sent).toEqual([]);
    });

    it('takes a lock in the callback, one for each batch', async () => {
      await connections.transaction(async () => {
        const rows = await collected(new Sailors(connections).chunk(2, (query) => query.forUpdate()));

        expect(rows).toHaveLength(3);
      });
      expect(sent).toHaveLength(2);
      if (driver !== 'sqlite') for (const text of sent) expect(text).toContain('for update');
    });

    it('leaves the key out of the rows that do not select it, and gives relations', async () => {
      const repository = new Sailors(connections);

      expect(await collected(repository.chunk(1, (query) => query.select((s) => ({ name: s.name }))))).toEqual([
        { name: 'Ada' },
        { name: 'Bo' },
        { name: 'Cy' },
      ]);
      expect(await collected(loose(repository).chunk!(2))).toEqual(
        await collected(loose(new KyselySailors(connections)).chunk!(2)),
      );
      expect(
        await collected(
          loose(repository).chunk!(2, (query: any) =>
            query.select((s: any) => ({ id: s.id, crew: related(s, 'crew' as never) })),
          ),
        ),
      ).toMatchObject([{ id: 1, crew: { name: 'north' } }, { id: 2 }, { id: 3, crew: { name: 'south' } }]);
    });

    it.each([
      ['orderBy()', (q: any) => q.orderBy((s: any) => s.name), 'leave orderBy() out'],
      ['limit()', (q: any) => q.limit(1), 'it has limit()'],
      ['offset()', (q: any) => q.offset(1), 'it has offset()'],
      ['distinct()', (q: any) => q.distinct(), 'it has distinct()'],
      ['an aggregate', (q: any) => q.select((_s: any, fn: any) => ({ n: fn.count() })), 'it has an aggregate'],
      ['nothing', () => undefined, 'has to return the query it was given'],
      ['another query', () => new Sailors(connections).query(), 'returns another query than the one it was given'],
      ['a promise', async () => 1, 'It returned a promise'],
    ])('refuses a callback that gives %s', async (_name, change, message) => {
      await expect(collected(sailors.chunk!(2, change))).rejects.toThrow(message);
      expect(sent).toEqual([]);
    });

    it('goes on behind rows that vanish and gives those that appear at the end', async () => {
      await seedWritten();
      const seen: number[] = [];

      for await (const rows of new Sailors(connections).chunk(2)) {
        seen.push(...rows.map(({ id }) => id));
        if (seen.length === 2) {
          await connections.get<any>().deleteFrom('sailors').where('id', '=', 11).execute();
          await connections.get<any>().insertInto('sailors').values({ id: 20, crew_id: 1, name: 'Ira', pin: 'p' }).execute();
        }
      }

      expect(seen).toEqual([1, 2, 3, 12, 20]);
    });

    it('takes keys of every class', async () => {
      for (const [New, Old] of [
        [Ports, KyselyPorts],
        [Tariffs, KyselyTariffs],
      ] as const)
        expect(await collected(loose(new New(connections)).chunk!(1))).toEqual(
          await collected(loose(new Old(connections)).chunk!(1)),
        );
      const refused = await collected(new Lockers(connections).chunk(1)).then(
        () => new Error('not refused'),
        (error: Error) => error,
      );

      expect(refused.message).toBe(
        '[marmeon:D9] chunk() reads the rows in the order of their primary key, and "token" of "lockers" is a secret column. Read the rows with query(), ordered by another unique column. The query was not sent.',
      );
      const solutions = databaseSolutions.filter(
        (solution) => solution.code === 'D9' && (solution.when?.(refused as never) ?? true),
      );

      expect(solutions).toHaveLength(1);
      expect(await solutions[0]!.solve(refused as never, {} as never)).toMatchObject({
        docs: 'docs/query-builder.md#secret-columns',
      });
    });
  });

  it('a secret key finds its row and is not in it', async () => {
    const lockers = loose(new Lockers(connections));

    expect(await lockers.find!('tok-1')).toEqual({ note: 'one' });
    expect(await loose(new KyselyLockers(connections)).find!('tok-1')).toEqual({ note: 'one' });
    expect(await lockers.exists!('tok-2')).toBe(false);
    for (const read of [
      () => sailors.pluck!('pin'),
      () => sailors.findBy!('pin', 'pin-1'),
      () => sailors.firstWhere!({ pin: 'pin-1' }),
    ]) {
      const error = await read().then(
        () => undefined,
        (thrown: Error) => thrown,
      );

      expect(error?.message).toMatch(/secret/);
      expect(error?.message).not.toContain('pin-1');
    }
  });

  it('finds by every key as the other class', async () => {
    for (const [New, Old, keys] of [
      [Ports, KyselyPorts, [PORT, PORT.toUpperCase(), 'kiel']],
      [Tariffs, KyselyTariffs, ['12.50', '12.5', '7.25', '1.00']],
      [Berths, KyselyBerths, ['12.50']],
    ] as const)
      for (const key of keys)
        expect(await loose(new New(connections)).find!(key)).toEqual(await loose(new Old(connections)).find!(key));
  });

  it('both kinds of repository join a transaction, and a rollback takes back both', async () => {
    await seedWritten();
    const [mine, theirs] = [loose(new Sailors(connections)), loose(new KyselySailors(connections))];

    await expect(
      connections.transaction(async (trx) => {
        await mine.update!(11, { name: 'a' });
        await theirs.update!(12, { name: 'b' });
        await mine.using!(trx).update(11, { name: 'c' });
        expect((await theirs.find!(11)).name).toBe('c');
        expect((await mine.find!(12)).name).toBe('b');
        throw new Error('back');
      }),
    ).rejects.toThrow('back');
    expect([(await stored(11))!.name, (await stored(12))!.name]).toEqual(['Di', 'Ed']);
  });

  it('both kinds of repository join a transaction you control, and a rollback takes back both', async () => {
    await seedWritten();
    await expect(
      connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          await loose(new Sailors(connections)).using!(trx).update(11, { name: 'a' });
          await loose(new KyselySailors(connections)).using!(trx).update(12, { name: 'b' });
          throw new Error('back');
        }),
    ).rejects.toThrow('back');
    expect([(await stored(11))!.name, (await stored(12))!.name]).toEqual(['Di', 'Ed']);
  });

  it('db runs on the transaction the repository is bound to', async () => {
    class Copying extends Tariffs {
      async copied() {
        await this.db.run(sql`insert into tariffs (code, label) select code + 100, label from tariffs`);

        return (await this.db.rows(sql<{ n: number }>`select count(*) as n from tariffs`))[0];
      }
    }
    await expect(
      connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          expect(Number((await new Copying(connections).using(trx).copied())!.n)).toBe(4);
          throw new Error('back');
        }),
    ).rejects.toThrow('back');
    expect(await new Tariffs(connections).count()).toBe(2);
  });

  it('using() refuses the Database of the builder and a handle it sends nothing on', () => {
    const repository = new Sailors(connections);

    for (const given of [databaseOf(connections), repository.query()])
      expect(() => repository.using(given as never)).toThrow(
        'Sailors.using() takes the handle of a transaction, not the Database of @marmeon/database/query: pass the trx of connections.transaction(async (trx) => …).',
      );
    expect(() => new KyselySailors(connections).using(databaseOf(connections) as never)).toThrow(
      'Sailors.using() takes the handle',
    );
    expect(() => repository.using(connections.get<any>().withoutPlugins())).toThrow('has no Marmeon plugins');
  });

  describe('beside queries put together', () => {
    it('query() leaves the soft-deleted rows out of its own query of a chain, and of no other', async () => {
      const repository = new Sailors(connections);
      const live = () => repository.query().select((s) => ({ id: s.id }));
      const every = () =>
        databaseOf<CrewTables>(connections)
          .from('sailors')
          .select((s) => ({ id: s.id }));
      const ids = async (query: { rows: () => Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id).toSorted();

      expect(await ids(live().unionAll(() => live()))).toEqual([1, 1, 2, 2, 3, 3]);
      expect(await ids(live().union(() => live().union(() => live())))).toEqual([1, 2, 3]);
      expect(await ids(every().intersect(() => live()))).toEqual([1, 2, 3]);
      expect(await ids(every().except(() => live()))).toEqual([4]);
      expect(await ids(live().unionAll((db) => db.from('sailors').select((s) => ({ id: s.id }))))).toEqual([1, 1, 2, 2, 3, 3, 4]);
      expect(
        await ids(
          live().union(() =>
            repository
              .query()
              .withTrashed()
              .select((s) => ({ id: s.id })),
          ),
        ),
      ).toEqual([1, 2, 3, 4]);
    });

    it('paginate() takes a chain of them', async () => {
      const repository = new Sailors(connections);
      const page = await repository.paginate(
        repository
          .query()
          .select((s) => ({ id: s.id, name: s.name }))
          .unionAll(() => repository.query().select((s) => ({ id: s.id, name: s.name })))
          .orderBy((row) => row.id),
        { page: 2, perPage: 4 },
      );

      expect(page).toMatchObject({ data: [{ id: 3 }, { id: 3 }], meta: { total: 6 } });
    });

    /** Each lets the rows of the first crew through, and would let others through, or none, without the operator. */
    const conditions: readonly (readonly [string, (db: any, sailor: any) => any])[] = [
      ['union()', (db, s) => s.crew_id.in(crew(db, -1).union(() => crew(db, 1)))],
      [
        'except()',
        (db, s) =>
          s.crew_id.in(
            db
              .from('crews')
              .select((c: any) => ({ id: c.id }))
              .except(() => crew(db, 2)),
          ),
      ],
      [
        'intersect() in a query about the row',
        (db, s) => {
          const own = () =>
            db
              .from('crews')
              .where((c: any) => c.id.eq(s.crew_id))
              .select((c: any) => ({ id: c.id }));

          return exists(own().intersect(() => crew(db, 1)));
        },
      ],
      [
        'union() of two queries about the row',
        (db, s) => {
          const own = (id: number) =>
            db
              .from('crews')
              .where((c: any) => and(c.id.eq(s.crew_id), c.id.eq(id)))
              .select((c: any) => ({ id: c.id }));

          return exists(own(-1).union(() => own(1)));
        },
      ],
    ];
    const crew = (db: any, id: number) =>
      db
        .from('crews')
        .where((c: any) => c.id.eq(id))
        .select((c: any) => ({ id: c.id }));

    it.each(conditions)(
      'a query() with a condition on %s narrows reads and writes, also in a transaction',
      async (_name, holds) => {
        class Chosen extends Sailors {
          override query() {
            return super.query().where((s) => holds(this.db, s));
          }
        }
        const chosen = loose(new Chosen(connections));

        await seedWritten();
        expect(await chosen.find!(11)).toMatchObject({ name: 'Di' });
        expect(await chosen.find!(12)).toBeUndefined();
        expect(await chosen.update!(12, { name: 'x' })).toBeUndefined();
        expect(await chosen.delete!(12)).toBe(false);
        expect(await chosen.update!(11, { name: 'Dina' })).toMatchObject({ id: 11, name: 'Dina' });
        // Bound to a handle, `transaction()` makes a copy, which keeps to the conditions of both.
        await connections
          .get<any>()
          .transaction()
          .execute((trx) =>
            loose(new Chosen(connections).using(trx)).transaction!(async (repository: Loose) => {
              expect(await repository.find!(11)).toMatchObject({ name: 'Dina' });
              expect(await repository.find!(12)).toBeUndefined();
              expect(await repository.update!(12, { name: 'x' })).toBeUndefined();
              expect(await repository.update!(11, { name: 'Dora' })).toMatchObject({ id: 11, name: 'Dora' });
            }),
          );
        expect(await stored(12)).toMatchObject({ name: 'Ed', deleted_at: null });
        expect(await stored(11)).toMatchObject({ name: 'Dora' });
      },
    );

    it('refuse a query() that has an order, and take it read like a table', async () => {
      class Ordered extends Sailors {
        override query() {
          return super.query().orderBy((s) => s.name);
        }
      }
      const repository = new Ordered(connections);
      const db = databaseOf<CrewTables>(connections);
      const names = () => repository.query().select((s) => ({ name: s.name }));
      const read = () => db.from({ r: repository.query() }).select(({ r }) => ({ name: r.name }));

      expect(() => names().union(() => names())).toThrow('would be lost');
      expect(await read().unionAll(read).rows()).toHaveLength(6);
    });

    it('chunk() refuses them from its callback, and sends nothing', async () => {
      await sailors.count!();
      sent = [];
      await expect(collected(sailors.chunk!(5, (query: any) => query.union(() => query)))).rejects.toThrow(
        'It returned queries put together by union()',
      );
      expect(sent).toEqual([]);
    });
  });

  describe('beside queries with a name', () => {
    const crewOf = (db: any, id: number) =>
      db.cte('one', (d: any) =>
        d
          .from('crews')
          .where((c: any) => c.id.eq(id))
          .select((c: any) => ({ id: c.id })),
      );

    it('query() is read by one, by the start and by the next of a recursion, and leaves the soft-deleted rows out', async () => {
      const repository = new Sailors(connections);
      const db = databaseOf<CrewTables>(connections);
      const ids = async (query: { rows: () => Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id).toSorted();
      const every = db.cte('every', (d) => d.from('sailors').select((s) => ({ id: s.id })));
      const live = every.cte('live', () => repository.query().select((s) => ({ id: s.id })));

      expect(await ids(live.from('every'))).toEqual([1, 2, 3, 4]);
      expect(await ids(live.from('live'))).toEqual([1, 2, 3]);
      const upTo = (start: () => any, next: () => any) =>
        (db as any)
          .recursiveCte('up', {
            start: () =>
              start()
                .where((s: any) => s.id.lte(2))
                .select((s: any) => ({ id: s.id })),
            next: (d: any) =>
              d
                .from({ u: 'up' })
                .innerJoin({ s: next() }, ({ u, s }: any) => s.id.gt(u.id))
                .select(({ s }: any) => ({ id: s.id })),
          })
          .from('up');
      const plain = () => db.from('sailors');

      expect(
        await ids(
          upTo(
            () => repository.query(),
            () => repository.query(),
          ),
        ),
      ).toEqual([1, 2, 3]);
      expect(await ids(upTo(() => repository.query(), plain))).toEqual([1, 2, 3, 4]);
    });

    it('query() in next cuts off what hangs below a soft-deleted row, and from() does not', async () => {
      interface Folders {
        folders: { id: Generated<number>; parent_id: number | null; deleted_at: Timestamp | null };
      }
      class FolderRepository extends Repository<'folders', Folders> {
        static table = 'folders' as const;
      }
      const { connections: own, close: done } = await migrated(driver, 'folders', 'repository-folders');

      try {
        const db = databaseOf<Folders>(own);

        await db
          .insertInto('folders')
          .values([
            { id: 1, parent_id: null },
            { id: 2, parent_id: 1, deleted_at: new Date('2026-01-01T00:00:00Z') as never },
            { id: 3, parent_id: 2 },
          ])
          .run();
        const repository = new FolderRepository(own);
        const below = async (next: () => any) =>
          (
            await (db as any)
              .recursiveCte('tree', {
                start: (d: any) =>
                  d
                    .from('folders')
                    .where((f: any) => f.id.eq(1))
                    .select((f: any) => ({ id: f.id })),
                next: (d: any) =>
                  d
                    .from({ t: 'tree' })
                    .innerJoin({ f: next() }, ({ t, f }: any) => f.parent_id.eq(t.id))
                    .select(({ f }: any) => ({ id: f.id })),
              })
              .from('tree')
              .orderBy((t: any) => t.id)
              .rows()
          ).map(({ id }: any) => id);

        expect(await below(() => repository.query())).toEqual([1]);
        expect(await below(() => db.from('folders'))).toEqual([1, 2, 3]);
      } finally {
        await done();
      }
    });

    it('a query() with a condition on one narrows reads and writes, also in a transaction', async () => {
      class Chosen extends Sailors {
        override query() {
          return super.query().where((s) => s.crew_id.in(crewOf(this.db, 1).from('one')));
        }
      }
      const chosen = loose(new Chosen(connections));

      await seedWritten();
      expect(await chosen.find!(11)).toMatchObject({ name: 'Di' });
      expect(await chosen.find!(12)).toBeUndefined();
      expect(await chosen.update!(12, { name: 'x' })).toBeUndefined();
      expect(await chosen.delete!(12)).toBe(false);
      await connections
        .get<any>()
        .transaction()
        .execute((trx) =>
          loose(new Chosen(connections).using(trx)).transaction!(async (repository: Loose) => {
            expect(await repository.find!(12)).toBeUndefined();
            expect(await repository.update!(11, { name: 'Dora' })).toMatchObject({ id: 11, name: 'Dora' });
          }),
        );
      expect(await stored(12)).toMatchObject({ name: 'Ed', deleted_at: null });
      expect(await stored(11)).toMatchObject({ name: 'Dora' });
    });

    it('query() cannot be a query that reads one', async () => {
      class Named extends Sailors {
        override query(): any {
          return (this.db as any).cte('live', () => super.query()).from('live');
        }
      }
      class Beside extends Sailors {
        override query(): any {
          return (this.db as any).cte('one', () => super.query()).from('sailors');
        }
      }
      for (const Of of [Named, Beside]) {
        await sailors.count!();
        sent = [];
        await expect((async () => loose(new Of(connections)).count!())()).rejects.toThrow(
          /a query of its own table: start from super\.query\(\)|another table/,
        );
        expect(sent).toEqual([]);
      }
    });

    it('a tree that knows a query with a name is none of query(), whoever made it', () => {
      const from = source('notes', 'notes', false);

      expect(() => conditionsOnly(select({ from, ctes: [cteNode('some', select({ from }))] }), 'query() reads "notes"')).toThrow(
        'query() reads "notes", so it takes conditions and an order, and it has a query with a name (cte() or recursiveCte()).',
      );
    });

    it('chunk() takes a condition on one, and paginate() reads one', async () => {
      const repository = new Sailors(connections);
      const db = databaseOf<CrewTables>(connections);
      const rows = await collected(
        loose(repository).chunk!(1, (query: any) => query.where((s: any) => s.crew_id.in(crewOf(db, 1).from('one')))) as never,
      );
      const of = rows.flat().map((row: any) => row.crew_id);

      expect(of.length).toBeGreaterThan(0);
      expect(new Set(of)).toEqual(new Set([1]));
      const live = db.cte('live', () => repository.query().select((s) => ({ id: s.id })));

      expect(
        await repository.paginate(
          live.from('live').orderBy((l) => l.id),
          { page: 2, perPage: 2 },
        ),
      ).toMatchObject({
        data: [{ id: 3 }],
        meta: { total: 3 },
      });
    });
  });

  it('paginate() takes a query of the repository', async () => {
    const repository = new Sailors(connections);
    const page = await repository.paginate(
      repository.query().orderBy((s) => s.id),
      { page: 2, perPage: 2 },
    );

    expect(page).toMatchObject({ data: [{ id: 3 }], meta: { total: 3 } });
    expect(await paginate(repository.query().select((s) => ({ ...all(s) })))).toMatchObject({ meta: { total: 3 } });
  });
});

class Users extends Repository<'twin_users', KinTables> {
  static table = 'twin_users' as const;
}
class KyselyUsers extends KyselyRepository<'twin_users', KinTables> {
  static table = 'twin_users' as const;
}

describe.each(drivers)('twins of both classes on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let pair: readonly [Loose, Loose];
  let sent: string[] = [];

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'repository-twins'));
    pair = [loose(new Users(connections)), loose(new KyselyUsers(connections))];
    await pair[0].count!();
    connections.onQuery(({ sql: text }) => sent.push(text));
  });
  afterAll(() => close());

  /** SQLite keeps the text of a time, and only this builder gives each in the one form a time is written in. */
  const sameTimes = (value: unknown): unknown => {
    if (driver !== 'sqlite') return value;
    if (Array.isArray(value)) return value.map(sameTimes);
    if (typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:/.test(value)) return new Date(value).toISOString();
    const { seen_at: at } = (value ?? {}) as { seen_at?: unknown };

    return at === undefined ? value : { ...(value as object), seen_at: sameTimes(at) };
  };
  const both = async (read: (repository: Loose) => unknown) => {
    const seen = [];

    for (const repository of pair) {
      sent = [];
      const value = await Promise.resolve()
        .then(() => read(repository))
        .then(sameTimes)
        .catch((error: Error) => ({ refused: error.constructor.name }));

      seen.push({ value, statements: sent.length });
    }

    return seen;
  };

  it('read the same with as many statements', async () => {
    const ids = [1, 2, 3, 4, 5, 6, 0, -1, 1.5];

    for (const read of [
      ...ids.flatMap((id) => [
        (r: Loose) => r.find!(id),
        (r: Loose) => r.exists!(id),
        (r: Loose) => r.findOrFail!(id).catch(missing),
        (r: Loose) => r.findByRouteKey!(String(id)),
      ]),
      (r: Loose) => r.count!(),
      (r: Loose) => collected(r.chunk!(2)),
      (r: Loose) => collected(r.chunk!(100)),
    ]) {
      const [mine, theirs] = await both(read);

      expect(mine).toEqual(theirs);
    }
  });

  it('load relations, bind routes and paginate as the other class does', async () => {
    class Notes extends Repository<'kin_notes', KinTables> {
      static table = 'kin_notes' as const;
    }
    class KyselyNotes extends KyselyRepository<'kin_notes', KinTables> {
      static table = 'kin_notes' as const;
    }
    const scoped = { ctx, scope: { param: 'group', parent: { id: 1 }, column: 'group_id' } };
    const relations = ['notes', 'badge', 'kin_groups'];

    for (const read of [
      (r: Loose) => r.findOrFail!(1, { with: relations }),
      (r: Loose) => r.firstWhere!({ name: 'ada' }),
      (r: Loose) => r.resolveRouteBinding!('1', { ctx }),
      (r: Loose) => r.resolveRouteBinding!('1', { ctx, with: relations }),
    ]) {
      const [mine, theirs] = await both(read);

      expect(mine).toEqual(theirs);
      expect(mine!.value).toMatchObject({ id: 1 });
    }

    for (const id of ['3', '5']) {
      const found = [];

      for (const repository of [new Notes(connections), new KyselyNotes(connections)])
        found.push(await loose(repository).resolveRouteBinding!(id, { ...scoped, with: ['user'] }));
      expect(found[0]).toEqual(found[1]);
      expect(found[0]).toEqual(id === '3' ? expect.objectContaining({ id: 3, user: expect.anything() }) : undefined);
    }

    const [users, others] = pair;
    const mine = (await users.paginate!(
      users.query!().orderBy((u: any) => u.id),
      { page: 2, perPage: 2 },
    )) as { data: unknown[]; meta: unknown };
    const theirs = (await others.paginate!(others.query!().selectAll().orderBy('id'), { page: 2, perPage: 2 })) as typeof mine;

    expect(mine.data).toHaveLength(2);
    expect(sameTimes(mine.data)).toEqual(sameTimes(theirs.data));
    expect(mine.meta).toEqual(theirs.meta);
  });

  it('finds by a JSON column as the other class on Postgres, and refuses it elsewhere', async () => {
    const outcome = async (repository: Loose, value: unknown) => {
      sent = [];

      try {
        return { row: sameTimes(await repository.findBy!('data', value)), sent: sent.length };
      } catch (error) {
        return { error: (error as Error).message, sent: sent.length };
      }
    };
    const [mine, theirs] = pair;
    const values: unknown[] = [
      { a: 1 },
      { a: 1, b: 2 },
      { nested: { deep: [1, { x: null }] } },
      ['[1]', { a: null }, 1.5, true],
      JSON.stringify(['[1]', { a: null }, 1.5, true]),
      '{"a":1}',
      '{ "a" : 1 }',
      'x',
      ['x'],
      [1, 2],
      [],
      1,
      1.5,
      true,
      new Date('2026-10-01T12:00:00Z'),
    ];
    let found = 0;

    for (const value of values) {
      const a = await outcome(mine, value);

      if (driver === 'pgsql') {
        expect({ value, ...a }).toEqual({ value, ...(await outcome(theirs, value)) });
        found += Number('row' in a && a.row !== undefined);
      } else
        expect(a).toEqual({
          error: expect.stringContaining(driver === 'mysql' ? 'is a jsonb column' : 'holds JSON') as string,
          sent: 0,
        });
    }

    if (driver === 'pgsql') expect(found).toBeGreaterThan(1);
    const where = await both((r) => r.firstWhere!({ id: 1, data: { a: 1 } }));

    if (driver === 'pgsql') {
      expect(where[0]).toEqual(where[1]);
      expect(where[0]!.value).toMatchObject({ id: 1 });
    }

    for (const value of [
      sql`1`,
      databaseOf<KinTables>(connections).from('twin_users'),
      connections.get<any>().selectFrom('twin_users'),
    ]) {
      const refused = await outcome(mine, value);

      expect(refused).toMatchObject({ sent: 0 });
      expect(refused).toHaveProperty('error');
    }
  });

  it('pluck and look up every column alike', async () => {
    const rows = (await connections.get<any>().selectFrom('twin_users').selectAll().execute()) as Record<string, unknown>[];

    for (const column of Object.keys(rows[0]!)) {
      const [mine, theirs] = await both((r) => r.pluck!(column));

      expect({ column, ...mine }).toEqual({ column, ...theirs });
      for (const value of new Set(rows.map((row) => row[column]))) {
        const [a, b] = await both((r) => r.findBy!(column, value));

        // Postgres alone compares JSON, as the other class does. Elsewhere it is refused.
        if (column === 'data' && value !== null && driver !== 'pgsql') {
          expect(a).toEqual({ value: { refused: 'TypeError' }, statements: 0 });
          continue;
        }

        expect({ column, value, ...a }).toEqual({ column, value, ...b });
      }
    }

    if (driver !== 'pgsql')
      await expect(loose(new Users(connections)).findBy!('data', '[1]')).rejects.toThrow(
        driver === 'mysql' ? 'twin_users.data is a jsonb column' : 'twin_users.data holds JSON',
      );
  });

  // Conditions of any shape, put together at random, against the same condition in JavaScript over every row that is stored.
  it('narrow alike in every method, whatever the condition of query() is', async () => {
    type Row = Record<string, unknown>;
    type Made = { readonly write: (u: any) => any; readonly holds: (row: Row) => boolean | null };
    let seed = 20_261;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const pick = <V>(values: readonly V[]): V => values[next(values.length)]!;
    const plain: readonly (() => Made)[] = [
      () => {
        const age = pick([36, 0, -1, 7]);

        return { write: (u) => u.age.eq(age), holds: (row) => (row.age === null ? null : row.age === age) };
      },
      () => {
        const name = pick(['ada', 'bob', 'cid', 'nobody']);

        return { write: (u) => u.name.ne(name), holds: (row) => row.name !== name };
      },
      () => ({ write: (u) => u.price.isNull(), holds: (row) => row.price === null }),
      () => {
        const ids = [pick([1, 2, 3]), pick([4, 5, 9])];

        return { write: (u) => u.id.in(ids), holds: (row) => ids.includes(row.id as number) };
      },
      () => ({
        write: (u) => has(u, 'notes' as never),
        holds: (row) => owners.has(row.id as number),
      }),
    ];
    const made = (depth: number): Made => {
      if (!depth || next(4) === 0) return pick(plain)();
      const [left, right] = [made(depth - 1), made(depth - 1)];

      switch (next(3)) {
        case 0:
          return {
            write: (u) => or(left.write(u), right.write(u)),
            holds: (row) => {
              const both = [left.holds(row), right.holds(row)];

              return both.includes(true) ? true : both.includes(null) ? null : false;
            },
          };
        case 1:
          return {
            write: (u) => and(left.write(u), right.write(u)),
            holds: (row) => {
              const both = [left.holds(row), right.holds(row)];

              return both.includes(false) ? false : both.includes(null) ? null : true;
            },
          };
        default:
          return {
            write: (u) => not(left.write(u)),
            holds: (row) => {
              const held = left.holds(row);

              return held === null ? null : !held;
            },
          };
      }
    };
    const db = connections.get<any>();
    const rows = (await kyselySql<Row>`select id, name, age, price, deleted_at from twin_users`.execute(db)).rows;
    const owners = new Set(
      (await kyselySql<Row>`select distinct user_id from kin_notes`.execute(db)).rows.map((row) => row.user_id),
    );
    let narrowed = 0;

    for (let round = 0; round < 60; round++) {
      const { write, holds } = made(3);

      class Narrowed extends Users {
        override query() {
          return super.query().where(write);
        }
      }
      const repository = loose(new Narrowed(connections));
      const all = rows
        .filter((row) => holds(row) === true)
        .map(({ id }) => Number(id))
        .toSorted((a, b) => a - b);
      const alive = all.filter((id) => rows.find((row) => Number(row.id) === id)!.deleted_at === null);
      const ids = (of: Row[]) => of.map(({ id }) => id as number).toSorted((a, b) => a - b);

      narrowed += Number(alive.length > 0 && alive.length < 4);
      expect(ids((await repository.query!().rows()) as Row[])).toEqual(alive);
      expect(ids((await repository.query!().withTrashed().rows()) as Row[])).toEqual(all);
      expect(await repository.count!()).toBe(alive.length);
      expect((await repository.pluck!('id')).toSorted((a: number, b: number) => a - b)).toEqual(alive);
      expect(ids(await collected<Row>(repository.chunk!(2)))).toEqual(alive);
      expect(ids(await collected<Row>(repository.chunk!(1, (query: any) => query.withTrashed())))).toEqual(all);
      for (const { id, name } of rows) {
        const there = alive.includes(Number(id));

        expect(await repository.exists!(Number(id))).toBe(there);
        expect((await repository.firstWhere!({ id: Number(id), name })) !== undefined).toBe(there);
        expect((await repository.update!(Number(id), { name })) !== undefined).toBe(there);
      }

      // As a part of a query that asks it once for every row outside, with another answer for each.
      const outer = (await databaseOf<KinTables>(connections)
        .from('kin_notes')
        .where((n) => exists(repository.query!().where((u: any) => u.id.eq(n.user_id))))
        .rows()) as Row[];
      const notes = (await kyselySql<Row>`select id, user_id from kin_notes`.execute(db)).rows;

      expect(ids(outer)).toEqual(ids(notes.filter(({ user_id: of }) => alive.includes(of as number))));
    }

    // Most of them leave some rows out and some in.
    expect(narrowed).toBeGreaterThan(20);
  }, 30_000);
});

describe.each(drivers)('a repository on a schema the migrations do not describe, on %s', (driver) => {
  interface Loosened {
    pieces: { id: number; team_id: number; name: string; deleted_at: string | null };
  }
  class Pieces extends Repository<'pieces', Loosened> {
    static table = 'pieces' as const;
    override query() {
      return super.query().where((piece) => piece.team_id.eq(1));
    }
  }
  const create = `create table pieces (id integer not null primary key, team_id integer not null, name varchar(50) not null, deleted_at varchar(30))`;
  const rows =
    "insert into pieces (id, team_id, name, deleted_at) values (1, 1, 'a', null), (2, 2, 'b', null), (3, 1, 'c', '2026')";

  it('findBy() on a JSON column of a schema another tool manages is what the other class gives', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    interface Documents {
      documents: { id: number; data: unknown };
    }
    class Own extends Repository<'documents', Documents> {
      static table = 'documents' as const;
    }
    class Other extends KyselyRepository<'documents', Documents> {
      static table = 'documents' as const;
    }

    try {
      await kyselySql
        .raw(`create table documents (id integer not null primary key, data ${driver === 'pgsql' ? 'jsonb' : 'json'})`)
        .execute(connections.get());
      await kyselySql.raw(`insert into documents values (1, '{"a":1}'), (2, '5')`).execute(connections.get());
      const seen = [];

      for (const repository of [new Own(connections), new Other(connections)]) {
        const results = [];

        for (const value of ['{"a":1}', 5, '5', { a: 1 }, ['x']])
          results.push(
            await loose(repository).findBy!('data', value).then(
              (row: unknown) => ({ row }),
              () => ({ refused: true }),
            ),
          );
        seen.push(results);
      }

      expect(seen[0]).toEqual(seen[1]);
      if (driver !== 'mysql')
        expect(seen[0]).toContainEqual(expect.objectContaining({ row: expect.objectContaining({ id: 1 }) }));
    } finally {
      await close();
    }
  });

  it('chunk() takes a key of bytes', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    class Blobs extends Repository<'blobs', { blobs: { id: Uint8Array } }> {
      static table = 'blobs' as const;
      static primaryKey = 'id' as const;
    }

    try {
      const type = driver === 'pgsql' ? 'bytea' : driver === 'mysql' ? 'varbinary(8)' : 'blob';

      await kyselySql.raw(`create table blobs (id ${type} not null primary key)`).execute(connections.get());
      for (const id of [[2], [1, 255]])
        await connections
          .get<any>()
          .insertInto('blobs')
          .values({ id: Buffer.from(id) })
          .execute();
      expect((await collected(new Blobs(connections).chunk(1))).map(({ id }) => [...id])).toEqual([[1, 255], [2]]);
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'sqlite')('chunk() stops at a key of another type than the schema names', async () => {
    const { connections, close } = await freshConnections(driver);

    try {
      await new Migrator(
        { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
        connections,
      ).migrate();
      await kyselySql.raw("insert into tariffs (code, label) values (1.5, 'a'), ('abc', 'b')").execute(connections.get());
      await expect(collected(new Tariffs(connections).chunk(1))).rejects.toThrow(
        'whose key "code" is not of the type the schema names for it',
      );
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'mysql')('casts a decimal in the condition of a scoped binding', async () => {
    const { connections, close } = await freshConnections(driver);
    const sent: string[] = [];

    try {
      await new Migrator(
        { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
        connections,
      ).migrate();
      await seedCrews(connections.get(), driver);
      connections.onQuery(({ sql: text }) => sent.push(text));
      expect(
        await new Tolls(connections).resolveRouteBinding('1', {
          ctx,
          scope: { param: 'tariff', parent: { code: '12.50' }, column: 'tariff_id' },
        }),
      ).toMatchObject({ id: 1 });
      expect(sent.at(-1)).toContain('`tolls`.`tariff_id` = cast(? as decimal(');
      expect(sent.at(-1)).toMatch(/limit \?$/);
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'mysql')('findBy() compares bytes, whatever the collation says, and reads one row', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });
    const sent: string[] = [];

    class Names extends Repository<'names', { names: { id: number; name: string } }> {
      static table = 'names' as const;
    }

    try {
      await kyselySql
        .raw('create table names (id int not null primary key, name varchar(20) collate utf8mb4_0900_ai_ci not null)')
        .execute(connections.get());
      await kyselySql.raw("insert into names values (1, 'ada'), (2, 'ADA')").execute(connections.get());
      connections.onQuery(({ sql: text }) => sent.push(text));
      expect(await new Names(connections).findBy('name', 'ADA')).toEqual({ id: 2, name: 'ADA' });
      expect(sent.at(-1)).toMatch(/limit \?$/);
    } finally {
      await close();
    }
  });

  it('has every row where another tool manages the schema, and narrows its writes', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    try {
      await kyselySql.raw(create).execute(connections.get());
      await kyselySql.raw(rows).execute(connections.get());
      const pieces = loose(new Pieces(connections));

      // Nothing marks the table with softDeletes(), so a column of that name is one like any other.
      expect(await pieces.count!()).toBe(2);
      expect(await pieces.find!(2)).toBeUndefined();
      expect(await pieces.update!(2, { name: 'x' })).toBeUndefined();
      expect(await pieces.delete!(2)).toBe(false);
      expect(await pieces.update!(1, { name: 'y' })).toMatchObject({ id: 1, name: 'y' });
      expect(await pieces.delete!(3)).toBe(true);
      expect((await collected(pieces.chunk!(1))).map(({ id }: any) => id)).toEqual([1]);
      expect((await kyselySql<{ name: string }>`select name from pieces order by id`.execute(connections.get())).rows).toEqual([
        { name: 'y' },
        { name: 'b' },
      ]);
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'sqlite')('chunk() stops at a key that is NULL', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    class Codes extends Repository<'codes', { codes: { code: string } }> {
      static table = 'codes' as const;
      static primaryKey = 'code' as const;
    }
    const seen: unknown[] = [];

    try {
      // SQLite lets a primary key that is no integer be NULL.
      await kyselySql.raw('create table codes (code text primary key)').execute(connections.get());
      await kyselySql.raw("insert into codes values (null), ('a')").execute(connections.get());
      await expect(
        (async () => {
          for await (const rows of new Codes(connections).chunk(1)) seen.push(...rows);
        })(),
      ).rejects.toThrow(
        'chunk() found a row of "codes" whose key "code" is NULL, so it does not know where the next batch starts.',
      );
      expect(seen).toEqual([{ code: 'a' }]);
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'mysql')('chunk() ends when raw SQL changed the type of the key', async () => {
    const { connections, close } = await freshConnections(driver);
    const seen: unknown[] = [];

    try {
      await new Migrator(
        { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
        connections,
      ).migrate();
      // A float is compared in more digits than it gives: the 0.1 in the row is greater than the 0.1 that is read of it.
      await kyselySql.raw('drop table tolls').execute(connections.get());
      await kyselySql.raw('alter table tariffs modify code float not null').execute(connections.get());
      await kyselySql.raw("insert into tariffs (code, label) values (0.1, 'a'), (0.5, 'b')").execute(connections.get());
      await expect(
        (async () => {
          for await (const rows of new Tariffs(connections).chunk(1)) {
            seen.push(...rows);
            if (seen.length > 5) break;
          }
        })(),
      ).rejects.toThrow('chunk() found the last row of the batch before again: "tariffs"."code"');
      expect(seen).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it.runIf(driver === 'mysql')('takes a key of another spelling for another row, whatever the collation says', async () => {
    const { connections, close } = await freshConnections(driver, { managed: false });

    interface Coded {
      codes: { code: string; name: string };
    }
    class Codes extends Repository<'codes', Coded> {
      static table = 'codes' as const;
      static primaryKey = 'code' as const;
      override query() {
        return super.query().where((row) => row.name.ne('hidden'));
      }
    }

    try {
      await kyselySql
        .raw('create table codes (code varchar(20) collate utf8mb4_0900_ai_ci not null primary key, name varchar(20) not null)')
        .execute(connections.get());
      await kyselySql.raw("insert into codes values ('ada', 'a')").execute(connections.get());
      const codes = loose(new Codes(connections));

      expect(await codes.find!('ADA')).toBeUndefined();
      expect(await codes.update!('ADA', { name: 'x' })).toBeUndefined();
      expect(await codes.delete!('ADA')).toBe(false);
      expect(await codes.find!('ada')).toEqual({ code: 'ada', name: 'a' });
      expect(await codes.update!('ada', { name: 'b' })).toEqual({ code: 'ada', name: 'b' });
    } finally {
      await close();
    }
  });

  it('refuses a table that raw SQL of a migration made, and sends nothing for it', async () => {
    const { connections, close } = await freshConnections(driver);

    try {
      await kyselySql.raw(create).execute(connections.get());
      const pieces = loose(new Pieces(connections));

      await expect(pieces.find!(1)).rejects.toThrow('pieces is not a table the migrations created with schema.create()');
      await expect(pieces.count!()).rejects.toThrow('pieces');
      await expect(pieces.update!(1, { name: 'x' })).rejects.toThrow('schema.create()');

      const piece = (id: number) => ({ id, team_id: 1, name: 'p' });
      const writes = {
        insert: () => pieces.insert!(piece(1)),
        tryInsert: () => pieces.tryInsert!(piece(2)),
        insertMany: () => pieces.insertMany!([piece(3)]),
        tryInsertMany: () => pieces.tryInsertMany!([piece(4)]),
        returning: () => pieces.insertMany!([piece(5)], { returning: ['id'] }),
        insertMissing: () => pieces.insertMissing!([piece(6)], { on: ['id'] }),
      };
      const outcomes: Record<string, string> = {};

      for (const [name, write] of Object.entries(writes))
        outcomes[name] = await write().then(
          () => 'written',
          (error: Error) => error.message,
        );
      // On MySQL `insert()` reads the row back by its primary key, which it does not know of such a table.
      const refusedBy = driver === 'mysql' ? 'reads the row back' : 'written';

      expect(outcomes).toEqual({
        insert: expect.stringContaining(refusedBy) as string,
        tryInsert: expect.stringContaining(refusedBy) as string,
        insertMany: 'written',
        tryInsertMany: 'written',
        returning: expect.stringContaining('not a column of it') as string,
        insertMissing: expect.stringContaining('not a column of it') as string,
      });
    } finally {
      await close();
    }
  });

  it.skipIf(driver === 'sqlite')('changes nothing when raw SQL took the primary key away and two rows have one id', async () => {
    const { connections, close } = await freshConnections(driver);

    try {
      await new Migrator(
        { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
        connections,
      ).migrate();
      await kyselySql
        .raw(`alter table ports drop ${driver === 'mysql' ? 'primary key' : 'constraint ports_pkey'}`)
        .execute(connections.get());
      await connections
        .get<any>()
        .insertInto('ports')
        .values([
          { id: PORT, name: 'one' },
          { id: PORT, name: 'two' },
        ])
        .execute();
      class Some extends Ports {
        override query() {
          return super.query().where((port) => port.name.ne('three'));
        }
      }
      for (const write of ['update', 'delete', 'forceDelete'])
        await expect(loose(new Some(connections))[write]!(PORT, { name: 'x' }), write).rejects.toThrow('2 rows of ports');
      expect(await new Ports(connections).pluck('name')).toEqual(['one', 'two']);
    } finally {
      await close();
    }
  });
});

/** Every write by id, and the row it is for: 1 is live, 2 soft-deleted. */
const byId: readonly (readonly [string, number, (repository: Loose, id: number) => Promise<unknown>])[] = [
  ['update()', 1, (repository, id) => repository.update!(id, { name: 'mine' })],
  ['tryUpdate()', 1, (repository, id) => repository.tryUpdate!(id, { name: 'mine' })],
  ['delete()', 1, (repository, id) => repository.delete!(id)],
  ['forceDelete()', 1, (repository, id) => repository.forceDelete!(id)],
  ['restore()', 2, (repository, id) => repository.restore!(id)],
];

describe.each(drivers)('a write by id on a table whose key the database has wider, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  class Widened extends Repository<'widened', WidenedTables> {
    static table = 'widened' as const;
    override query() {
      return super.query().where((row) => row.tenant_id.eq(1));
    }
  }
  class Both extends Repository<'widened', WidenedTables> {
    static table = 'widened' as const;
    override query() {
      return super.query().where((row) => row.tenant_id.gt(0));
    }
  }
  const rows = async () =>
    (
      await kyselySql<{
        tenant_id: number;
        name: string;
        gone: unknown;
      }>`select tenant_id, name, deleted_at is not null as gone from widened order by tenant_id`.execute(connections.get())
    ).rows.map(({ tenant_id, name, gone }) => `${tenant_id} ${name}${Number(gone) ? ' gone' : ''}`);
  const seed = async (id: number) => {
    await kyselySql`delete from widened`.execute(connections.get());
    for (const tenant of [1, 2])
      await connections
        .get<any>()
        .insertInto('widened')
        .values({ id, tenant_id: tenant, name: tenant === 1 ? 'own' : 'other', deleted_at: id === 2 ? GONE : null })
        .execute();
  };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator(
      { modules: [widenedModule], root: workspaceTempDir('marmeon-query-repository-') } as unknown as Application,
      connections,
    ).migrate();
    await widen(connections, driver);
    await new Widened(connections).count();
  });
  afterAll(() => close());

  it.each(byId)('%s changes one row where the key names several and the scope one of them', async (name, id, write) => {
    await seed(id);
    const before = await rows();
    const written = write(loose(new Widened(connections)), id);

    // MySQL reads the row back by its key alone, which finds both: nothing is changed.
    if (driver === 'mysql' && name.endsWith('pdate()')) {
      await expect(written).rejects.toThrow('found 2 rows');
      expect(await rows()).toEqual(before);

      return;
    }

    await written;
    const own = {
      'update()': ['1 mine'],
      'tryUpdate()': ['1 mine'],
      'delete()': ['1 own gone'],
      'forceDelete()': [],
      'restore()': ['1 own'],
    }[name]!;

    expect(await rows()).toEqual([...own, before[1]]);
  });

  it.each(byId)('%s rolls back where the scope has two rows of one key', async (_name, id, write) => {
    await seed(id);
    const before = await rows();

    await expect(write(loose(new Both(connections)), id)).rejects.toThrow(TypeError);
    expect(await rows()).toEqual(before);
  });
});

describe.each(drivers.flatMap((driver) => [true, false].map((managed) => [driver, managed] as const)))(
  'the query log of a write whose scope asks for a secret, on %s with managed %s',
  (driver, managed) => {
    const HASH = 'ab'.repeat(32);
    let connections: Connections;
    let drop: () => Promise<void>;
    let app: ReturnType<typeof appOf>;

    class Hashed extends Repository<
      'u_keys',
      { u_keys: { id: number; name: string; token: Secret<string>; deleted_at: Timestamp | null } }
    > {
      static table = 'u_keys' as const;
      static primaryKey = 'id' as const;
      override query() {
        return super.query().where((row) => row.token.equalsHash(HASH));
      }
    }
    class CrewsOfSailors extends Crews {
      override query() {
        return super
          .query()
          .where((crew) => has(crew as never, 'sailors' as never, (q: any) => q.where((s: any) => s.pin.reveal().eq('p-1'))));
      }
    }
    class Revealed extends Sailors {
      override query() {
        return super.query().where((s) => s.pin.reveal().eq('p'));
      }
    }

    beforeAll(async () => {
      const fresh = await freshDatabase(driver, { managed });
      const root = workspaceTempDir('marmeon-query-mark-');

      drop = fresh.drop;
      app = appOf(managed ? crewModules(driver) : [], root);
      connections = new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
      if (managed) {
        await new Migrator(app, connections).migrate();
        await seedCrews(connections.get(), driver);
      } else
        await kyselySql
          .raw(
            'create table u_keys (id integer not null primary key, name varchar(50), token varchar(100), deleted_at varchar(40))',
          )
          .execute(connections.get());
    });
    afterAll(async () => {
      await connections.destroy();
      await drop();
    });

    /** Row 1 is live, row 2 soft-deleted. */
    const seed = async () => {
      if (managed) {
        await kyselySql`delete from sailors where id > 10`.execute(connections.get());
        await connections
          .get<any>()
          .insertInto('sailors')
          .values([
            { id: 11, crew_id: 1, name: 'Di', pin: 'p' },
            { id: 12, crew_id: 1, name: 'Ed', pin: 'p', deleted_at: GONE },
          ])
          .execute();
      } else {
        await kyselySql`delete from u_keys`.execute(connections.get());
        await kyselySql
          .raw(`insert into u_keys (id, name, token, deleted_at) values (1, 'a', '${HASH}', null), (2, 'b', '${HASH}', 'x')`)
          .execute(connections.get());
      }
    };

    it.each(byId)('%s is marked secret', async (_name, id, write) => {
      await seed();
      const repository = loose(managed ? new Revealed(connections) : new Hashed(connections));
      const seen: DbQueryMessage[] = [];
      const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });

      try {
        await write(repository, managed ? id + 10 : id);
      } finally {
        off();
      }

      // The write itself, and the read before it: each one asks for the secret.
      const asking = seen.filter(({ sql }) => /token|pin/.test(sql));

      expect(asking.map(({ secret }) => secret)).toEqual(asking.map(() => true));
      expect(asking.some(({ sql }) => /^(?:update|delete)/i.test(sql))).toBe(true);
    });

    // Only a migrated schema has relations.
    it.runIf(managed)('relation() is marked secret', async () => {
      await seed();
      await connections.get<any>().insertInto('sailors').values({ id: 40, crew_id: 2, name: 'Hu', pin: 'p-1' }).execute();
      const seen: DbQueryMessage[] = [];
      const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });

      try {
        await loose(new CrewsOfSailors(connections)).relation!(2, 'sailors').create({ id: 41, name: 'Una', pin: 'p' });
      } finally {
        off();
      }

      const asking = seen.filter(({ sql }) => /pin/.test(sql) && !/^insert/i.test(sql));

      expect(asking.length).toBeGreaterThan(0);
      expect(asking.map(({ secret }) => secret)).toEqual(asking.map(() => true));
    });
  },
);
