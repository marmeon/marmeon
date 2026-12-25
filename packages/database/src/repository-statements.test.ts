import type { Application } from '@marmeon/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Berths,
  Crews,
  crewModules,
  Lockers,
  type Loose,
  PORT,
  Ports,
  Sailors,
  seedCrews,
  Tariffs,
  Tolls,
} from './__fixtures__/crews.ts';
import { drivers, freshConnections, unfresh } from './__fixtures__/databases.ts';
import { statements } from './__fixtures__/repository-statements.ts';
import { Migrator, type Connections } from './index.ts';

class NamedSailors extends Sailors {
  static routeKey = 'name';
}
class SharedSailors extends Sailors {
  static routeKey = 'share';
  static routeKeyPattern = /^\d+\.\d+$/;
}

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const ctx = {} as never;

/** Every batch of `chunk()`. */
async function batches(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const all: unknown[] = [];

  for await (const batch of iterable) all.push(batch);

  return all;
}

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('the statements of a repository on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let crews: Loose;
  let sailors: Loose;
  let ports: Loose;
  let tariffs: Loose;
  let berths: Loose;
  let lockers: Loose;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { now: () => NOW }));
    await new Migrator({ modules: crewModules(driver), root: '/' } as unknown as Application, connections).migrate();
    await seedCrews(connections.get(), driver);
    // Rows of the writes' own, so that no case depends on another: a tariff to delete for real, and rows that are already soft-deleted. The row
    // `restore()` brings back is a crew: a sailor more would change how many batches `chunk()` reads.
    const db = connections.get<any>();
    const deletedAt = new Date(NOW);

    await db.insertInto('tariffs').values({ code: '99.50', label: 'gone' }).execute();
    await db.insertInto('crews').values({ id: 10, name: 'west', deleted_at: deletedAt }).execute();
    await db.insertInto('berths').values({ code: '1.50', deleted_at: deletedAt }).execute();
    await db
      .insertInto('sailors')
      .values([{ id: 11, crew_id: 1, name: 'Kim', pin: 'pin-11', deleted_at: deletedAt }])
      .execute();
    crews = new Crews(connections) as unknown as Loose;
    sailors = new Sailors(connections) as unknown as Loose;
    ports = new Ports(connections) as unknown as Loose;
    tariffs = new Tariffs(connections) as unknown as Loose;
    berths = new Berths(connections) as unknown as Loose;
    lockers = new Lockers(connections) as unknown as Loose;
    // The schema is known before the first case.
    await sailors.count!();
  });
  afterAll(() => close());

  const cold = async (run: () => Promise<unknown>): Promise<unknown> => {
    const fresh = unfresh(connections);

    try {
      return await run();
    } finally {
      fresh();
    }
  };

  // Each case sends what `__fixtures__/repository-statements.ts` holds under its name, in this order: text and parameters.
  const cases: readonly (readonly [name: string, run: () => Promise<unknown>])[] = [
    ['find()', () => sailors.find!(1)],
    ['find() while the schema is not known', () => cold(() => sailors.find!(1))],
    ['find() by a UUID', () => ports.find!(PORT.toUpperCase())],
    ['find() by no UUID', () => ports.find!('kiel')],
    ['find() by a decimal', () => tariffs.find!('12.5')],
    ['find() by a secret key', () => lockers.find!('tok-1')],
    ['findOrFail()', () => sailors.findOrFail!(1)],
    ['findOrFail() with a relation', () => sailors.findOrFail!(1, { with: ['crew'] })],
    ['exists()', () => sailors.exists!(1)],
    ['exists() by a decimal', () => tariffs.exists!('12.5')],
    [
      'exactComparison() by a decimal',
      async () => {
        const exact = await tariffs.exactComparison!('code', '12.50');

        await connections
          .get<any>()
          .selectFrom('tariffs')
          .select('code')
          .where('code', '=', exact ? exact.value : '12.50')
          .execute();
      },
    ],
    ['count()', () => sailors.count!()],
    ['count() while the schema is not known', () => cold(() => sailors.count!())],
    ['findBy()', () => sailors.findBy!('name', 'Ada')],
    ['findBy() null', () => sailors.findBy!('share', null)],
    [
      'firstWhere()',
      () =>
        sailors.firstWhere!({
          crew_id: 1,
          name: 'Ada',
          aboard: true,
          share: '12.5',
          badge: new Uint8Array([1, 2]),
          deleted_at: null,
        }),
    ],
    ['firstWhere() with a value of another class', () => sailors.firstWhere!({ name: 'Ada', aboard: 1 })],
    ['pluck()', () => sailors.pluck!('name')],
    ['pluck() while the schema is not known', () => cold(() => sailors.pluck!('name'))],
    ['chunk()', () => batches(sailors.chunk!(2))],
    ['chunk() narrowed', () => batches(sailors.chunk!(2, (query: any) => query.where('aboard', '=', true)))],
    ['paginate()', () => sailors.paginate!((sailors.query!() as any).selectAll().orderBy('id'), { page: 2, perPage: 2 })],
    ['relation()', () => crews.relation!(1, 'sailors').createMany([])],
    ['resolveRouteBinding()', () => sailors.resolveRouteBinding!('1', { ctx })],
    ['resolveRouteBinding() by no key', () => sailors.resolveRouteBinding!('one', { ctx })],
    ['resolveRouteBinding() by a text column', () => new NamedSailors(connections).resolveRouteBinding('Ada', { ctx })],
    ['resolveRouteBinding() by a decimal column', () => new SharedSailors(connections).resolveRouteBinding('12.50', { ctx })],
    [
      'resolveRouteBinding() scoped, with a relation',
      () =>
        sailors.resolveRouteBinding!('1', {
          ctx,
          with: ['crew'],
          scope: { param: 'crew', parent: { id: 1 }, column: 'crew_id' },
        }),
    ],
    ...(driver === 'sqlite'
      ? []
      : ([
          [
            'resolveRouteBinding() scoped by a decimal',
            () =>
              new Tolls(connections).resolveRouteBinding('1', {
                ctx,
                scope: { param: 'tariff', parent: { code: '12.50' }, column: 'tariff_id' },
              }),
          ],
        ] as const)),
    ['findByRouteKey()', () => sailors.findByRouteKey!('1')],
    // The writes by key share the lookup of the reads.
    ['update()', () => sailors.update!(1, { name: 'Ada L.' })],
    ['update() by a decimal', () => tariffs.update!('12.5', { label: 'dawn' })],
    ['delete()', () => sailors.delete!(3)],
    ['restore()', () => crews.restore!(10)],
    ['forceDelete()', () => sailors.forceDelete!(11)],
    ['delete() by a decimal', () => tariffs.delete!('7.25')],
    ['forceDelete() by a decimal', () => tariffs.forceDelete!('99.5')],
    ['restore() by a decimal', () => berths.restore!('1.5')],
  ];

  it('has a case for every recorded method, and a record for every case', () => {
    expect(cases.map(([name]) => name)).toEqual(Object.keys(statements[driver]));
  });

  it.each(cases)('%s', async (name, run) => {
    const sent: (readonly [string, readonly unknown[]])[] = [];
    // This `connections` alone: another run on the same server reports to its own.
    const stop = connections.onQuery((query) => sent.push([query.sql, [...query.parameters]]));

    try {
      await run();
    } finally {
      stop();
    }

    expect(sent).toEqual(statements[driver][name]);
  });
});
