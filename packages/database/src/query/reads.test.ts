import { outsideTransaction } from '@marmeon/core';
import { CompiledQuery, sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import type { ProjectedColumn, SchemaProjection } from '../schema/projection.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { twinsOn, type TwinTables } from './__fixtures__/twins.ts';
import { readsOn } from './builder.ts';
import type { Reads } from './types.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const migrations = new URL('./__fixtures__/migrations/', import.meta.url);
const WIDE_1 = '9007199254740993.1234';
const WIDE_2 = '9007199254740993.1235';

// Each stored text with the instant it means: a server stores the instant, SQLite the text.
const FORMS: [stored: string, instant: string][] = [
  ['2026-11-05T09:00:00.000Z', '2026-11-05T09:00:00Z'],
  ['2026-11-05T10:00:00.000Z', '2026-11-05T10:00:00Z'],
  ['2026-11-05T12:00:00+02:00', '2026-11-05T10:00:00Z'],
  ['2026-11-05T12:00:00+0200', '2026-11-05T10:00:00Z'],
  ['2026-11-05T12:00:00+02', '2026-11-05T10:00:00Z'],
  ['2026-11-05 10:00:00', '2026-11-05T10:00:00Z'],
  ['2026-11-05T10:00:00Z', '2026-11-05T10:00:00Z'],
  ['2026-11-04T20:00:00-14:00', '2026-11-05T10:00:00Z'],
  ['2026-11-05T11:00:00Z', '2026-11-05T11:00:00Z'],
];
const TEN = '2026-11-05T10:00:00Z';

/** The values of nine rows, and on SQLite of a tenth that is no time. */
const storedTimes = (driver: string): (string | Date)[] =>
  driver === 'sqlite' ? [...FORMS.map(([stored]) => stored), 'soon'] : FORMS.map(([, instant]) => new Date(instant));

/** `by` gives the ids, from 301 on, that a condition on the column `seen_at` finds. */
async function comparesByInstant(driver: string, by: (condition: (u: any) => any) => Promise<unknown[]>): Promise<void> {
  const same = [302, 303, 304, 305, 306, 307, 308];

  expect(await by((u) => u.seen_at.eq(TEN))).toEqual(same);
  expect(await by((u) => u.seen_at.ne(TEN))).toEqual([301, 309]);
  expect(await by((u) => u.seen_at.in([TEN, '2026-11-05T11:00:00Z']))).toEqual([...same, 309]);
  expect(await by((u) => u.seen_at.notIn([TEN]))).toEqual([301, 309]);
  expect(await by((u) => u.seen_at.gt(TEN))).toEqual([309]);
  expect(await by((u) => u.seen_at.gte(TEN))).toEqual([...same, 309]);
  expect(await by((u) => u.seen_at.lt(TEN))).toEqual([301]);
  expect(await by((u) => u.seen_at.lte(TEN))).toEqual([301, ...same]);
  expect(await by((u) => u.seen_at.eq(u.seen_at))).toEqual([301, ...same, 309]);
  expect(await by((u) => u.seen_at.isNotNull())).toHaveLength(driver === 'sqlite' ? 10 : 9);
}

describe.each(drivers)('the read builder on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let log: QueryEvent[];
  let stop: () => void;
  const reads: Reads<TwinTables> = readsOn<TwinTables>(() => connections.get());

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const app = appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-reads-'));

    await new Migrator(app, connections).migrate();
    db = connections.get();
    const nothing = {
      email: null,
      age: null,
      active: null,
      price: null,
      wide: null,
      whole: null,
      big: null,
      ratio: null,
      seen_at: null,
      born_on: null,
      ref: null,
      raw: null,
      data: null,
      token: null,
      deleted_at: null,
    };

    await db
      .insertInto('twin_users')
      .values([
        {
          ...nothing,
          id: 1,
          name: 'ada',
          email: 'ada@x.io',
          age: 36,
          active: true,
          price: '12.50',
          wide: WIDE_1,
          big: 9007199254740993n,
          ratio: 1.5,
          seen_at: new Date('2026-10-01T12:00:00Z'),
          born_on: '1815-12-10',
          ref: '019a0000-0000-7000-8000-00000000000a',
          raw: Buffer.from([1, 2]),
          data: JSON.stringify({ a: 1 }),
          token: 'kept',
        },
        {
          ...nothing,
          id: 2,
          name: 'bob',
          age: 0,
          active: false,
          price: '0.00',
          wide: WIDE_2,
          big: 9007199254740992n,
          ratio: 0,
          seen_at: new Date('2026-10-02T00:00:00.500Z'),
          born_on: '1990-01-01',
          data: JSON.stringify('[1]'),
        },
        { ...nothing, id: 3, name: 'cid', email: '[1,2]', price: '-3.25', wide: '1.5000', whole: '10', big: 5, ratio: -2.5 },
        { ...nothing, id: 4, name: 'dee', email: 'dee@x.io' },
        { ...nothing, id: 5, name: 'eve', email: 'eve@x.io', age: 50, active: true, price: '1.00', deleted_at: new Date() },
      ])
      .execute();
    const titles: [number | null, string, number][] = [
      [1, '100% sure', 10],
      [1, 'a_b', 3],
      [2, 'wow!', 0],
      [null, 'back\\slash', 5],
      [99, 'CAFE', 1],
      [null, 'cafe', 7],
      [null, 'café', 8],
      [null, 'CAFÉ', 9],
      [null, 'axb', 2],
      [null, '100 sure', 4],
    ];

    await db
      .insertInto('twin_posts')
      .values(titles.map(([user_id, title, views], index) => ({ id: index + 1, user_id, title, views })))
      .execute();
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  const twin = twinsOn(
    driver,
    () => db,
    () => reads,
  );
  const ids = (...of: number[]) => of.map((id) => ({ id }));
  const users = () => db.selectFrom('twin_users').select('id').orderBy('id');
  const posts = () => db.selectFrom('twin_posts').select('id').orderBy('id');
  const user = () =>
    reads
      .from('twin_users')
      .select((u) => ({ id: u.id }))
      .orderBy((u) => u.id);
  const post = () =>
    reads
      .from('twin_posts')
      .select((p) => ({ id: p.id }))
      .orderBy((p) => p.id);

  describe('comparisons', () => {
    // NULL is in no result of a comparison, `ne` and `notIn` among them, except an empty `notIn`.
    twin('eq', {
      kysely: () => users().where('age', '=', 0).execute(),
      builder: () =>
        user()
          .where((u) => u.age.eq(0))
          .rows(),
      rows: ids(2),
    });
    twin('ne', {
      kysely: () => users().where('age', '<>', 0).execute(),
      builder: () =>
        user()
          .where((u) => u.age.ne(0))
          .rows(),
      rows: ids(1, 5),
    });
    twin('lt', {
      kysely: () => users().where('age', '<', 36).execute(),
      builder: () =>
        user()
          .where((u) => u.age.lt(36))
          .rows(),
      rows: ids(2),
    });
    twin('lte', {
      kysely: () => users().where('age', '<=', 36).execute(),
      builder: () =>
        user()
          .where((u) => u.age.lte(36))
          .rows(),
      rows: ids(1, 2),
    });
    twin('gt', {
      kysely: () => users().where('age', '>', 36).execute(),
      builder: () =>
        user()
          .where((u) => u.age.gt(36))
          .rows(),
      rows: ids(5),
    });
    twin('gte', {
      kysely: () => users().where('age', '>=', 36).execute(),
      builder: () =>
        user()
          .where((u) => u.age.gte(36))
          .rows(),
      rows: ids(1, 5),
    });
    twin('in', {
      kysely: () => users().where('age', 'in', [0, 50]).execute(),
      builder: () =>
        user()
          .where((u) => u.age.in([0, 50]))
          .rows(),
      rows: ids(2, 5),
    });
    twin('notIn', {
      kysely: () => users().where('age', 'not in', [0, 50]).execute(),
      builder: () =>
        user()
          .where((u) => u.age.notIn([0, 50]))
          .rows(),
      rows: ids(1),
    });
    twin('an empty list', {
      kysely: () => users().where('age', 'in', []).execute(),
      builder: () =>
        user()
          .where((u) => u.age.in([]))
          .rows(),
      rows: [],
      differs: { pgsql: 'syntax error', mysql: 'syntax' },
    });
    twin('an empty list, negated, keeps NULL', {
      kysely: () => users().where('age', 'not in', []).execute(),
      builder: () =>
        user()
          .where((u) => u.age.notIn([]))
          .rows(),
      rows: ids(1, 2, 3, 4, 5),
      differs: { pgsql: 'syntax error', mysql: 'syntax' },
    });
    twin('isNull', {
      kysely: () => users().where('age', 'is', null).execute(),
      builder: () =>
        user()
          .where((u) => u.age.isNull())
          .rows(),
      rows: ids(3, 4),
    });
    twin('isNotNull', {
      kysely: () => users().where('age', 'is not', null).execute(),
      builder: () =>
        user()
          .where((u) => u.age.isNotNull())
          .rows(),
      rows: ids(1, 2, 5),
    });
    twin('column against column', {
      kysely: () => posts().whereRef('views', '>', 'id').execute(),
      builder: () =>
        post()
          .where((p) => p.views.gt(p.id))
          .rows(),
      rows: ids(1, 2, 4, 6, 7, 8),
    });

    twin('text', {
      kysely: () => users().where('name', '<', 'cid').execute(),
      builder: () =>
        user()
          .where((u) => u.name.lt('cid'))
          .rows(),
      rows: ids(1, 2),
    });
    twin('true', {
      kysely: () => users().where('active', '=', true).execute(),
      builder: () =>
        user()
          .where((u) => u.active.eq(true))
          .rows(),
      rows: ids(1, 5),
    });
    twin('a boolean column as the condition', {
      kysely: () =>
        users()
          .where(sql<boolean>`active`)
          .execute(),
      builder: () =>
        user()
          .where((u) => u.active)
          .rows(),
      rows: ids(1, 5),
    });
    twin('float', {
      kysely: () => users().where('ratio', '>', 0).execute(),
      builder: () =>
        user()
          .where((u) => u.ratio.gt(0))
          .rows(),
      rows: ids(1),
    });
    twin('decimal', {
      kysely: () => users().where('price', '>', '0').execute(),
      builder: () =>
        user()
          .where((u) => u.price.gt('0'))
          .rows(),
      rows: ids(1, 5),
    });
    twin('date', {
      kysely: () => users().where('born_on', '<', '1900-01-01').execute(),
      builder: () =>
        user()
          .where((u) => u.born_on.lt('1900-01-01'))
          .rows(),
      rows: ids(1),
    });
    twin('bytes', {
      kysely: () =>
        users()
          .where('raw', '=', Buffer.from([1, 2]))
          .execute(),
      builder: () =>
        user()
          .where((u) => u.raw.eq(new Uint8Array([1, 2])))
          .rows(),
      rows: ids(1),
    });
    twin('a UUID in capitals', {
      kysely: () => users().where('ref', '=', '019A0000-0000-7000-8000-00000000000A').execute(),
      builder: () =>
        user()
          .where((u) => u.ref.eq('019A0000-0000-7000-8000-00000000000A'))
          .rows(),
      rows: ids(1),
      differs: { sqlite: [], mysql: [] },
    });
    twin('a Date', {
      kysely: () => users().where('seen_at', '>', new Date('2026-10-01T12:00:00Z')).execute(),
      builder: () =>
        user()
          .where((u) => u.seen_at.gt(new Date('2026-10-01T12:00:00Z')))
          .rows(),
      rows: ids(2),
    });
    twin('an ISO text without milliseconds', {
      kysely: () => users().where('seen_at', '>=', '2026-10-01T12:00:00Z').execute(),
      builder: () =>
        user()
          .where((u) => u.seen_at.gte('2026-10-01T12:00:00Z'))
          .rows(),
      rows: ids(1, 2),
      // SQLite compares the stored text.
      differs: { sqlite: ids(2) },
    });
    twin('a whole number beyond 2^53', {
      kysely: () =>
        users()
          .where('big', '=', 9007199254740993n as never)
          .execute(),
      builder: () =>
        user()
          .where((u) => u.big.eq(9007199254740993n))
          .rows(),
      rows: ids(1),
    });
    twin('a list beyond 2^53', {
      kysely: () =>
        users()
          .where('big', 'in', [9007199254740993n as never])
          .execute(),
      builder: () =>
        user()
          .where((u) => u.big.in([9007199254740993n]))
          .rows(),
      rows: ids(1),
    });

    it('rejects a whole number beyond 2^53 that is read, as Kysely does', async () => {
      await expect(db.selectFrom('twin_users').select('big').where('id', '=', 1).execute()).rejects.toThrow(RangeError);
      await expect(
        reads
          .from('twin_users')
          .where((u) => u.id.eq(1))
          .select((u) => ({ big: u.big }))
          .rows(),
      ).rejects.toThrow(RangeError);
    });

    it('keeps decimals past 15 digits apart, or refuses them on SQLite', async () => {
      const found = (value: string) =>
        user()
          .where((u) => u.wide.eq(value))
          .rows();

      if (driver === 'sqlite') return void (await expect(found(WIDE_1)).rejects.toThrow('significant digits'));
      expect(await found(WIDE_1)).toEqual(ids(1));
      expect(await found(WIDE_2)).toEqual(ids(2));
    });
  });

  describe('calls that add up', () => {
    const atLeast = () => users().where('age', '>=', 0);

    twin('each of two conditions alone finds more', {
      kysely: () => atLeast().execute(),
      builder: () =>
        user()
          .where((u) => u.age.gte(0))
          .rows(),
      rows: ids(1, 2, 5),
    });
    twin('and the other one', {
      kysely: () => users().where('name', '<>', 'ada').execute(),
      builder: () =>
        user()
          .where((u) => u.name.ne('ada'))
          .rows(),
      rows: ids(2, 3, 4, 5),
    });
    twin('where after where', {
      kysely: () => atLeast().where('name', '<>', 'ada').execute(),
      builder: () =>
        user()
          .where((u) => u.age.gte(0))
          .where((u) => u.name.ne('ada'))
          .rows(),
      rows: ids(2, 5),
    });
    twin('where after where over named sources', {
      kysely: () => atLeast().where('name', '<>', 'ada').execute(),
      builder: () =>
        reads
          .from({ u: 'twin_users' })
          .where(({ u }) => u.age.gte(0))
          .where(({ u }) => u.name.ne('ada'))
          .orderBy(({ u }) => u.id)
          .select(({ u }) => ({ id: u.id }))
          .rows(),
      rows: ids(2, 5),
    });
    twin('whereIf after where', {
      kysely: () => atLeast().where('name', '<>', 'ada').execute(),
      builder: () =>
        user()
          .where((u) => u.age.gte(0))
          .whereIf('ada', (u, name) => u.name.ne(name))
          .rows(),
      rows: ids(2, 5),
    });
    twin('a join after a join', {
      kysely: () =>
        db
          .selectFrom('twin_users as u')
          .innerJoin('twin_posts as p', 'p.user_id', 'u.id')
          .innerJoin('twin_posts as q', (on) => on.onRef('q.user_id', '=', 'u.id').onRef('q.id', '>', 'p.id'))
          .select(['u.name', 'p.id as first', 'q.id as second'])
          .execute(),
      builder: () =>
        reads
          .from({ u: 'twin_users' })
          .innerJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .innerJoin({ q: 'twin_posts' }, ({ u, q }) => q.user_id.eq(u.id))
          .where(({ p, q }) => q.id.gt(p.id))
          .select(({ u, p, q }) => ({ name: u.name, first: p.id, second: q.id }))
          .rows(),
      rows: [{ name: 'ada', first: 1, second: 2 }],
    });
  });

  describe('lists and columns of each class', () => {
    const noon = new Date('2026-10-01T12:00:00Z');
    const ref = '019a0000-0000-7000-8000-00000000000a';
    const other = 'ffffffff-0000-7000-8000-00000000000f';
    const lists: [name: keyof TwinTables['twin_users'], values: unknown[], theirs: unknown[], found: number[], left: number[]][] =
      [
        ['seen_at', [noon], [noon], [1], [2]],
        ['price', ['12.50'], ['12.50'], [1], [2, 3, 5]],
        ['ref', [ref, other], [ref, other], [1], []],
        ['raw', [new Uint8Array([1, 2])], [Buffer.from([1, 2])], [1], []],
        ['name', ['ada', 'bob'], ['ada', 'bob'], [1, 2], [3, 4, 5]],
        ['active', [true], [true], [1, 5], [2]],
      ];

    for (const [name, values, theirs, found, left] of lists) {
      twin(`in on ${name}`, {
        kysely: () =>
          users()
            .where(name, 'in', theirs as never[])
            .execute(),
        builder: () =>
          user()
            .where((u: any) => u[name].in(values))
            .rows(),
        rows: ids(...found),
      });
      twin(`notIn on ${name}`, {
        kysely: () =>
          users()
            .where(name, 'not in', theirs as never[])
            .execute(),
        builder: () =>
          user()
            .where((u: any) => u[name].notIn(values))
            .rows(),
        rows: ids(...left),
      });
    }

    twin('text against text', {
      kysely: () => users().whereRef('name', '<', 'email').execute(),
      builder: () =>
        user()
          .where((u: any) => u.name.lt(u.email))
          .rows(),
      rows: ids(1, 4, 5),
    });
    twin('decimal against decimal', {
      kysely: () => users().whereRef('price', '<', 'wide').execute(),
      builder: () =>
        user()
          .where((u: any) => u.price.lt(u.wide))
          .rows(),
      rows: ids(1, 2, 3),
    });
    twin('time against time', {
      kysely: () =>
        db
          .selectFrom('twin_users as u')
          .innerJoin('twin_users as v', (on) => on.onRef('v.seen_at', '>', 'u.seen_at'))
          .select(['u.id as a', 'v.id as b'])
          .execute(),
      builder: () =>
        reads
          .from({ u: 'twin_users' })
          .innerJoin({ v: 'twin_users' }, ({ u, v }) => v.seen_at.gt(u.seen_at))
          .select(({ u, v }) => ({ a: u.id, b: v.id }))
          .rows(),
      rows: [{ a: 1, b: 2 }],
    });
    twin('every class from the missing side of a join is null', {
      kysely: () =>
        db
          .selectFrom('twin_posts as p')
          .leftJoin('twin_users as u', 'u.id', 'p.user_id')
          .select(['u.price', 'u.active', 'u.seen_at', 'u.data'])
          .where('p.id', '=', 4)
          .execute(),
      builder: () =>
        reads
          .from({ p: 'twin_posts' })
          .leftJoin({ u: 'twin_users' }, ({ p, u }) => u.id.eq(p.user_id))
          .where(({ p }) => p.id.eq(4))
          .select(({ u }) => ({ price: u.price, active: u.active, seen_at: u.seen_at, data: u.data }))
          .rows(),
      rows: [{ price: null, active: null, seen_at: null, data: null }],
    });
  });

  describe('what a row holds', () => {
    const at = {
      price: '12.50',
      active: true,
      seen_at: '2026-10-01T12:00:00.000Z',
      born_on: '1815-12-10',
      ref: '019a0000-0000-7000-8000-00000000000a',
      ratio: 1.5,
      raw: new Uint8Array([1, 2]),
      data: { a: 1 },
    };

    twin('every class, decoded', {
      kysely: () =>
        db
          .selectFrom('twin_users')
          .select(Object.keys(at) as never[])
          .where('id', '=', 1)
          .execute(),
      builder: () =>
        reads
          .from('twin_users')
          .where((u) => u.id.eq(1))
          .select((u) => ({
            price: u.price,
            active: u.active,
            seen_at: u.seen_at,
            born_on: u.born_on,
            ref: u.ref,
            ratio: u.ratio,
            raw: u.raw,
            data: u.data,
          }))
          .rows(),
      rows: [at],
    });
    twin('a JSON string that looks like JSON stays text', {
      kysely: () => db.selectFrom('twin_users').select('data').where('id', '=', 2).execute(),
      builder: () =>
        reads
          .from('twin_users')
          .where((u) => u.id.eq(2))
          .select((u) => ({ data: u.data }))
          .rows(),
      rows: [{ data: '[1]' }],
    });
    twin('a text that looks like JSON stays text', {
      kysely: () => db.selectFrom('twin_users').select('email').where('id', '=', 3).execute(),
      builder: () =>
        reads
          .from('twin_users')
          .where((u) => u.id.eq(3))
          .select((u) => ({ email: u.email }))
          .rows(),
      rows: [{ email: '[1,2]' }],
    });

    const old = [true, false, null, null, true].map((value, index) => ({ id: index + 1, old: value }));
    const numbers = [1, 0, null, null, 1].map((value, index) => ({ id: index + 1, old: value }));

    twin('a condition as a value is true, false or null', {
      kysely: () =>
        db
          .selectFrom('twin_users')
          .select((eb) => ['id', eb('age', '>', 10).as('old')])
          .orderBy('id')
          .execute(),
      builder: () =>
        reads
          .from('twin_users')
          .select((u) => ({ id: u.id, old: u.age.gt(10) }))
          .orderBy((u) => u.id)
          .rows(),
      rows: old,
      differs: { sqlite: numbers, mysql: numbers },
    });
  });

  describe('order and pages', () => {
    const byAge = (direction: 'asc' | 'desc') => ({
      kysely: () => db.selectFrom('twin_users').select('id').orderBy('age', direction).orderBy('id').execute(),
      builder: () =>
        reads
          .from('twin_users')
          .select((u) => ({ id: u.id }))
          .orderBy((u) => u.age, direction)
          .orderBy((u) => u.id)
          .rows(),
    });

    twin('NULL comes last going up', {
      ...byAge('asc'),
      rows: ids(2, 1, 5, 3, 4),
      differs: { sqlite: ids(3, 4, 2, 1, 5), mysql: ids(3, 4, 2, 1, 5) },
    });
    twin('NULL comes first going down', {
      ...byAge('desc'),
      rows: ids(3, 4, 5, 1, 2),
      differs: { sqlite: ids(5, 1, 2, 3, 4), mysql: ids(5, 1, 2, 3, 4) },
    });

    const views = (pairs: [number, number | null][]) => pairs.map(([id, value]) => ({ id, views: value }));
    const last = views([
      [2, 0],
      [1, 3],
      [1, 10],
      [3, null],
      [4, null],
      [5, null],
    ]);
    const first = views([
      [3, null],
      [4, null],
      [5, null],
      [2, 0],
      [1, 3],
      [1, 10],
    ]);

    twin('NULL from a left join is ordered the same', {
      kysely: () =>
        db
          .selectFrom('twin_users as u')
          .leftJoin('twin_posts as p', 'p.user_id', 'u.id')
          .select(['u.id', 'p.views'])
          .orderBy('p.views')
          .orderBy('u.id')
          .execute(),
      builder: () =>
        reads
          .from({ u: 'twin_users' })
          .leftJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .orderBy(({ p }) => p.views)
          .orderBy(({ u }) => u.id)
          .select(({ u, p }) => ({ id: u.id, views: p.views }))
          .rows(),
      rows: last,
      differs: { sqlite: first, mysql: first },
    });

    twin('an offset without a limit', {
      kysely: () => posts().offset(8).execute(),
      builder: () => post().offset(8).rows(),
      rows: ids(9, 10),
      differs: { sqlite: 'syntax error', mysql: 'syntax' },
    });
    twin('a limit and an offset', {
      kysely: () => posts().limit(2).offset(1).execute(),
      builder: () => post().limit(2).offset(1).rows(),
      rows: ids(2, 3),
    });
    twin('limit 0', { kysely: () => posts().limit(0).execute(), builder: () => post().limit(0).rows(), rows: [] });

    it('asks first() for one row at most', async () => {
      expect(await post().limit(5).first()).toEqual({ id: 1 });
      expect(log.at(-1)!.parameters).toEqual([1]);
      expect(await post().limit(0).first()).toBeUndefined();
      expect(log.at(-1)!.parameters).toEqual([0]);
      expect(await post().first()).toEqual({ id: 1 });
      expect(log.at(-1)!.parameters).toEqual([1]);
      expect(await post().firstOrThrow()).toEqual({ id: 1 });
      await expect(
        post()
          .where((p) => p.id.eq(99))
          .firstOrThrow(),
      ).rejects.toThrow('the query found no row');
    });
  });

  describe('joins', () => {
    const named = (rows: [string | null, string | null][]) => rows.map(([name, title]) => ({ name, title }));
    const matched: [string, string][] = [
      ['ada', '100% sure'],
      ['ada', 'a_b'],
      ['bob', 'wow!'],
    ];
    const lone: [string, null][] = [
      ['cid', null],
      ['dee', null],
      ['eve', null],
    ];
    const orphans: [null, string][] = ['back\\slash', 'CAFE', 'cafe', 'café', 'CAFÉ', 'axb', '100 sure'].map((title) => [
      null,
      title,
    ]);
    const joined = () => reads.from({ u: 'twin_users' });
    const columns = ['u.name', 'p.title'] as const;
    const base = () => db.selectFrom('twin_users as u');

    twin('inner', {
      kysely: () => base().innerJoin('twin_posts as p', 'p.user_id', 'u.id').select(columns).orderBy('p.id').execute(),
      builder: () =>
        joined()
          .innerJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .orderBy(({ p }) => p.id)
          .select(({ u, p }) => ({ name: u.name, title: p.title }))
          .rows(),
      rows: named(matched),
    });
    twin('left, with NULL where nothing matches', {
      kysely: () =>
        base().leftJoin('twin_posts as p', 'p.user_id', 'u.id').select(columns).orderBy('u.id').orderBy('p.id').execute(),
      builder: () =>
        joined()
          .leftJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .orderBy(({ u }) => u.id)
          .orderBy(({ p }) => p.id)
          .select(({ u, p }) => ({ name: u.name, title: p.title }))
          .rows(),
      rows: named([...matched, ...lone]),
    });
    twin('right', {
      kysely: () => base().rightJoin('twin_posts as p', 'p.user_id', 'u.id').select(columns).orderBy('p.id').execute(),
      builder: () =>
        joined()
          .rightJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .orderBy(({ p }) => p.id)
          .select(({ u, p }) => ({ name: u.name, title: p.title }))
          .rows(),
      rows: named([...matched, ...orphans]),
    });

    if (driver !== 'mysql')
      twin('full', {
        kysely: () =>
          base().fullJoin('twin_posts as p', 'p.user_id', 'u.id').select(columns).orderBy('u.id').orderBy('p.id').execute(),
        builder: () =>
          joined()
            .fullJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
            .orderBy(({ u }) => u.id)
            .orderBy(({ p }) => p.id)
            .select(({ u, p }) => ({ name: u.name, title: p.title }))
            .rows(),
        rows: named([...matched, ...lone, ...orphans]),
        differs: { sqlite: named([...orphans, ...matched, ...lone]) },
      });

    twin('self', {
      kysely: () =>
        base()
          .innerJoin('twin_users as v', (on) => on.onRef('v.age', '<', 'u.age'))
          .select(['u.name as a', 'v.name as b'])
          .orderBy('u.id')
          .orderBy('v.id')
          .execute(),
      builder: () =>
        joined()
          .innerJoin({ v: 'twin_users' }, ({ u, v }) => v.age.lt(u.age))
          .orderBy(({ u }) => u.id)
          .orderBy(({ v }) => v.id)
          .select(({ u, v }) => ({ a: u.name, b: v.name }))
          .rows(),
      rows: [
        { a: 'ada', b: 'bob' },
        { a: 'eve', b: 'ada' },
        { a: 'eve', b: 'bob' },
      ],
    });
  });

  describe('contains', () => {
    const found = (text: string) => post().where((p) => p.title.contains(text));
    const like = (pattern: string) => () =>
      posts()
        .where(sql<boolean>`lower(title) like lower(${pattern}) escape '!'`)
        .execute();
    const search = (text: string, pattern: string, rows: number[], differs?: Record<string, ReturnType<typeof ids>>) =>
      twin(`finds ${JSON.stringify(text)}`, {
        kysely: like(pattern),
        builder: () => found(text).rows(),
        rows: ids(...rows),
        ...(differs ? { differs } : {}),
      });

    search('%', '%!%%', [1]);
    search('_', '%!_%', [2]);
    search('!', '%!!%', [3]);
    search('\\', '%\\%', [4]);
    search('cafe', '%cafe%', [5, 6]);
    search('CAFE', '%CAFE%', [5, 6]);
    search('café', '%café%', [7, 8], { sqlite: ids(7) });
    search('CAFÉ', '%CAFÉ%', [7, 8], { sqlite: ids(8) });

    twin('adds no condition for an empty text, also for NULL', {
      kysely: () => users().where('email', 'like', '%%').execute(),
      builder: () =>
        user()
          .where((u) => u.email.contains(''))
          .rows(),
      rows: ids(1, 2, 3, 4, 5),
      differs: { sqlite: ids(1, 3, 4, 5), pgsql: ids(1, 3, 4, 5), mysql: ids(1, 3, 4, 5) },
    });
  });

  describe('whereIf', () => {
    const forms = {
      table: (value: boolean | number | string | null | undefined) =>
        user()
          .whereIf(value, (u, v) => u.active.eq(v as boolean))
          .rows(),
      named: (value: boolean | number | string | null | undefined) =>
        reads
          .from({ u: 'twin_users' })
          .whereIf(value, ({ u }, v) => u.active.eq(v as boolean))
          .orderBy(({ u }) => u.id)
          .select(({ u }) => ({ id: u.id }))
          .rows(),
    };

    it.each(Object.keys(forms) as (keyof typeof forms)[])('skips only undefined and null, on a %s query', async (form) => {
      const run = forms[form];

      expect(await run(true)).toEqual(ids(1, 5));
      expect(await run(false)).toEqual(ids(2));
      expect(await run(null)).toEqual(ids(1, 2, 3, 4, 5));
      expect(await run(undefined)).toEqual(ids(1, 2, 3, 4, 5));
      // Refused by the class, so they were not skipped.
      await expect(run(0)).rejects.toThrow('cannot be compared with a number');
      await expect(run('')).rejects.toThrow('cannot be compared with text');
    });

    it('filters with 0 and an empty text where the column takes them', async () => {
      expect(
        await user()
          .whereIf(0, (u, v) => u.age.eq(v))
          .rows(),
      ).toEqual(ids(2));
      expect(
        await user()
          .whereIf('', (u, v) => u.name.eq(v))
          .rows(),
      ).toEqual([]);
    });
  });

  describe('UUIDs in any written form', () => {
    // One row per stored form, each its own UUID; `mixed` is how the third is stored.
    const written = [
      { stored: 'AAAAAAAA-0000-7000-8000-00000000000A', mixed: 'aAaAaAaA-0000-7000-8000-00000000000a' },
      { stored: 'bbbbbbbb-0000-7000-8000-00000000000b', mixed: 'bBbBbBbB-0000-7000-8000-00000000000b' },
      { stored: 'CcCcCcCc-0000-7000-8000-00000000000c', mixed: 'CcCcCcCc-0000-7000-8000-00000000000c' },
    ];
    const text = driver !== 'pgsql';

    beforeAll(async () => {
      const refs = [...written.map((row) => row.stored), null];

      await db
        .insertInto('twin_users')
        .values(refs.map((ref, index) => ({ id: 201 + index, name: 'ref', ref })) as never[])
        .execute();
    });
    afterAll(async () => void (await db.deleteFrom('twin_users').where('id', '>', 200).execute()));

    const by = async (condition: (u: any) => any) =>
      (
        await user()
          .where((u) => u.id.gt(200))
          .where(condition)
          .rows()
      ).map((row) => row.id);

    it('finds a row in capitals or lower case by every form, a mixed one by its own', async () => {
      for (const [index, { stored, mixed }] of written.entries())
        for (const given of [stored.toUpperCase(), stored.toLowerCase(), mixed]) {
          // A mixed form is stored only in the third row.
          const found = !text || index < 2 || given === stored ? [201 + index] : [];
          const rest = [201, 202, 203].filter((id) => id !== 201 + index);

          expect(await by((u) => u.ref.eq(given))).toEqual(found);
          expect(await by((u) => u.ref.in([given]))).toEqual(found);
          expect(await by((u) => u.ref.ne(given))).toEqual(rest);
          expect(await by((u) => u.ref.notIn([given]))).toEqual(rest);
        }

      expect(await by((u) => u.ref.ne(u.ref))).toEqual([]);
      expect(await by((u) => u.ref.eq(u.ref))).toEqual([201, 202, 203]);
    });

    it('orders against lower case only where a UUID is text', async () => {
      for (const operator of ['lt', 'lte', 'gt', 'gte'] as const) {
        const attempt = by((u) => u.ref[operator](written[0]!.stored));

        if (text) await expect(attempt).rejects.toThrow('a UUID with capitals');
        else await expect(attempt).resolves.toBeDefined();
      }

      // Lower-case rows sort after the capitals where the text is compared.
      expect(await by((u) => u.ref.gt('bbbbbbbb-0000-7000-8000-000000000000'))).toContain(202);
    });
  });

  describe('instants in any stored form', () => {
    beforeAll(async () => {
      await db
        .insertInto('twin_users')
        .values(storedTimes(driver).map((seen_at, index) => ({ id: 301 + index, name: 'at', seen_at })) as never[])
        .execute();
    });
    afterAll(async () => void (await db.deleteFrom('twin_users').where('id', '>', 300).execute()));

    const by = async (condition: (u: any) => any) =>
      (
        await user()
          .where((u) => u.id.gt(300))
          .where(condition)
          .rows()
      ).map((row) => row.id);

    it('compares eq, ne, in, gt and lt by the instant', async () => {
      await comparesByInstant(driver, by);
    });

    it.runIf(driver === 'sqlite')('finds no stored value that does not start with a date', async () => {
      // SQLite would read each of them as a time: now, a time of day, a Julian day, and seconds since 1970 stay out too.
      const stored = ['now', '12:00', 2461000, 1790856000, '2461000.5'];

      await db
        .insertInto('twin_users')
        .values(stored.map((seen_at, index) => ({ id: 400 + index, name: 'no time', seen_at })) as never[])
        .execute();
      const found = async (condition: (u: any) => any) =>
        user()
          .where((u) => u.name.eq('no time'))
          .where(condition)
          .rows();
      const at = '2025-11-20T12:00:00Z';

      try {
        for (const condition of [
          (u: any) => u.seen_at.gt('2000-01-01'),
          (u: any) => u.seen_at.lt('2999-01-01'),
          (u: any) => u.seen_at.eq(at),
          (u: any) => u.seen_at.ne(at),
          (u: any) => u.seen_at.in([at, '2000-01-01T12:00:00Z']),
          (u: any) => u.seen_at.notIn([at]),
          (u: any) => u.seen_at.eq(u.seen_at),
        ])
          expect(await found(condition)).toEqual([]);
        expect(await found((u) => u.seen_at.isNotNull())).toHaveLength(stored.length);
      } finally {
        await db.deleteFrom('twin_users').where('name', '=', 'no time').execute();
      }
    });

    it.runIf(driver === 'sqlite')('reads a time finer than milliseconds so that it can be compared again', async () => {
      await db
        .insertInto('twin_users')
        .values({ id: 410, name: 'fine', seen_at: '2026-11-06T12:00:00.123456Z' } as never)
        .execute();
      try {
        const row = () =>
          reads
            .from('twin_users')
            .where((u) => u.id.eq(410))
            .select((u) => ({ seen_at: u.seen_at }));
        const { seen_at } = await row().firstOrThrow();

        expect(seen_at).toBe('2026-11-06T12:00:00.123Z');
        expect(
          await row()
            .where((u) => u.seen_at.gte(seen_at!))
            .rows(),
        ).toEqual([{ seen_at }]);
      } finally {
        await db.deleteFrom('twin_users').where('id', '=', 410).execute();
      }
    });

    it.runIf(driver === 'sqlite')('answers with its bound what it would answer without it', async () => {
      const offsets = Array.from({ length: 29 }, (_, index) => index - 14);
      const stored: string[] = [];

      for (const day of ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'])
        for (const time of ['00:00:00', '00:00:00.001', '12:00:00', '23:59:59.999'])
          for (const offset of offsets)
            for (const between of ['T', ' '])
              stored.push(`${day}${between}${time}${offset < 0 ? '-' : '+'}${String(Math.abs(offset)).padStart(2, '0')}:00`);
      await db
        .insertInto('twin_users')
        .values(stored.map((seen_at, index) => ({ id: 1000 + index, name: 'brute', seen_at })) as never[])
        .execute();
      const F = sql.lit('%Y-%m-%dT%H:%M:%fZ');

      for (const at of ['2026-12-11T00:00:00.000Z', '2026-12-11T23:59:59.999Z', '2026-12-11T12:00:00.000Z']) {
        for (const [operator, sign] of [
          ['eq', '='],
          ['gt', '>'],
          ['gte', '>='],
          ['lt', '<'],
          ['lte', '<='],
        ] as const) {
          const unbounded = await sql<{ id: number }>`select id from twin_users where name = 'brute'
            and strftime(${F}, seen_at) ${sql.raw(sign)} ${at} order by id`.execute(db);
          const found = await user()
            .where((u) => u.name.eq('brute'))
            .where((u) => u.seen_at[operator](at))
            .rows();

          expect(found.length).toBeGreaterThan(0);
          expect(found).toEqual(unbounded.rows);
        }
      }
    });

    it.runIf(driver === 'sqlite')('lets an index on the column serve a comparison', async () => {
      await sql`create index twin_seen on twin_users (seen_at)`.execute(db);
      try {
        log.length = 0;
        await reads
          .from('twin_users')
          .where((u) => u.seen_at.gt(TEN))
          .select((u) => ({ id: u.id }))
          .rows();
        const { sql: text, parameters } = log[0]!;
        const plan = await db.executeQuery<{ detail: string }>(CompiledQuery.raw(`explain query plan ${text}`, [...parameters]));

        expect(plan.rows.map((row) => row.detail).join()).toContain('USING COVERING INDEX twin_seen (seen_at>?)');
      } finally {
        await sql`drop index twin_seen`.execute(db);
      }
    });
  });

  describe('letters outside ASCII', () => {
    /** Small letters that have a capital; `ω`, `å` and `θ` have two. */
    const letters = ['ωåθ', ...Array.from({ length: 200 }, (_, index) => String.fromCodePoint(0x430 + index))]
      .join('')
      .split('')
      .filter((letter) => letter.toUpperCase() !== letter && letter.toUpperCase().toLowerCase() === letter)
      .slice(0, 65);
    const found = (text: string) =>
      reads
        .from('twin_posts')
        .where((p) => p.id.gt(400))
        .where((p) => p.title.contains(text))
        .select((p) => ({ id: p.id }))
        .orderBy((p) => p.id)
        .rows();

    beforeAll(async () => {
      const titles = [letters.join('').toUpperCase(), 'CAFÉ', '\u{10400}', 'ÉCOLE \u2126', 'ISTANBUL', 'KELVIN'];

      await db
        .insertInto('twin_posts')
        .values(titles.map((title, index) => ({ id: 401 + index, title, views: 0 })))
        .execute();
    });
    afterAll(async () => void (await db.deleteFrom('twin_posts').where('id', '>', 400).execute()));

    it('takes 64 different ones and no 65th, which sends nothing', async () => {
      expect(letters).toHaveLength(65);
      expect(await found(letters.slice(0, 64).join(''))).toEqual(ids(401));
      // The statement before was logged, so an empty log after means nothing was sent.
      expect(log).toHaveLength(1);
      log.length = 0;
      await expect(found(letters.join(''))).rejects.toThrow(
        'contains() searches at most 64 different letters outside ASCII that have a capital, so the query was not sent.',
      );
      expect(log).toEqual([]);
    });

    it('counts a letter once, and neither ASCII nor uncased ones', async () => {
      expect(await found('é'.repeat(65))).toEqual([]);
      await expect(found(`${'abcdefghijklmnopqrstuvwxyz'}${'中'.repeat(3)}ς${letters.slice(0, 64).join('')}`)).resolves.toEqual(
        [],
      );
    });

    it('finds an ASCII letter for a letter outside ASCII whose lower case it is', async () => {
      // I with a dot above, and the Kelvin sign.
      expect(await found(`${String.fromCodePoint(0x130)}stanbul`)).toEqual(ids(405));
      expect(await found(`${String.fromCodePoint(0x212a)}elvin`)).toEqual(ids(406));
    });

    it('finds a letter stored as a capital, an astral one and a second capital', async () => {
      expect(await found('é')).toEqual(ids(402, 404));
      expect(await found('\u{10428}')).toEqual(ids(403));
      expect(await found('e ω')).toEqual(ids(404));
      expect(await found('café')).toEqual(ids(402));
      expect(await found('cafè')).toEqual([]);
    });
  });

  describe('what a listener does to its parameters', () => {
    it('does not reach the query, which finds its row again', async () => {
      const off = connections.onQuery((event) => {
        for (const value of event.parameters) {
          if (value instanceof Uint8Array) value.fill(0);
          if (value instanceof Date) value.setTime(0);
        }
      });
      const bytes = user().where((u) => u.raw.eq(new Uint8Array([1, 2])));
      // A `Date`: the one bound on MySQL is made from it, not from a text.
      const time = user().where((u) => u.seen_at.eq(new Date('2026-10-01T12:00:00Z')));

      try {
        for (const query of [bytes, time]) {
          expect(await query.rows()).toEqual(ids(1));
          expect(await query.rows()).toEqual(ids(1));
        }
      } finally {
        off();
      }
    });
  });

  describe('running', () => {
    it('leaves no soft-deleted row out', async () => {
      expect(
        await user()
          .where((u) => u.deleted_at.isNotNull())
          .rows(),
      ).toEqual(ids(5));
    });

    it('reads and decodes every column but the secret one without a select(), also on a first query', async () => {
      const full = {
        name: 'full',
        email: 'full@x.io',
        age: 1,
        active: false,
        price: '1.50',
        wide: '2.2500',
        whole: '3',
        big: 4,
        ratio: 0.5,
        born_on: '2000-01-02',
        ref: '019a0000-0000-7000-8000-0000000000ff',
      };

      await db
        .insertInto('twin_users')
        .values({
          ...full,
          id: 500,
          seen_at: new Date('2026-10-03T00:00:00Z'),
          raw: Buffer.from([7]),
          data: JSON.stringify({ b: [1] }),
          token: 'kept',
          deleted_at: new Date('2026-10-04T00:00:00Z'),
        })
        .execute();
      const read = () =>
        reads
          .from('twin_users')
          .where((u) => u.id.eq(500))
          .firstOrThrow();
      const row = {
        ...full,
        id: 500,
        seen_at: '2026-10-03T00:00:00.000Z',
        raw: new Uint8Array([7]),
        data: { b: [1] },
        deleted_at: '2026-10-04T00:00:00.000Z',
      };
      const plain = (found: Awaited<ReturnType<typeof read>>) => ({ ...found, raw: Uint8Array.from(found.raw!) });

      try {
        expect(plain(await read())).toEqual(row);
        const release = unfresh(connections);

        try {
          expect(plain(await read())).toEqual(row);
        } finally {
          release();
        }
      } finally {
        await db.deleteFrom('twin_users').where('id', '=', 500).execute();
      }
    });

    it('asks for its connection when it runs, not when it is built', async () => {
      // A handle of `connections.get()` joins a transaction by itself, so the asking is counted.
      let asked = 0;
      const counting = readsOn<TwinTables>(() => (asked++, connections.get()));
      const query = counting
        .from('twin_posts')
        .where((p) => p.id.gt(100))
        .select((p) => ({ id: p.id }));

      await expect(
        connections.transaction(async () => {
          await db.insertInto('twin_posts').values({ id: 102, title: 'own', views: 0 }).execute();
          expect(await query.rows()).toEqual(ids(102));
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await query.rows()).toEqual([]);
      expect(asked).toBe(2);
    });

    it('does not run when it is awaited or returned from an async function', async () => {
      // @ts-expect-error a query is not awaited
      await expect((async () => await user())()).rejects.toThrow('A query does not run by itself');
      // @ts-expect-error nor returned from an async function
      await expect((async () => user())()).rejects.toThrow('A query does not run by itself');
      expect(log).toEqual([]);
    });

    it('joins an open transaction, and starts its statement before rows() returns', async () => {
      const count = () =>
        reads
          .from('twin_posts')
          .where((p) => p.id.gt(100))
          .select((p) => ({ id: p.id }))
          .rows();

      await expect(
        connections.transaction(async () => {
          // Through `db`, as the builder goes: each statement takes its place on the connection in call order.
          const before = count();
          const insert = db.insertInto('twin_posts').values({ id: 101, title: 'own', views: 0 }).execute();
          const after = count();

          expect(await before).toEqual([]);
          await insert;
          expect(await after).toEqual(ids(101));
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await count()).toEqual([]);
    });

    /** Takes every connection of the pool, so that the next statement waits for one. */
    const holdAll = async () => {
      const gate = Promise.withResolvers<void>();
      const held: Promise<unknown>[] = [];

      for (let taken = 0; taken < (driver === 'sqlite' ? 1 : 3); taken++) {
        const ready = Promise.withResolvers<void>();

        held.push(
          outsideTransaction(() =>
            db.connection().execute(async () => {
              ready.resolve();
              await gate.promise;
            }),
          ),
        );
        await ready.promise;
      }

      return async () => {
        gate.resolve();
        await Promise.all(held);
      };
    };

    it('is written and decoded by the schema it runs with, when that changed while it waited', async () => {
      const published = connections.metadata().projection!;
      const table = published.tables.get('twin_users')!;
      const columns = table.columns
        .filter((c) => c.name !== 'ratio')
        .map((c): ProjectedColumn =>
          c.name === 'price' ? { ...c, type: { sqlite: 'numeric(10, 3)', pgsql: 'numeric(10, 3)', mysql: 'numeric(10, 3)' } } : c,
        );
      const changed: SchemaProjection = {
        ...published,
        tables: new Map([...published.tables, ['twin_users', { ...table, columns }]]),
      };
      const release = await holdAll();

      try {
        const result = reads
          .from('twin_users')
          .where((u) => u.id.eq(3))
          .rows();

        connections.publish(changed);
        await release();
        const row = (await result)[0]!;

        expect(row).not.toHaveProperty('ratio');
        expect(row.price).toBe(driver === 'sqlite' ? '-3.250' : '-3.25');
      } finally {
        connections.publish(published);
      }
    });
  });

  describe('on a connection another tool manages', () => {
    let other: Connections;
    let drop: () => Promise<void>;
    let theirs: Reads<any>;
    const timeType = { sqlite: 'datetime', pgsql: 'timestamptz(3)', mysql: 'datetime(3)' }[driver];

    beforeAll(async () => {
      ({ connections: other, close: drop } = await freshConnections(driver, { managed: false }));
      const on = other.get<any>();

      theirs = readsOn<any>(() => other.get());
      await sql`create table things (id integer primary key, flag boolean, seen_at ${sql.raw(timeType)}, price numeric(10, 2), qty integer)`.execute(
        on,
      );
      await on
        .insertInto('things')
        .values(storedTimes(driver).map((seen_at, index) => ({ id: 301 + index, seen_at })))
        .execute();
      await on
        .insertInto('things')
        .values({ id: 1, flag: true, seen_at: new Date('2026-10-01T12:00:00Z'), price: '12.50', qty: 5 })
        .execute();
    });
    afterAll(() => drop());

    it('decodes by the types of the catalog', async () => {
      const rows = await theirs
        .from('things')
        .where((t: any) => t.id.eq(1))
        .rows();

      expect(rows).toEqual([{ id: 1, flag: true, seen_at: '2026-10-01T12:00:00.000Z', price: '12.50', qty: 5 }]);
    });

    it('compares times by the instant there too', async () => {
      await comparesByInstant(driver, async (condition) => {
        const rows = await theirs
          .from('things')
          .where((t: any) => t.id.gt(300))
          .where(condition)
          .orderBy((t: any) => t.id)
          .rows();

        return rows.map((row: any) => row.id);
      });
    });
  });

  describe('a mix of the two builders', () => {
    const MINE = 'comes from `@marmeon/database`, the query';
    const THEIRS = 'comes from `@marmeon/database/query`';

    it.each([
      ['name', () => sql`x`],
      ['id', () => sql`x`],
      ['data', () => sql`x`],
      ['name', () => db.selectFrom('twin_users').select('name')],
      ['id', () => db.selectFrom('twin_users').select('id')],
      ['data', () => db.selectFrom('twin_users').select('data')],
    ])('refuses what Kysely made as an operand of %s', async (column, made) => {
      await user().rows();
      // The log counts, so an empty one after means nothing was sent.
      expect(log).toHaveLength(1);
      log.length = 0;
      const foreign = made() as never;
      const from = () => reads.from('twin_users') as any;
      const attempts: (() => any)[] = [
        () => from().where((u: any) => u[column].eq(foreign)),
        () => from().where((u: any) => u[column].in([foreign])),
        () => from().where((u: any) => u[column].in(foreign)),
        () => from().where((u: any) => u[column].contains(foreign)),
        () => from().where(() => foreign),
        () => from().select(() => ({ x: foreign })),
        () => from().select(() => foreign),
        () => from().orderBy(() => foreign),
        () => (reads as any).from(foreign),
      ];

      for (const attempt of attempts) await expect((async () => attempt().rows())()).rejects.toThrow(MINE);
      expect(log).toEqual([]);
    });

    const made = {
      column: () => {
        let captured: unknown;

        reads.from('twin_users').select((u) => ({ id: (captured = u.id) as typeof u.id }));

        return captured;
      },
      condition: () => {
        let captured: unknown;

        reads.from('twin_users').where((u) => (captured = u.id.eq(1)) as never);

        return captured;
      },
      query: () => reads.from('twin_users'),
      source: () => {
        let captured: unknown;

        reads.from({ u: 'twin_users' }).where(({ u }) => {
          captured = u;

          return u.id.eq(1);
        });

        return captured;
      },
    };
    const uses: Record<string, (x: any) => Promise<unknown> | unknown> = {
      'a sql template': (x) => sql`select ${x}`.execute(db),
      'where(x)': (x) => db.selectFrom('twin_users').selectAll().where(x).execute(),
      'where(column, =, x)': (x) => db.selectFrom('twin_users').selectAll().where('id', '=', x).execute(),
      'an in list': (x) => db.selectFrom('twin_users').selectAll().where('id', 'in', [1, x]).execute(),
      values: (x) => db.insertInto('twin_posts').values({ title: x }).execute(),
      'a second row of values': (x) =>
        db
          .insertInto('twin_posts')
          .values([{ title: 'a' }, { title: x }])
          .execute(),
      set: (x) => db.updateTable('twin_posts').set({ title: x }).where('id', '=', 0).execute(),
      'JSON.stringify': (x) => JSON.stringify({ deep: [x] }),
    };

    it.each(Object.keys(made).flatMap((what) => Object.keys(uses).map((use) => [what as keyof typeof made, use] as const)))(
      'refuses a %s of the builder in %s of Kysely',
      async (what, use) => {
        await user().rows();
        expect(log).toHaveLength(1);
        log.length = 0;
        const value = made[what]();

        await expect((async () => await uses[use]!(value))()).rejects.toThrow(
          use === 'JSON.stringify' ? 'cannot be turned into JSON' : THEIRS,
        );
        expect(log).toEqual([]);
      },
    );
  });
});
