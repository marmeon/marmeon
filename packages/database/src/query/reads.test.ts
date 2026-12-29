import { outsideTransaction } from '@marmeon/core';
import { CompiledQuery, sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections, freshDatabase, silent, unfresh } from '../__fixtures__/databases.ts';
import { Connections, type QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import type { ProjectedColumn, SchemaProjection } from '../schema/projection.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { twinsOn, type TwinTables } from './__fixtures__/twins.ts';
import { not, readsOn } from './builder.ts';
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

  describe('groups and queries in a join', () => {
    twin('a grouped query with having', {
      kysely: () =>
        db
          .selectFrom('twin_posts')
          .select(['user_id', (eb) => eb.fn.max('views').as('most')])
          .where('user_id', 'is not', null)
          .groupBy('user_id')
          .having((eb) => eb.fn.countAll(), '>', 1)
          .execute(),
      builder: () =>
        reads
          .from({ p: 'twin_posts' })
          .where(({ p }) => p.user_id.isNotNull())
          .groupBy(({ p }) => p.user_id)
          .having((_, fn) => fn.count().gt(1))
          .select(({ p }, fn) => ({ user_id: p.user_id, most: fn.max(p.views) }))
          .rows(),
      rows: [{ user_id: 1, most: 10 }],
    });
    twin('a query in a join', {
      kysely: () =>
        db
          .selectFrom('twin_users as u')
          .innerJoin(
            (eb) =>
              eb
                .selectFrom('twin_posts')
                .select(['user_id', (inner) => inner.fn.max('views').as('most')])
                .groupBy('user_id')
                .as('s'),
            (join) => join.onRef('s.user_id', '=', 'u.id'),
          )
          .select(['u.id as id', 's.most as most'])
          .orderBy('u.id')
          .execute(),
      builder: () => {
        const most = reads
          .from({ p: 'twin_posts' })
          .groupBy(({ p }) => p.user_id)
          .select(({ p }, fn) => ({ user_id: p.user_id, most: fn.max(p.views) }));

        return reads
          .from({ u: 'twin_users' })
          .innerJoin({ s: most }, ({ u, s }) => s.user_id.eq(u.id))
          .orderBy(({ u }) => u.id)
          .select(({ u, s }) => ({ id: u.id, most: s.most }))
          .rows();
      },
      rows: [
        { id: 1, most: 10 },
        { id: 2, most: 0 },
      ],
    });
  });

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

  describe('names of a row', () => {
    // A process that loads the schema itself, which is what learns the encoding of a Postgres database.
    let cold: Connections;
    let drop: () => Promise<void>;
    let own: Reads<TwinTables>;

    beforeAll(async () => {
      const fresh = await freshDatabase(driver);
      const app = appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-names-'));
      const open = () => new Connections({ connections: { default: fresh.options }, root: app.root, logger: silent, app });
      const first = open();

      await new Migrator(app, first).migrate();
      // A database in memory is gone with its connection, and SQLite has no encoding to learn.
      if (driver !== 'sqlite') await first.destroy();
      cold = driver === 'sqlite' ? first : open();
      drop = async () => {
        await cold.destroy();
        await fresh.drop();
      };

      own = readsOn<TwinTables>(() => cold.get());
      await cold
        .get<any>()
        .insertInto('twin_users')
        .values({
          id: 1,
          name: 'ada',
          email: 'ada@x.io',
          age: 36,
          active: true,
          price: '12.50',
          born_on: '1815-12-10',
          ref: '019a0000-0000-7000-8000-00000000000a',
          ratio: 1.5,
        })
        .execute();
    });
    afterAll(() => drop());

    it('come back exactly as they were given, each with its own value', async () => {
      // Built from code points: a-umlaut, two CJK letters.
      const umlaut = String.fromCodePoint(0xe4);
      const names = [
        `M${String.fromCodePoint(0xfc)}ller`,
        String.fromCodePoint(0x6f22, 0x5b57),
        '?',
        '$1',
        '"quoted"',
        'back`tick',
        'constructor',
        `${umlaut.repeat(31)}a`,
        'on',
      ];
      const rows = await own
        .from('twin_users')
        .where((u) => u.id.eq(1))
        .select((u) => {
          const values = [u.id, u.name, u.email, u.age, u.price, u.born_on, u.ref, u.ratio, u.active];

          return Object.fromEntries(names.map((name, index) => [name, values[index]!]));
        })
        .rows();
      const expected = [1, 'ada', 'ada@x.io', 36, '12.50', '1815-12-10', '019a0000-0000-7000-8000-00000000000a', 1.5, true];

      expect(Object.entries(rows[0]!)).toEqual(names.map((name, index) => [name, expected[index]]));
    });

    it('refuses a name the server would rewrite into another, before anything is sent', async () => {
      const sent: string[] = [];
      const off = cold.onQuery((event) => void sent.push(event.sql));

      await own.from('twin_users').rows();
      expect(sent).toHaveLength(1);
      sent.length = 0;
      const hidden = `${String.fromCodePoint(1)}id`;

      await expect(
        (async () =>
          own
            .from('twin_users')
            .select((u) => ({ id: u.id, [hidden]: u.name }))
            .rows())(),
      ).rejects.toThrow('cannot be the name of a selected value');
      expect(sent).toEqual([]);
      off();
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

    const placed = (direction: 'asc' | 'desc', nulls: 'first' | 'last') => ({
      kysely: () =>
        db
          .selectFrom('twin_users')
          .select('id')
          .orderBy(sql`(age is null)`, nulls === 'first' ? 'desc' : 'asc')
          .orderBy('age', direction)
          .orderBy('id')
          .execute(),
      builder: () =>
        reads
          .from('twin_users')
          .select((u) => ({ id: u.id }))
          .orderBy((u) => u.age, direction, { nulls })
          .orderBy((u) => u.id)
          .rows(),
    });

    twin('NULL comes first going up when it is placed there', { ...placed('asc', 'first'), rows: ids(3, 4, 2, 1, 5) });
    twin('NULL comes last going up when it is placed there', { ...placed('asc', 'last'), rows: ids(2, 1, 5, 3, 4) });
    twin('NULL comes first going down when it is placed there', { ...placed('desc', 'first'), rows: ids(3, 4, 5, 1, 2) });
    twin('NULL comes last going down when it is placed there', { ...placed('desc', 'last'), rows: ids(5, 1, 2, 3, 4) });

    it('places NULL of a named source too, and refuses another place before anything is sent', async () => {
      const joined = (options?: unknown) =>
        reads
          .from({ u: 'twin_users' })
          .leftJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .orderBy(({ p }) => p.views, undefined, options as { nulls: 'first' })
          .orderBy(({ u }) => u.id)
          .select(({ p }) => ({ views: p.views }))
          .rows();
      const values = async (options?: unknown) => (await joined(options)).map((row) => row.views);

      expect(await values({ nulls: 'first' })).toEqual([null, null, null, 0, 3, 10]);
      expect(await values({})).toEqual([0, 3, 10, null, null, null]);
      expect(await values(Object.assign(Object.create(null) as object, { nulls: 'first' }))).toEqual([
        null,
        null,
        null,
        0,
        3,
        10,
      ]);
      log.length = 0;
      for (const options of [
        null,
        'last',
        { nulls: null },
        { nulls: 'last, (select 1)' },
        { null: 'last' },
        { nulls: undefined, null: 'last' },
        ['last'],
        new Date(),
        new Map(),
        Promise.resolve(),
        new Number(1),
        reads.from('twin_users'),
        reads,
        Object.create({ null: 'last' }) as object,
      ])
        await expect((async () => values(options))()).rejects.toThrow(
          new TypeError("orderBy() takes where NULL goes as { nulls: 'first' } or { nulls: 'last' }."),
        );
      expect(log).toEqual([]);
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
      ).rejects.toThrow(
        'firstOrThrow() found no row. It is for a query that always finds one: use first() where a row can be missing.',
      );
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

  describe('contains() behind U+023A and U+023E', () => {
    // These two are replaced before `lower()`.
    const titles = [0x23a, 0x23e].map((point) => `${String.fromCodePoint(point)} needle`);
    const found = (condition: (p: any) => unknown) =>
      reads
        .from('twin_posts')
        .where((p) => p.id.gt(500))
        .where(condition as any)
        .orderBy((p) => p.id)
        .select((p) => ({ id: p.id }))
        .rows();

    beforeAll(async () => {
      await db
        .insertInto('twin_posts')
        .values(titles.map((title, index) => ({ id: 501 + index, title, views: 0 })))
        .execute();
    });
    afterAll(async () => void (await db.deleteFrom('twin_posts').where('id', '>', 500).execute()));

    it('reads a text to its end behind every letter', async () => {
      expect(await found((p) => p.title.contains('needle'))).toEqual(ids(501, 502));
      expect(await found((p) => not(p.title.contains('needle')))).toEqual([]);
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

    it.runIf(driver === 'sqlite')('reads any stored form as a value that finds its own row, and pages by it', async () => {
      const fractions = ['', '.1239', '.9999', '.123456789'];
      // Each zone with the hour that 12:00 in it is in UTC.
      const zones: [zone: string, hour: string][] = [
        ['Z', '12'],
        ['+02:00', '10'],
        ['+0200', '10'],
        ['+02', '10'],
        [' +02:00', '10'],
        [' +02', '10'],
        [' +00', '12'],
      ];
      const rows = fractions.flatMap((fraction) => zones.map(([zone, hour]) => ({ fraction, zone, hour })));
      const stored = rows.map(({ fraction, zone, hour }, index) => {
        const day = `2026-08-${String(index + 1).padStart(2, '0')}`;
        const cut = fraction.slice(0, 4).padEnd(4, '.000').slice(1).padEnd(3, '0');

        return {
          id: 600 + index,
          seen_at: `${day}T12:00:00${fraction}${zone}`,
          read: `${day}T${hour}:00:00.${fraction ? cut : '000'}Z`,
        };
      });

      await db
        .insertInto('twin_users')
        .values(stored.map(({ id, seen_at }) => ({ id, name: 'cut', seen_at })) as never[])
        .execute();
      const all = () =>
        reads
          .from('twin_users')
          .where((u) => u.name.eq('cut'))
          .select((u) => ({ id: u.id, seen_at: u.seen_at }));

      try {
        for (const { id, read } of stored) {
          const found = async (condition: (u: any) => any) => (await all().where(condition).rows()).map((row) => row.id);

          expect(
            await all()
              .where((u) => u.id.eq(id))
              .firstOrThrow(),
          ).toEqual({ id, seen_at: read });
          expect(await found((u) => u.seen_at.eq(read))).toEqual([id]);
          expect(await found((u) => u.seen_at.gt(read))).not.toContain(id);
          expect(await found((u) => u.seen_at.lt(read))).not.toContain(id);
        }

        const visited: unknown[] = [];
        const page = () => all().orderBy((u) => u.seen_at);
        let last = await page().first();

        // Bounded: a value that finds its own row again would never end.
        while (last && visited.length <= stored.length) {
          visited.push(last.id);
          const after = last.seen_at!;

          last = await page()
            .where((u) => u.seen_at.gt(after))
            .first();
        }

        expect(visited).toEqual(stored.map((row) => row.id));
      } finally {
        await db.deleteFrom('twin_users').where('name', '=', 'cut').execute();
      }
    });

    it.runIf(driver === 'sqlite')(
      'reads a day that does not exist as the one it compares by, with a zone or without',
      async () => {
        const stored = [
          ['2026-02-31 12:00:00', '2026-03-03T12:00:00.000Z'],
          ['2026-02-31T12:00:00.1239', '2026-03-03T12:00:00.123Z'],
          ['2026-02-31 12:00', '2026-03-03T12:00:00.000Z'],
          ['2026-02-31', '2026-03-03T00:00:00.000Z'],
          ['2026-11-05 ', '2026-11-05T00:00:00.000Z'],
          ['2026-11-05  12:00:00  ', '2026-11-05T12:00:00.000Z'],
          ['2026-02-31T12:00:00+02:00', '2026-03-03T10:00:00.000Z'],
          ['2026-06-31T12:00:00Z', '2026-07-01T12:00:00.000Z'],
        ] as const;

        try {
          for (const [seen_at, read] of stored) {
            await db
              .insertInto('twin_users')
              .values({ id: 720, name: 'no day', seen_at } as never)
              .execute();
            const row = () =>
              reads
                .from('twin_users')
                .where((u) => u.id.eq(720))
                .select((u) => ({ seen_at: u.seen_at }));

            expect(await row().rows()).toEqual([{ seen_at: read }]);
            expect(
              await row()
                .where((u) => u.seen_at.eq(read))
                .rows(),
            ).toHaveLength(1);
            expect(
              await row()
                .where((u) => u.seen_at.gt(read))
                .rows(),
            ).toEqual([]);
            await db.deleteFrom('twin_users').where('id', '=', 720).execute();
          }
        } finally {
          await db.deleteFrom('twin_users').where('id', '=', 720).execute();
        }
      },
    );

    it.runIf(driver === 'sqlite')('leaves a text that is no time as it is stored', async () => {
      const stored = ['soon', '12', '2026-13-01T00:00:00+02', '2026-01-01T12:00:00+99'];

      await db
        .insertInto('twin_users')
        .values(
          stored.map((seen_at, index) => ({ id: 700 + index, name: 'as is', seen_at: sql`cast(${seen_at} as text)` })) as never[],
        )
        .execute();
      try {
        const rows = await reads
          .from('twin_users')
          .where((u) => u.name.eq('as is'))
          .orderBy((u) => u.id)
          .rows();

        // `12` is stored as a number by the column's affinity.
        expect(rows.map((row) => row.seen_at)).toEqual(['soon', 12, '2026-13-01T00:00:00+02', '2026-01-01T12:00:00+99']);
      } finally {
        await db.deleteFrom('twin_users').where('name', '=', 'as is').execute();
      }
    });

    it.runIf(driver === 'sqlite')('answers with its bound what it would answer without it', async () => {
      const offsets = Array.from({ length: 29 }, (_, index) => index - 14);
      const stored: string[] = [];

      // February 31 is March 3 to SQLite, and `r.isoTimestamp()` lets it in.
      const impossible = ['2026-02-29', '2026-02-30', '2026-02-31'];

      for (const day of ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', ...impossible])
        for (const time of ['00:00:00', '00:00:00.001', '12:00:00', '23:59:59.999'])
          for (const offset of offsets)
            for (const between of ['T', ' '])
              stored.push(`${day}${between}${time}${offset < 0 ? '-' : '+'}${String(Math.abs(offset)).padStart(2, '0')}:00`);
      await db
        .insertInto('twin_users')
        .values(stored.map((seen_at, index) => ({ id: 1000 + index, name: 'brute', seen_at })) as never[])
        .execute();
      const F = sql.lit('%Y-%m-%dT%H:%M:%fZ');

      for (const at of [
        '2026-12-11T00:00:00.000Z',
        '2026-12-11T23:59:59.999Z',
        '2026-12-11T12:00:00.000Z',
        '2026-03-01T00:00:00.000Z',
        '2026-03-03T12:00:00.000Z',
        '2026-03-04T02:00:00.000Z',
      ]) {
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
      root: () => reads,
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

    it('refuses the `Database` itself as a value of its own builder, saying so', async () => {
      const root = reads as never;
      const message =
        'The `Database` of `@marmeon/database/query` cannot be used as a value of a query: a query starts with its from().';
      const from = () => reads.from('twin_users') as any;
      const attempts: (() => any)[] = [
        () => from().where((u: any) => u.name.eq(root)),
        () => from().where((u: any) => u.name.in([root])),
        () => from().where(() => root),
        () => from().select(() => root),
        () => from().select(() => ({ x: root })),
        () => from().orderBy(() => root),
        () => (reads as any).from(root),
      ];

      log.length = 0;
      for (const attempt of attempts) await expect((async () => attempt().rows())()).rejects.toThrow(new TypeError(message));
      expect(log).toEqual([]);
      expect(Object.keys(reads)).toEqual([]);
      expect(Object.isFrozen(reads)).toBe(true);
    });

    it('says that the two builders do not mix, and which import to change', async () => {
      const along =
        'The two builders do not mix: import `sql`, `Repository` and `Database` from the same entry point, and write the whole query with one builder.';

      await expect((async () => sql`select ${reads as never}`.execute(db))()).rejects.toThrow(
        new TypeError(`This expression comes from \`@marmeon/database/query\`, the query from \`@marmeon/database\`. ${along}`),
      );
      expect(() => JSON.stringify(reads)).toThrow(
        new TypeError(
          `A \`Database\` of \`@marmeon/database/query\` cannot be turned into JSON: a query starts with its from(). As a value or in a list of a Kysely query, it comes from the other entry point than the query. ${along}`,
        ),
      );
    });

    it('does not lead a missing value into the open form of a condition', async () => {
      const missing = undefined as never;

      await expect(
        (async () =>
          reads
            .from('twin_users')
            .where((u) => u.id.eq(missing))
            .rows())(),
      ).rejects.toThrow(
        new TypeError(
          'The value to compare with is undefined. Only where a condition may be left out, use whereIf(): it drops the condition, and the query then returns every row.',
        ),
      );
    });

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
