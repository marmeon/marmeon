import type { Application } from '@marmeon/core';
import { NoResultError, type KyselyPlugin } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Crews, crewModules, type CrewTables, type Loose, PORT, Ports, Sailors, seedCrews } from './__fixtures__/crews.ts';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import { Migrator, RecordNotFoundError, Repository, type Connection, type Connections } from './index.ts';

// An app narrows what a repository reads by overriding `query()`. These tests say which methods go through it, how often and when.

/** What happened, in order: `query()` and `returned` (the method gave its promise back), and each statement but those that begin or end a transaction. */
let log: string[] = [];

/** A team's view of the tables: only what belongs to the first crew. */
class NorthSailors extends Sailors {
  override query() {
    log.push('query()');

    return super.query().where('sailors.crew_id', '=', 1);
  }
}
class NorthCrews extends Crews {
  override query() {
    log.push('query()');

    return super.query().where('crews.id', '=', 1);
  }
}
class CountedPorts extends Ports {
  override query() {
    log.push('query()');

    return super.query();
  }
}
class ClosedSailors extends Sailors {
  static readonly error = new Error('closed');
  override query(): ReturnType<Sailors['query']> {
    throw ClosedSailors.error;
  }
}

/** A terminal method of a query, and what a wrapper gives in its place: the answer of a filter that leaves no row. */
const unseen = { executeTakeFirst: async () => undefined, execute: async () => [] } as const;

/** `query` as an app may hand it out: wrapped, so that `terminal` filters what every query built from it reads. */
function filtering<Q extends object>(query: Q, terminal: keyof typeof unseen): Q {
  return new Proxy(query, {
    get(target, property) {
      if (property === terminal) return unseen[terminal];
      const member: unknown = Reflect.get(target, property, target);

      if (typeof member !== 'function') return member;

      return (...args: unknown[]) => {
        const result: unknown = member.apply(target, args);

        return typeof (result as { execute?: unknown } | undefined)?.execute === 'function'
          ? filtering(result as object, terminal)
          : result;
      };
    },
  });
}

const ctx = {} as never;
const inCrew = (id: number) => ({ ctx, scope: { param: 'crew', parent: { id }, column: 'crew_id' } });

/** `findOrFail()`'s answer for a row that is not there. */
function missing(error: unknown): undefined {
  if (!(error instanceof RecordNotFoundError)) throw error;
}

async function batches(iterable: AsyncIterable<unknown[]>): Promise<unknown[]> {
  const all: unknown[] = [];

  for await (const batch of iterable) all.push(...batch);

  return all;
}

describe('the members of a repository', () => {
  const collides =
    "A new member with a string name, a protected one too, collides with a member of that name in an app's repository: name it by a symbol or keep it `#private`. A public one that apps are meant to call goes into this list and gets its line in the upgrade guide.";

  it('has these names on its prototypes and its classes, and none on its instances', () => {
    const names = new Set<string>();

    for (let at: object = Repository.prototype; at !== Object.prototype; at = Object.getPrototypeOf(at) as object) {
      for (const name of Object.getOwnPropertyNames(at)) names.add(name);
    }

    expect([...names].sort(), collides).toEqual([
      'chunk',
      'constructor',
      'count',
      'db',
      'delete',
      'exactComparison',
      'exists',
      'find',
      'findBy',
      'findByRouteKey',
      'findOrFail',
      'firstWhere',
      'forceDelete',
      'insert',
      'insertMany',
      'insertMissing',
      'paginate',
      'pluck',
      'query',
      'relation',
      'resolveRouteBinding',
      'restore',
      'table',
      'transaction',
      'tryInsert',
      'tryInsertMany',
      'tryUpdate',
      'update',
      'using',
    ]);
    expect(Object.getOwnPropertyNames(new Sailors({ get: () => ({}) } as unknown as Connections)), collides).toEqual([]);
    const statics = new Set<string>();

    for (let at: object = Repository; at !== Function.prototype; at = Object.getPrototypeOf(at) as object) {
      for (const name of Object.getOwnPropertyNames(at)) statics.add(name);
    }

    // `inject` is derived by the build.
    expect([...statics].sort(), collides).toEqual(['inject', 'length', 'name', 'prototype', 'routeBindingScoped']);
  });
});

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('an overridden query() of a repository on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Connection<CrewTables>;
  let sailors: Loose;
  let north: Loose;
  let crews: Loose;
  let ports: Loose;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules: crewModules(driver), root: '/' } as unknown as Application, connections).migrate();
    db = connections.get<CrewTables>();
    await seedCrews(db, driver);
    sailors = new Sailors(connections) as unknown as Loose;
    north = new NorthSailors(connections) as unknown as Loose;
    crews = new NorthCrews(connections) as unknown as Loose;
    ports = new CountedPorts(connections) as unknown as Loose;
    // The schema is known before the first case.
    await sailors.count!();
    connections.onQuery((query) => {
      if (!/^(?:begin|commit|rollback)/.test(query.sql)) log.push('statement');
    });
  });
  afterAll(() => close());
  beforeEach(() => {
    log = [];
  });

  /** Calls `method`, notes when it returned, and gives its result. */
  const observed = async (method: () => Promise<unknown>): Promise<unknown> => {
    const result = method();

    log.push('returned');

    return result;
  };

  // Sailor 1 is in the crew `query()` narrows to, sailor 3 is not. `pluck()`, `count()` and the first step of `chunk()` open their query before
  // they hand back a promise, the others only once they have asked for the schema.
  const later = ['returned', 'query()', 'statement'];
  const atOnce = ['query()', 'returned', 'statement'];
  const reads: readonly (readonly [string, (repository: Loose, id: number, name: string) => Promise<unknown>, string[]])[] = [
    ['find()', (repository, id) => repository.find!(id), later],
    ['findOrFail()', (repository, id) => repository.findOrFail!(id), later],
    ['findOrFail() with a relation', (repository, id) => repository.findOrFail!(id, { with: ['crew'] }), later],
    ['exists()', (repository, id) => repository.exists!(id), later],
    ['findBy()', (repository, _id, name) => repository.findBy!('name', name), later],
    ['firstWhere()', (repository, id, name) => repository.firstWhere!({ id, name, deleted_at: null }), later],
    ['resolveRouteBinding()', (repository, id) => repository.resolveRouteBinding!(String(id), { ctx }), later],
    [
      'resolveRouteBinding() scoped',
      (repository, id) => repository.resolveRouteBinding!(String(id), inCrew(id === 3 ? 2 : 1)),
      later,
    ],
    ['findByRouteKey()', (repository, id) => repository.findByRouteKey!(String(id)), later],
  ];

  it.each(reads)('narrows %s, called once and when the statement is due', async (_name, read, events) => {
    // Without the override both are there.
    for (const [id, name] of [
      [1, 'Ada'],
      [3, 'Cy'],
    ] as const)
      expect(await read(sailors, id, name)).toBeTruthy();
    log = [];
    expect(await observed(() => read(north, 1, 'Ada'))).toBeTruthy();
    expect(log).toEqual(events);
    log = [];
    expect([undefined, false]).toContain(await observed(() => read(north, 3, 'Cy')).catch(missing));
    expect(log).toEqual(events);
  });

  it.each([
    ['pluck()', (repository: Loose) => repository.pluck!('name'), ['Ada', 'Bo', 'Cy'], ['Ada', 'Bo']],
    ['count()', (repository: Loose) => repository.count!(), 3, 2],
    [
      'chunk()',
      async (repository: Loose) => (await batches(repository.chunk!(5))).map((row) => (row as { name: string }).name),
      ['Ada', 'Bo', 'Cy'],
      ['Ada', 'Bo'],
    ],
  ] as const)('narrows %s, called once and at once', async (_name, read, all, some) => {
    expect(await read(sailors)).toEqual(all);
    log = [];
    expect(await observed(() => read(north))).toEqual(some);
    expect(log).toEqual(atOnce);
  });

  // Which terminal method each read ends in: `executeTakeFirst()` for one row, `execute()` for many and, on MySQL, for a row by its key, of which
  // it asks for two. `firstWhere()` asks for one everywhere.
  it.each(['executeTakeFirst', 'execute'] as const)('hands every read the row or rows its %s() gives', async (terminal) => {
    class FilteredSailors extends Sailors {
      override query() {
        return filtering(super.query(), terminal);
      }
    }
    class FilteredCrews extends Crews {
      override query() {
        return filtering(super.query(), terminal);
      }
    }
    const filtered = new FilteredSailors(connections) as unknown as Loose;
    const one = terminal === 'executeTakeFirst';
    // Whether the filter reaches a row read by its key, and one `firstWhere()` reads.
    const byKey = one ? driver !== 'mysql' : driver === 'mysql';
    const seen = async (run: () => Promise<unknown>) => Boolean(await run().catch(missing));

    expect({
      find: await seen(() => filtered.find!(1)),
      findOrFail: await seen(() => filtered.findOrFail!(1)),
      withRelation: await seen(() => filtered.findOrFail!(1, { with: ['crew'] })),
      exists: await seen(() => filtered.exists!(1)),
      findBy: await seen(() => filtered.findBy!('name', 'Ada')),
      firstWhere: await seen(() => filtered.firstWhere!({ id: 1, name: 'Ada' })),
      binding: await seen(() => filtered.resolveRouteBinding!('1', { ctx })),
      scoped: await seen(() => filtered.resolveRouteBinding!('1', inCrew(1))),
      routeKey: await seen(() => filtered.findByRouteKey!('1')),
    }).toEqual({
      find: !byKey,
      findOrFail: !byKey,
      withRelation: !byKey,
      exists: !byKey,
      findBy: !one,
      firstWhere: !one,
      binding: !byKey,
      scoped: !byKey,
      routeKey: !byKey,
    });
    const written = new FilteredCrews(connections) as unknown as Loose;
    const relation = written.relation!(1, 'sailors').createMany([]);

    if (byKey) await expect(relation).rejects.toBeInstanceOf(RecordNotFoundError);
    else expect(await relation).toEqual([]);
    // Many rows come from execute(), and the count from executeTakeFirstOrThrow(), which neither filter wraps.
    expect(await filtered.pluck!('name')).toEqual(one ? ['Ada', 'Bo', 'Cy'] : []);
    expect(await batches(filtered.chunk!(5))).toHaveLength(one ? 3 : 0);
    expect(await filtered.count!()).toBe(3);
  });

  it('narrows the row relation() writes through: one it leaves out is a 404', async () => {
    expect(await observed(() => crews.relation!(1, 'sailors').createMany([]))).toEqual([]);
    expect(log).toEqual(later);
    log = [];
    await expect(crews.relation!(2, 'sailors').createMany([])).rejects.toBeInstanceOf(RecordNotFoundError);
    expect(log).toEqual(['query()', 'statement']);
  });

  it('is not called where the value is refused first, and called once where it is looked at after', async () => {
    const calls = async (run: () => Promise<unknown>) => {
      log = [];
      const result = await run().catch((error: Error) => error);

      return { result, log };
    };

    expect(await calls(() => ports.find!('kiel'))).toEqual({ result: undefined, log: [] });
    expect(await calls(() => ports.find!(PORT))).toMatchObject({ log: ['query()', 'statement'] });
    expect(await calls(() => north.resolveRouteBinding!('one', { ctx }))).toEqual({ result: undefined, log: [] });
    expect(await calls(() => north.firstWhere!({}))).toMatchObject({ result: expect.any(TypeError), log: [] });
    expect(await calls(() => north.firstWhere!({ pin: 'pin-1' }))).toMatchObject({ result: expect.any(TypeError), log: [] });
    expect(await calls(() => north.firstWhere!({ name: undefined }))).toMatchObject({
      result: expect.any(TypeError),
      log: ['query()'],
    });
    // A number is no value of a boolean column on MySQL, which would compare it as one: no statement.
    expect((await calls(() => north.firstWhere!({ aboard: 7 }))).log).toEqual(
      driver === 'mysql' ? ['query()'] : ['query()', 'statement'],
    );
    expect(
      await calls(() => north.resolveRouteBinding!('1', { ctx, scope: { param: 'crew', parent: {}, column: 'crew_id' } })),
    ).toEqual({
      result: undefined,
      log: ['query()'],
    });
    expect(
      await calls(() => north.resolveRouteBinding!('1', { ctx, scope: { param: 'crew', parent: { id: 1 }, column: 'name' } })),
    ).toMatchObject({ result: expect.any(TypeError), log: ['query()'] });
  });

  it('rejects with what it throws — never a throw of the method itself, and before `firstWhere()` or a scope refuses a value', async () => {
    const closed = new ClosedSailors(connections) as unknown as Loose;
    const relation = new (class extends Crews {
      override query(): ReturnType<Crews['query']> {
        throw ClosedSailors.error;
      }
    })(connections) as unknown as Loose;

    for (const [name, run] of [
      ...reads.map(([name, read]) => [name, () => read(closed, 1, 'Ada')] as const),
      ['pluck()', () => closed.pluck!('name')],
      ['count()', () => closed.count!()],
      ['chunk()', () => batches(closed.chunk!(2))],
      ['firstWhere() without a value', () => closed.firstWhere!({ name: undefined })],
      [
        'a binding scoped by no foreign key',
        () => closed.resolveRouteBinding!('1', { ctx, scope: { param: 'crew', parent: {}, column: 'name' } }),
      ],
      ['relation()', () => relation.relation!(1, 'sailors').createMany([])],
    ] as const) {
      const promise = run();

      expect(promise, name).toBeInstanceOf(Promise);
      await expect(promise, name).rejects.toBe(ClosedSailors.error);
    }
  });

  it('gives count() no row to read: the error is the one of a query without a result', async () => {
    class NoSailors extends Sailors {
      override query() {
        return super.query().limit(0);
      }
    }

    await expect(new NoSailors(connections).count()).rejects.toBeInstanceOf(NoResultError);
  });

  it('is asked for one column by its name, as an app would select it', async () => {
    const selected: unknown[] = [];
    const recording = <Q extends object>(query: Q): Q =>
      new Proxy(query, {
        get(target, property) {
          const member: unknown = Reflect.get(target, property, target);

          if (typeof member !== 'function') return member;

          return (...args: unknown[]) => {
            if (property === 'select' && typeof args[0] !== 'function') selected.push(args[0]);
            const result: unknown = member.apply(target, args);

            return typeof (result as { execute?: unknown } | undefined)?.execute === 'function'
              ? recording(result as object)
              : result;
          };
        },
      });

    class SeenSailors extends Sailors {
      override query() {
        return recording(super.query());
      }
    }
    class SeenCrews extends Crews {
      override query() {
        return recording(super.query());
      }
    }

    expect(await new SeenSailors(connections).pluck('name')).toContain('Ada');
    await (new SeenCrews(connections) as unknown as Loose).relation!(1, 'sailors').createMany([]);
    expect(selected).toEqual(['name', 'id']);
  });

  it('is not asked by update(), delete(), restore() and forceDelete()', async () => {
    await db
      .insertInto('sailors')
      .values({ id: 9, crew_id: 2, name: 'Di', pin: 'pin-9' } as never)
      .execute();
    log = [];
    expect(await north.update!(9, { name: 'Dee' })).toMatchObject({ id: 9, name: 'Dee' });
    expect(await north.delete!(9)).toBe(true);
    expect(await north.restore!(9)).toBe(true);
    expect(await north.forceDelete!(9)).toBe(true);
    expect(log.length).toBeGreaterThanOrEqual(4);
    expect(log).not.toContain('query()');
    expect(await sailors.exists!(9)).toBe(false);
  });

  it('holds in using(trx): the copy narrows as well, reads what the transaction wrote, and keeps the private members of the class', async () => {
    class Tagged extends NorthSailors {
      #tag = 'private';
      tag() {
        return this.#tag;
      }
    }
    const undo = new Error('undo');

    await expect(
      db.transaction().execute(async (trx) => {
        const copy = new Tagged(connections).using(trx as never);
        const loose = copy as unknown as Loose;

        await trx
          .insertInto('sailors')
          .values([
            { id: 7, crew_id: 1, name: 'Eve', pin: 'pin-7' },
            { id: 8, crew_id: 2, name: 'Fay', pin: 'pin-8' },
          ] as never)
          .execute();
        expect(copy).toBeInstanceOf(Tagged);
        expect(copy.tag()).toBe('private');
        expect(await loose.find!(7)).toMatchObject({ name: 'Eve' });
        expect(await loose.find!(8)).toBeUndefined();
        expect(await loose.count!()).toBe(3);
        expect(await batches(loose.chunk!(1))).toHaveLength(3);
        throw undo;
      }),
    ).rejects.toBe(undo);
    expect(await sailors.exists!(7)).toBe(false);
  });
});

describe.each(drivers)('other members an app overrides on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules: crewModules(driver), root: '/' } as unknown as Application, connections).migrate();
    await seedCrews(connections.get(), driver);
  });
  afterAll(() => close());

  it('tryInsert() calls insert(), tryUpdate() calls update()', async () => {
    const called: string[] = [];

    class Audited extends Sailors {
      override insert(values: any): Promise<any> {
        called.push('insert');

        return super.insert(values);
      }

      override update(id: never, values: any): Promise<any> {
        called.push('update');

        return super.update(id, values);
      }
    }
    const audited = new Audited(connections) as unknown as Loose;

    expect(await audited.tryInsert!({ id: 4, crew_id: 1, name: 'Gil', pin: 'pin-4' })).toMatchObject({ ok: true });
    expect(await audited.tryUpdate!(2, { name: 'Bob' })).toMatchObject({ ok: true });
    expect(called).toEqual(['insert', 'update']);
  });

  it('runs paginate() on what `db` gives, and bound also transaction() and the writes in a transaction; unbound, no write goes through it', async () => {
    let plugged = 0;
    const plugin: KyselyPlugin = {
      transformQuery: ({ node }) => {
        plugged++;

        return node;
      },
      transformResult: async ({ result }) => result,
    };

    class Plugged extends Sailors {
      protected override get db() {
        return super.db.withPlugin(plugin);
      }

      own() {
        return this.db.selectFrom('sailors').select('id').execute();
      }
    }
    class PluggedCrews extends Crews {
      protected override get db() {
        return super.db.withPlugin(plugin);
      }
    }
    /** How many statements of `run` went through the plugin of `db`. */
    const through = async (run: () => Promise<unknown>) => {
      const before = plugged;

      await run();

      return plugged - before;
    };
    /** The writes, one for each path a statement takes, on rows of their own. */
    const writes = async (repository: Loose, crews: Loose) => ({
      insert: await through(() => repository.insert!({ id: 20, crew_id: 1, name: 'Hal', pin: 'pin-20' })),
      insertMany: await through(() => repository.insertMany!([{ id: 21, crew_id: 1, name: 'Ivy', pin: 'pin-21' }])),
      insertMissing: await through(() =>
        repository.insertMissing!([{ id: 22, crew_id: 1, name: 'Jo', pin: 'pin-22' }], { on: ['name'] }),
      ),
      relation: await through(() => crews.relation!(1, 'sailors').createMany([{ id: 23, name: 'Lu', pin: 'pin-23' }])),
      update: await through(() => repository.update!(20, { name: 'Hale' })),
      delete: await through(() => repository.delete!(20)),
      restore: await through(() => repository.restore!(20)),
      forceDelete: await through(async () => {
        for (const id of [20, 21, 22, 23]) expect(await repository.forceDelete!(id)).toBe(true);
      }),
    });
    const unbound = new Plugged(connections);
    // Bound to a connection that is no transaction, transaction() starts one on `db` itself.
    const sailors = unbound.using(connections.get<CrewTables>());
    const loose = sailors as unknown as Loose;

    expect(await through(() => sailors.own())).toBe(1);
    await loose.find!(1);
    await loose.count!();
    await loose.pluck!('name');
    expect(plugged).toBe(1);
    const crews = new PluggedCrews(connections);

    expect(await writes(unbound as unknown as Loose, crews as unknown as Loose)).toEqual({
      insert: 0,
      insertMany: 0,
      insertMissing: 0,
      relation: 0,
      update: 0,
      delete: 0,
      restore: 0,
      forceDelete: 0,
    });
    // Bound: what runs in a transaction of the class (some writes, and on MySQL all of these) runs in the one `db` started.
    const bound = await writes(loose, crews.using(connections.get<CrewTables>()) as unknown as Loose);

    expect(Object.fromEntries(Object.entries(bound).map(([write, count]) => [write, count > 0]))).toEqual({
      insert: driver === 'mysql',
      insertMany: true,
      insertMissing: true,
      relation: true,
      update: driver === 'mysql',
      delete: driver === 'mysql',
      restore: driver === 'mysql',
      forceDelete: driver === 'mysql',
    });
    const all = await sailors.count();

    expect(await through(async () => expect(await sailors.transaction((repository) => repository.count())).toBe(all))).toBe(1);
    expect(await through(() => sailors.paginate(sailors.query().select('id').orderBy('id')))).toBeGreaterThan(0);
  });

  it('takes members named `connection`, `read` and `keyColumn`', async () => {
    class Named extends Sailors {
      static connection = 'default';
      connection = 'mine';
      read() {
        return 'read';
      }

      keyColumn() {
        return 'name';
      }
    }
    const named = new Named(connections);

    expect([named.connection, named.read(), named.keyColumn()]).toEqual(['mine', 'read', 'name']);
    expect(await named.find(1 as never)).toMatchObject({ name: 'Ada' });
    expect(await batches(named.chunk(1))).toHaveLength(await named.count());
    // Bound to a connection, transaction() starts one on it.
    const bound = named.using(connections.get<CrewTables>());

    expect(await bound.transaction((repository) => repository.exists(1 as never))).toBe(true);
  });
});
