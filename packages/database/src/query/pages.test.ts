import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import {
  cursorPaginate as pageInKysely,
  InvalidCursorError,
  paginate as pageInNumbers,
  type CursorValue,
} from '../pagination.ts';
import { kin, SECRET, type KinTables } from './__fixtures__/kin.ts';
import { and, coalesce, exists, sql } from './builder.ts';
import { seed } from './__fixtures__/random-run.ts';
import { migrated } from './__fixtures__/written.ts';
import { databaseOf } from './database.ts';
import { cursorPaginate, paginate } from './pages.ts';
import { all, countOf, has, related } from './relations.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

/** The same numbers in every run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;

  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return Math.floor((state / 2_147_483_648) * below);
  };
}

type Driver = (typeof drivers)[number];
const COLUMNS = ['txt', 'price', 'big', 'ratio', 'at', 'day', 'flag', 'ref'] as const;
const TYPES: Record<Driver, readonly string[]> = {
  sqlite: ['text collate nocase', 'numeric(10,2)', 'bigint', 'real', 'timestamp', 'date', 'boolean', 'uuid'],
  pgsql: ['text', 'numeric(30,10)', 'bigint', 'double precision', 'timestamptz', 'date', 'boolean', 'uuid'],
  mysql: [
    'varchar(60) collate utf8mb4_0900_ai_ci',
    'decimal(30,10)',
    'bigint',
    'double',
    'datetime(6)',
    'date',
    'tinyint(1)',
    'varchar(36)',
  ],
};
const UUIDS = ['0a1b2c3d-0000-4000-8000-00000000000a', '0a1b2c3d-0000-4000-8000-00000000000b'];
/** What every database holds, and both builders write into a cursor. */
const PLAIN: Record<Driver, readonly (readonly unknown[])[]> = {
  sqlite: [
    ['ada', 'bob', 'Bob', '', 'é'],
    [1, 1.5, 12.25, -3],
    [0, 5, -7, Number.MAX_SAFE_INTEGER],
    [0.1, -2.5, 1e300],
    ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.123Z', '1999-12-31T23:59:59.999Z'],
    ['2026-01-01', '1999-12-31'],
    [0, 1],
    UUIDS,
  ],
  pgsql: [],
  mysql: [],
};

for (const driver of ['pgsql', 'mysql'] as const)
  Object.assign(PLAIN, {
    [driver]: PLAIN.sqlite.map((values, index) =>
      index === 4
        ? values.map((at) => (driver === 'mysql' ? String(at).replace('T', ' ').replace('Z', '') : at))
        : index === 6 && driver === 'pgsql'
          ? [false, true]
          : values,
    ),
  });

/** What a row shows rounded, cut or folded, or no `Date` can be. */
const HARD: Record<Driver, readonly (readonly unknown[])[]> = {
  sqlite: [
    ['ADA', 'a\u0301'],
    [1.001, 1.002, 1.004],
    [1.5],
    [Infinity, -Infinity],
    [
      '2026-01-01 00:00:00',
      '2026-01-01T02:00:00+02:00',
      '2026-01-01T00:00:00.000123Z',
      '2026-01-01T00:00:00.000456Z',
      1_700_000_000,
      'later',
    ],
    ['soon', 2026],
    [5, 7],
    [UUIDS[0]!.toUpperCase(), 'no uuid'],
  ],
  pgsql: [
    ['ADA'],
    ['NaN', '12345678901234567890.0000000001', '12345678901234567890.0000000002'],
    [],
    ['NaN', 'Infinity', '-Infinity'],
    [
      '2026-01-01T00:00:00.000123Z',
      '2026-01-01T00:00:00.000124Z',
      'infinity',
      '-infinity',
      '0044-03-15 10:00:00.5+00 BC',
      '12026-05-05 10:00:00.000001+00',
    ],
    ['infinity', '-infinity', '0044-03-15 BC', '12026-05-05'],
    [],
    [],
  ],
  mysql: [
    ['ADA', 'e'],
    ['12345678901234567890.0000000001', '12345678901234567890.0000000002'],
    [],
    [],
    ['2026-01-01 00:00:00.000123', '2026-01-01 00:00:00.000124', '9999-12-31 23:59:59.999999'],
    ['9999-12-31'],
    [5, 7, -5],
    [UUIDS[0]!.toUpperCase()],
  ],
};

describe.each(drivers)('pages, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  const encrypter = testEncrypter();
  const db = () => databaseOf(connections) as any;
  const kysely = () => connections.get() as any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const random = seeded(7);
    const run = (text: string) => kyselySql.raw(text).execute(kysely());

    for (const table of ['cells', 'plain'] as const) {
      await run(
        `create table ${table} (id integer primary key, twice integer not null, ${COLUMNS.map((name, index) => `${name} ${TYPES[driver][index]}`).join(', ')}, ${driver === 'mysql' ? 'raw varbinary(9), data json' : driver === 'pgsql' ? 'raw bytea, data jsonb' : 'raw blob, data json'})`,
      );
      for (let id = 1; id <= 60; id++) {
        const values = COLUMNS.map((_, index) => {
          const from = [...PLAIN[driver][index]!, ...(table === 'cells' ? HARD[driver][index]! : [])];

          return random(6) === 0 ? null : from[random(from.length)];
        });

        await kyselySql`insert into ${kyselySql.table(table)} (id, twice, ${kyselySql.join(COLUMNS.map((name) => kyselySql.ref(name)))}) values (${id}, ${Math.ceil(id / 2)}, ${kyselySql.join(values)})`.execute(
          kysely(),
        );
      }
    }

    await run('create table owners (id integer primary key, name varchar(20) not null)');
    await run("insert into owners (id, name) values (1, 'one'), (2, 'two')");
    connections.onQuery((event) => void log?.push(event));
  });
  afterAll(() => close());
  beforeEach(() => {
    log = [];
  });

  /** Every page of the query, one after the other. */
  async function pages(query: any, options: Record<string, unknown>, read: typeof cursorPaginate = cursorPaginate) {
    const rows: any[] = [];
    let cursor: string | null = null;

    for (let turn = 0; turn < 200; turn++) {
      const page: any = await read(query, { encrypter, cursor, ...options } as any);

      rows.push(...page.data);
      cursor = page.meta.nextCursor;
      if (!cursor) return rows;
      expect(page.data).toHaveLength(options.perPage as number);
    }

    throw new Error('The pages do not end.');
  }

  describe('by cursor', () => {
    it.each(COLUMNS)('gives each row once and in order over all pages, by %s', async (name) => {
      for (const direction of ['asc', 'desc'] as const) {
        const whole = await db()
          .from('cells')
          .orderBy((c: any) => c[name], direction, { nulls: 'last' })
          .orderBy((c: any) => c.id, direction)
          .rows();

        expect(whole).toHaveLength(60);
        for (const perPage of [1, 7, 59, 60]) {
          const read = await pages(db().from('cells'), { column: name, direction, perPage });

          expect(read, `${direction} ${perPage}`).toEqual(whole);
        }
      }
    });

    it.runIf(driver === 'sqlite')('refuses a cell at the end of a page that is not of the type of its column', async () => {
      await kyselySql.raw('create table odd (id integer primary key, txt text not null)').execute(kysely());
      await kyselySql.raw("insert into odd values (1, 'a'), (2, x'6869646465'), (3, x'01')").execute(kysely());
      const odd = db().from('odd');

      // Not at the end of a page, it is only read.
      expect((await cursorPaginate(odd, { column: 'txt', perPage: 3, encrypter })).data).toHaveLength(3);
      await expect(cursorPaginate(odd, { column: 'txt', perPage: 2, encrypter })).rejects.toThrow(
        new TypeError(
          'cursorPaginate() found a value at the end of a page that no cursor can hold, in "txt": it is not of the type the schema names for it. Order by another column.',
        ),
      );
      await kyselySql.raw('create table odd_numbers (id integer primary key, n integer not null)').execute(kysely());
      await kyselySql.raw("insert into odd_numbers values (1, 1), (2, 'two'), (3, 'three')").execute(kysely());
      await expect(cursorPaginate(db().from('odd_numbers'), { column: 'n', perPage: 2, encrypter })).rejects.toThrow(
        'found a value at the end of a page that no cursor can hold, in "n"',
      );
    });

    it('takes a query grouped by what it orders by, however that is spelled', async () => {
      const cells = () => db().from({ c: 'cells' });
      const grouped: Record<string, (c: any) => any> = {
        'a column that can be NULL': (c) => c.at,
        'a column that cannot': (c) => c.twice,
        'a boolean column': (c) => c.flag,
        'a test for NULL': (c) => c.at.isNull(),
        'a test for a value': (c) => c.at.isNotNull(),
        'a coalesce of a time': (c) => coalesce(c.at, c.at),
        'a coalesce of a boolean': (c) => coalesce(c.flag, c.flag),
      };

      for (const [name, by] of Object.entries(grouped)) {
        const query = cells()
          .groupBy(({ c }: any) => by(c))
          .select(({ c }: any, fn: any) => ({ v: by(c), id: fn.min(c.id) }));
        const whole = await query.rows();

        for (const direction of ['asc', 'desc'] as const) {
          const read = await pages(query, { column: 'v', direction, perPage: 1 });

          expect(read, `${name} ${direction}`).toHaveLength(whole.length);
          expect(new Set(read.map((row) => JSON.stringify(row))), name).toEqual(
            new Set(whole.map((row: unknown) => JSON.stringify(row))),
          );
        }
      }
    });

    it('puts a smallest value around what a group is ordered by only where it holds none of its own', async () => {
      const cells = () => db().from({ c: 'cells' });
      const x = () => db().from({ x: 'cells' });
      const groups = (v: (c: any) => unknown) =>
        cells()
          .groupBy(({ c }: any) => c.twice)
          .select(({ c }: any) => ({ id: c.twice, v: v(c) }));
      /** The statement of the second page, and how often `text` stands in it. */
      const second = async (query: any, text: string): Promise<number> => {
        const options = { column: 'v', key: 'id', perPage: 1, encrypter };
        const { meta }: any = await cursorPaginate(query, options as any);

        log = [];
        await cursorPaginate(query, { ...options, cursor: meta.nextCursor } as any);

        return log.at(-1)!.sql.split(text).length - 1;
      };
      const own = (c: any) =>
        x()
          .where(({ x }: any) => x.twice.eq(c.twice))
          .select(({ x }: any, fn: any) => ({ m: fn.max(x.id) }))
          .asValue();
      // It reads nothing outside, and has a grouped column of its own in its `having`.
      const foreign = () =>
        x()
          .groupBy(({ x }: any) => x.twice)
          .having(({ x }: any) => x.twice.gt(1))
          .orderBy(({ x }: any) => x.twice)
          .select(({ x }: any) => ({ m: x.twice }))
          .limit(1)
          .asValue();
      const computed = cells()
        .groupBy(({ c }: any) => coalesce(c.at, c.at))
        .select(({ c }: any, fn: any) => ({ v: coalesce(c.at, c.at), id: fn.min(c.id) }));
      const mysql = driver === 'mysql';

      expect(await second(groups(own), 'min((select')).toBe(0);
      expect(await second(groups(foreign), 'min((select')).toBe(mysql ? 3 : 0);
      expect(await second(computed, 'min(coalesce(')).toBe(mysql ? 3 : 0);
    });

    it('takes several columns, in every pair of classes', async () => {
      for (const first of COLUMNS)
        for (const second of COLUMNS) {
          if (first === second) continue;
          const whole = await db()
            .from('cells')
            .orderBy((c: any) => c[first], 'desc', { nulls: 'last' })
            .orderBy((c: any) => c[second], 'desc', { nulls: 'last' })
            .orderBy((c: any) => c.id, 'desc')
            .rows();

          expect(
            await pages(db().from('cells'), { column: [first, second], direction: 'desc', perPage: 13 }),
            `${first} ${second}`,
          ).toEqual(whole);
        }
    });

    it('reads the cursors of the other builder, and writes ones it reads', async () => {
      for (const name of COLUMNS)
        for (const direction of ['asc', 'desc'] as const) {
          const options = { column: name, direction, perPage: 7, name: 'shared' };
          const whole = await pages(db().from('plain'), options);
          let turn = 0;
          const inTurn = ((_: unknown, given: any) =>
            turn++ % 2
              ? pageInKysely(kysely().selectFrom('plain').selectAll(), given)
              : cursorPaginate(db().from('plain'), given)) as unknown as typeof cursorPaginate;

          expect(
            (await pages(undefined, options, inTurn)).map(({ id }) => id),
            `${name} ${direction}`,
          ).toEqual(whole.map(({ id }) => id));
          turn = 1;
          expect(
            (await pages(undefined, options, inTurn)).map(({ id }) => id),
            `${name} ${direction}`,
          ).toEqual(whole.map(({ id }) => id));
        }
    });

    it('reads what is joined, grouped, distinct, computed and read from another query in pages', async () => {
      const cells = () => db().from({ c: 'cells' });
      const shapes: Record<string, { query: any; column: string[] }> = {
        'a left join': {
          query: cells()
            .leftJoin({ o: 'owners' }, ({ c, o }: any) => o.id.eq(c.twice))
            .where(({ c }: any) => c.id.gt(1))
            .select(({ c, o }: any) => ({ id: c.id, owner: o.name, at: c.at })),
          column: ['owner', 'at'],
        },
        groups: {
          query: cells()
            .groupBy(({ c }: any) => c.twice)
            .having((_: any, fn: any) => fn.count().gt(0))
            .select(({ c }: any, fn: any) => ({ id: c.twice, n: fn.count(), last: fn.max(c.at), least: fn.min(c.price) })),
          column: ['n', 'last', 'least'],
        },
        'groups that having() leaves some of out': {
          query: cells()
            .groupBy(({ c }: any) => c.twice)
            .having(({ c }: any, fn: any) => fn.max(c.id).gt(31))
            .select(({ c }: any, fn: any) => ({ id: c.twice, n: fn.count(), last: fn.max(c.at) })),
          column: ['last', 'n'],
        },
        'groups by what is computed': {
          query: cells()
            .groupBy(({ c }: any) => [c.at, c.flag])
            .select(({ c }: any, fn: any) => ({ at: c.at, flag: c.flag, id: fn.min(c.id) })),
          column: ['at', 'flag'],
        },
        distinct: {
          query: cells()
            .select(({ c }: any) => ({ id: c.twice, at: c.at, flag: c.flag }))
            .distinct(),
          column: ['at', 'flag'],
        },
        computed: {
          query: cells().select(({ c }: any) => ({
            id: c.id,
            text: coalesce(c.txt, 'zz'),
            above: c.big.gt(0),
            most: db()
              .from({ x: 'cells' })
              .where(({ x }: any) => x.twice.eq(c.twice))
              .where(({ x }: any) => x.id.gt(3))
              .select(({ x }: any, fn: any) => ({ v: fn.max(x.at) }))
              .asValue(),
          })),
          column: ['above', 'most', 'text'],
        },
        'groups by what a query reads of them': {
          query: cells()
            .groupBy(({ c }: any) => c.twice)
            .select(({ c }: any) => {
              const own = () =>
                db()
                  .from({ x: 'cells' })
                  .where(({ x }: any) => x.twice.eq(c.twice));

              return {
                id: c.twice,
                most: own()
                  .select(({ x }: any, fn: any) => ({ v: fn.max(x.at) }))
                  .asValue(),
                some: exists(
                  own()
                    .where(({ x }: any) => x.big.gt(0))
                    .select(({ x }: any) => ({ id: x.id })),
                ),
              };
            }),
          column: ['some', 'most'],
        },
        'groups by what is computed from their column': {
          query: cells()
            .groupBy(({ c }: any) => c.twice)
            .select(({ c }: any) => ({ id: c.twice, above: c.twice.gt(4), text: coalesce(c.twice, 0) })),
          column: ['above', 'text'],
        },
        'another query': {
          query: db()
            .from({
              q: cells()
                .where(({ c }: any) => c.id.gt(10))
                .select(({ c }: any) => ({ id: c.id, at: c.at, price: c.price })),
            })
            .where(({ q }: any) => q.id.gt(12))
            .select(({ q }: any) => ({ id: q.id, at: q.at, price: q.price })),
          column: ['price', 'at'],
        },
      };

      for (const [name, { query, column }] of Object.entries(shapes)) {
        const whole = await query.rows();

        for (const direction of ['asc', 'desc'] as const) {
          const one = await pages(query, { column, direction, perPage: 500 });
          const several = await pages(query, { column, direction, perPage: 7 });

          expect(several, `${name} ${direction}`).toEqual(one);
          expect(new Set(several.map((row) => JSON.stringify(row))), name).toEqual(
            new Set(whole.map((row: unknown) => JSON.stringify(row))),
          );
          expect(several, name).toHaveLength(whole.length);
          expect(Object.keys(several[0]), name).toEqual(Object.keys(whole[0]));
        }
      }
    });
  });

  it('writes into a cursor exactly what the row is ordered by', async () => {
    const at = TYPES[driver][4]!;
    const columns = ['at', 'plain_at', 'note', 'n', 'txt'];
    const stored = (text: string) => (driver === 'mysql' ? text.replace('T', ' ').replace('Z', '') : text);

    await kyselySql
      .raw(
        `create table exact (id integer primary key, at ${at} not null, plain_at ${at} not null, note varchar(20), n integer not null, txt varchar(20) not null)`,
      )
      .execute(kysely());
    for (const id of [1, 2])
      await kyselySql`insert into exact values (${id}, ${stored('2026-01-01T00:00:00.000123Z')}, ${stored('2026-01-01T00:00:00.500Z')}, ${null}, ${7}, ${'a'})`.execute(
        kysely(),
      );
    const { meta } = await cursorPaginate(db().from('exact'), { column: columns, perPage: 1, encrypter } as any);
    const text = await encrypter.decrypt(meta.nextCursor!, `marmeon:cursor:asc:${columns.join(',')},id`);

    expect(text).toBe('["2026-01-01T00:00:00.000123Z","2026-01-01T00:00:00.500Z",null,7,"a",1]');
  });

  it('compares a whole number that a cursor holds as digits, also with a computed value', async () => {
    await kyselySql.raw('create table wide (id integer primary key, big bigint not null)').execute(kysely());
    await kyselySql.raw('insert into wide values (1, 5), (2, 7)').execute(kysely());
    const grouped = db()
      .from({ w: 'wide' })
      .groupBy(({ w }: any) => w.id)
      .select(({ w }: any, fn: any) => ({ id: w.id, most: fn.max(w.big) }));
    // As a value beyond 2^53 is written. SQLite takes a text for larger than every number.
    const cursor = await encrypter.encrypt('["5",0]', 'marmeon:cursor:asc:most,id');
    const { data } = await cursorPaginate(grouped, { column: 'most', cursor, encrypter } as any);

    expect(data.map(({ id }: any) => id)).toEqual([1, 2]);
  });

  it('compares a grouped column inside an aggregate of a query with its own group', async () => {
    for (const text of [
      'create table sums (id integer primary key, g integer not null, h integer not null, n integer)',
      'insert into sums values (1, 1, 1, null), (2, 1, 5, null), (3, 2, 2, null), (4, 2, 9, 3), (5, 3, 3, 1)',
    ])
      await kyselySql.raw(text).execute(kysely());
    const query = db()
      .from({ c: 'sums' })
      .groupBy(({ c }: any) => [c.g, c.h])
      .select(({ c }: any, fn: any) => ({
        id: fn.min(c.id),
        v: db()
          .from({ x: 'sums' })
          .where(({ x }: any) => x.g.eq(c.g))
          .select(({ x }: any, inner: any) => ({ s: inner.sum(coalesce(x.n, c.h)) }))
          .asValue(),
      }));
    const ascending = [
      [5, 1],
      [1, 2],
      [3, 5],
      [2, 10],
      [4, 12],
    ];

    for (const [direction, expected] of [
      ['asc', ascending],
      ['desc', ascending.toReversed()],
    ] as const) {
      const read = await pages(query, { column: 'v', key: 'id', direction, perPage: 1 });

      expect(
        read.map(({ id, v }) => [id, Number(v)]),
        direction,
      ).toEqual(expected);
    }
  });

  it('orders groups by whether a query finds what they are grouped by in another one', async () => {
    for (const text of [
      'create table listed_o (id integer primary key, n integer)',
      'create table listed_t (id integer primary key, n integer)',
      'create table listed_x (id integer primary key)',
      'insert into listed_o values (1, 0), (2, 1), (3, 2), (4, 3), (5, null), (6, 1), (7, 5)',
      'insert into listed_t values (1, 1), (2, 2), (3, 7), (4, null)',
      'insert into listed_x values (1), (2), (3)',
    ])
      await kyselySql.raw(text).execute(kysely());
    const query = db()
      .from({ o: 'listed_o' })
      .groupBy(({ o }: any) => o.n)
      .select(({ o }: any, fn: any) => ({
        id: fn.min(o.id),
        v: exists(
          db()
            .from({ x: 'listed_x' })
            .where(({ x }: any) =>
              and(
                x.id.gt(1),
                o.n.in(
                  db()
                    .from({ t: 'listed_t' })
                    .where(({ t }: any) => t.n.isNotNull())
                    .select(({ t }: any) => ({ n: t.n })),
                ),
              ),
            )
            .select(({ x }: any) => ({ id: x.id })),
        ),
      }));
    const ascending = [1, 4, 5, 7, 2, 3];

    for (const [direction, expected] of [
      ['asc', ascending],
      ['desc', ascending.toReversed()],
    ] as const) {
      const read = await pages(query, { column: 'v', key: 'id', direction, perPage: 1 });

      expect(
        read.map(({ id }) => id),
        direction,
      ).toEqual(expected);
    }
  });

  it('orders groups by a count over in() of a UUID column, whose query reads the group', async () => {
    const own = await migrated(driver, 'random', 'pages-uuid');

    try {
      const random = databaseOf(own.connections) as any;

      await seed(random);
      const notes = (alias: string) => random.from({ [alias]: 'random_notes' });
      const query = random
        .from({ o: 'random_teams' })
        .groupBy(({ o }: any) => [o.id, o.n])
        .select(({ o }: any) => ({
          id: o.id,
          v: notes('x')
            .where(({ x }: any) =>
              x.u.in(
                notes('y')
                  .where(({ y }: any) => y.parent_id.eq(o.id))
                  .select(({ y }: any) => ({ v: y.u })),
              ),
            )
            .select((_: any, fn: any) => ({ k: fn.count() }))
            .asValue(),
        }));
      const ascending = [3, 5, 4, 1, 2];

      for (const [direction, expected] of [
        ['asc', ascending],
        ['desc', ascending.toReversed()],
      ] as const) {
        const read = await pages(query, { column: 'v', key: 'id', direction, perPage: 1 });

        expect(
          read.map(({ id }) => Number(id)),
          direction,
        ).toEqual(expected);
      }
    } finally {
      await own.close();
    }
  });

  // The `min()` in the sum stands for the group of the query it is in, and MySQL takes none around that.
  it('puts no smallest value around a query whose aggregate holds one', async () => {
    for (const text of [
      'create table keyed_sums (id integer primary key, g integer not null, h integer not null, n integer)',
      'insert into keyed_sums values (1, 1, 1, null), (2, 1, 5, null), (3, 2, 2, null), (4, 2, 9, 3), (5, 3, 3, 1)',
    ])
      await kyselySql.raw(text).execute(kysely());
    const value = () =>
      db()
        .from({ x: 'keyed_sums' })
        .groupBy(({ x }: any) => x.h)
        .having(({ x }: any) =>
          db()
            .from({ y: 'keyed_sums' })
            .select(({ y }: any, fn: any) => ({ s: fn.sum(coalesce(y.n, x.h)) }))
            .asValue()
            .gt(10),
        )
        .orderBy(({ x }: any) => x.h)
        .select(({ x }: any) => ({ m: x.h }))
        .limit(1)
        .asValue();
    const query = db()
      .from({ c: 'keyed_sums' })
      .groupBy(({ c }: any) => c.g)
      .select(({ c }: any, fn: any) => ({ id: fn.min(c.id), v: value() }));
    const read = await pages(query, { column: 'v', key: 'id', perPage: 1 });

    expect(read.map(({ id, v }) => [id, v])).toEqual([
      [1, 3],
      [3, 3],
      [5, 3],
    ]);
    expect(log.at(-1)!.sql.split('min((select')).toHaveLength(1);
  });

  describe('by number', () => {
    it('counts what the query gives, whatever it is made of', async () => {
      const cells = () => db().from({ c: 'cells' });
      const pick = ({ c }: any) => ({ id: c.id });
      const queries: Record<string, any> = {
        all: db()
          .from('cells')
          .orderBy((c: any) => c.id),
        chosen: db()
          .from('cells')
          .where((c: any) => c.id.gt(41))
          .orderBy((c: any) => c.id),
        none: db()
          .from('cells')
          .where((c: any) => c.id.gt(100)),
        'a join that gives more rows': cells()
          .innerJoin({ d: 'cells' }, ({ c, d }: any) => d.twice.eq(c.twice))
          .orderBy(({ c }: any) => c.id)
          .orderBy(({ d }: any) => d.id)
          .select(({ c, d }: any) => ({ id: c.id, other: d.id })),
        groups: cells()
          .groupBy(({ c }: any) => c.twice)
          .having(({ c }: any, fn: any) => fn.max(c.id).gt(11))
          .orderBy(({ c }: any) => c.twice)
          .select(({ c }: any) => ({ id: c.twice })),
        'groups with a value': cells()
          .groupBy(({ c }: any) => c.twice)
          .orderBy(({ c }: any) => c.twice)
          .select(({ c }: any, fn: any) => ({ id: c.twice, n: fn.count() })),
        'one row of an aggregate': cells().select((_: any, fn: any) => ({ n: fn.count() })),
        'an aggregate of no row': cells()
          .where(({ c }: any) => c.id.gt(100))
          .select(({ c }: any, fn: any) => ({ n: fn.max(c.id) })),
        'an aggregate that having leaves out': cells()
          .having((_: any, fn: any) => fn.count().gt(100))
          .select((_: any, fn: any) => ({ n: fn.count() })),
        distinct: cells()
          .orderBy(({ c }: any) => c.twice)
          .select(({ c }: any) => ({ id: c.twice }))
          .distinct(),
        'distinct groups': cells()
          .groupBy(({ c }: any) => c.twice)
          .orderBy((_: any, fn: any) => fn.count())
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .distinct(),
        'distinct of all()': db()
          .from('owners')
          .orderBy((o: any) => o.id)
          .select((o: any) => ({ ...all(o) }))
          .distinct(),
        'SQL that is an aggregate': cells().select(() => ({ n: sql<number>`count(*)` })),
        'SQL that is none': cells()
          .orderBy(({ c }: any) => c.id)
          .select(({ c }: any) => ({ id: c.id, n: sql<number>`${c.id} + 1` })),
        'a condition with a query': cells()
          .where(({ c }: any) =>
            exists(
              db()
                .from('owners')
                .where((o: any) => o.id.eq(c.twice)),
            ),
          )
          .orderBy(({ c }: any) => c.id)
          .select(pick),
        ...(driver === 'pgsql'
          ? { 'SQL that gives several rows': cells().select(() => ({ n: sql<number>`generate_series(1, 2)` })) }
          : {}),
      };

      for (const [name, query] of Object.entries(queries)) {
        const whole = await query.rows();
        const read: unknown[] = [];

        for (let page = 1; ; page++) {
          const { data, meta } = await paginate(query, { page, perPage: 9 });

          expect(meta, name).toEqual({
            page,
            perPage: 9,
            total: whole.length,
            lastPage: Math.max(1, Math.ceil(whole.length / 9)),
            from: data.length ? read.length + 1 : null,
            to: data.length ? read.length + data.length : null,
          });
          read.push(...data);
          if (page >= meta.lastPage) break;
        }

        expect(read, name).toEqual(whole);
      }
    });

    it('gives what paginate() of the other builder gives: the first page, the last, past the end and of nothing', async () => {
      const lists = [
        // Values that both builders show alike.
        [
          db()
            .from('plain')
            .orderBy((c: any) => c.id),
          kysely().selectFrom('plain').selectAll().orderBy('id'),
        ],
        [
          db()
            .from('plain')
            .where((c: any) => c.id.gt(100)),
          kysely().selectFrom('plain').selectAll().where('id', '>', 100),
        ],
      ];

      for (const [ours, theirs] of lists)
        for (const page of [1, 9, 10]) {
          const request = { page, perPage: 7 };

          expect(await paginate(ours, request), `page ${page}`).toEqual(await pageInNumbers(kysely(), theirs, request));
        }
    });

    it('counts without the order and the selection, where they decide nothing', async () => {
      await paginate(
        db()
          .from('cells')
          .where((c: any) => c.id.gt(3))
          .orderBy((c: any) => c.txt)
          .select((c: any) => ({ id: c.id })),
        { page: 2, perPage: 5 },
      );
      const q = driver === 'mysql' ? '`' : '"';

      expect(log.map(({ sql: text }) => text.replaceAll(q, '').replace('$1', '?'))).toEqual([
        'select count(*) as count from cells where cells.id > ?',
        expect.stringMatching(/^select cells\.id as id from cells where .* order by .* limit .* offset /),
      ]);
    });

    it.each([Number.MAX_SAFE_INTEGER, 2 ** 47])('gives an empty page far beyond the last one, page %s', async (page) => {
      const query = db()
        .from('cells')
        .orderBy((c: any) => c.id);

      for (const perPage of [1, 50, 100, Number.MAX_SAFE_INTEGER])
        expect(await paginate(query, { page, per_page: perPage })).toEqual({
          data: [],
          meta: { page, perPage, total: 60, lastPage: Math.ceil(60 / perPage), from: null, to: null },
        });
      expect((await paginate(query, { perPage: Number.MAX_SAFE_INTEGER })).data).toHaveLength(60);
      expect(
        (await cursorPaginate(db().from('cells'), { column: 'id', perPage: Number.MAX_SAFE_INTEGER, encrypter } as any)).data,
      ).toHaveLength(60);
    });
  });
});

describe.each(drivers)('what a page takes and refuses, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  const encrypter = testEncrypter();
  const db = () => databaseOf<KinTables>(connections);
  /** What a caller without types can write. */
  const untyped = () => db() as any;
  const users = () => db().from('twin_users');
  const read = (query: any, options: Record<string, unknown> = {}) =>
    cursorPaginate(query, { column: 'id', perPage: 2, encrypter, ...options } as any) as Promise<any>;

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'pages'));
    connections.onQuery((event) => void log?.push(event));
  });
  afterAll(() => close());
  beforeEach(() => {
    log = [];
  });

  /** Refused, and nothing was sent. */
  async function refuses(run: () => Promise<unknown>, message: string | RegExp | Error): Promise<void> {
    log.length = 0;
    await expect(run()).rejects.toThrow(message);
    expect(log.map(({ sql: text }) => text)).toEqual([]);
  }

  /** A cursor of the list in the order of `columns` and the key, with these values. */
  const made = (columns: string, values: unknown) => encrypter.encrypt(JSON.stringify(values), `marmeon:cursor:asc:${columns}`);

  it('gives the related rows of a page, and orders by how many there are', async () => {
    const query = users()
      .where((u) => has(u, 'notes'))
      .select((u) => ({
        id: u.id,
        total: countOf(u, 'notes'),
        notes: related(u, 'notes', (notes) => notes.orderBy((n) => n.id).select((n) => ({ id: n.id }))),
      }));
    const whole = await query.orderBy((u) => u.id).rows();
    const first = await cursorPaginate(query, { column: 'total', perPage: 1, encrypter });
    const second = await cursorPaginate(query, { column: 'total', perPage: 9, encrypter, cursor: first.meta.nextCursor });

    expect(whole.length).toBeGreaterThan(1);
    expect([...first.data, ...second.data].toSorted((a, b) => a.id - b.id)).toEqual(whole);
    expect(
      (
        await paginate(
          query.orderBy((u) => u.id),
          { perPage: 1 },
        )
      ).meta.total,
    ).toBe(whole.length);
  });

  it('orders groups by a relation', async () => {
    const groups = () =>
      untyped()
        .from({ u: 'twin_users' })
        .groupBy(({ u }: any) => u.id);
    const selected = ({ u }: any) => ({ id: u.id, total: countOf(u, 'notes' as never) });
    const query = groups().select(selected);
    const whole = await groups()
      .orderBy(({ u }: any) => countOf(u, 'notes' as never))
      .orderBy(({ u }: any) => u.id)
      .select(selected)
      .rows();
    const got: unknown[] = [];
    let cursor: string | null = null;

    for (let turn = 0; turn <= whole.length; turn++) {
      const page: any = await read(query, { column: 'total', perPage: 1, cursor });

      got.push(...page.data);
      cursor = page.meta.nextCursor;
      if (!cursor) break;
    }

    expect(whole.length).toBeGreaterThan(1);
    expect(got).toEqual(whole);
  });

  it('refuses a cursor column of a side that a secret leaves empty', async () => {
    const query = untyped()
      .from({ a: 'twin_users' })
      .leftJoin({ b: 'twin_users' }, ({ a: one, b }: any) => and(b.id.eq(one.id), b.token.reveal().isNotNull()))
      .select(({ a: one, b }: any) => ({ id: one.id, other: b.id }));

    await refuses(
      () => read(query, { column: 'other' }),
      'or something of a source that an outer join leaves empty by what a reveal() says',
    );
    expect((await read(query)).data).toHaveLength(2);
  });

  it('leaves out an order the query has, and hidden values', async () => {
    const page = await cursorPaginate(
      users()
        .where((u) => u.id.lt(5))
        .orderBy((u) => u.name)
        .select((u) => ({ id: u.id, seen_at: u.seen_at, price: u.price, active: u.active })),
      { column: ['seen_at', 'price', 'active'], perPage: 2, encrypter },
    );

    expect(page.data).toEqual([
      { id: 1, seen_at: '2026-10-01T12:00:00.000Z', price: '12.50', active: true },
      { id: 2, seen_at: '2026-10-02T00:00:00.000Z', price: '0.10', active: false },
    ]);
    expect(log).toHaveLength(1);
    expect(log[0]!.sql).not.toContain('order by "twin_users"."name"');
  });

  it('refuses a secret as what a page is ordered by', async () => {
    const keys = () => db().from('kin_keys');
    const SORTS = 'this query sorts by it or by what is computed from it.';

    await refuses(() => read(keys().select((k) => ({ id: k.token.reveal() }))), SORTS);
    await refuses(
      () =>
        read(
          keys().select((k) => ({ id: k.user_id, token: k.token.reveal() })),
          { column: 'token' },
        ),
      SORTS,
    );
    await refuses(
      () =>
        read(
          keys().select((k) => ({ id: k.user_id, same: k.token.equalsHash('ab'.repeat(32)) })),
          { column: 'same' },
        ),
      SORTS,
    );
    await refuses(
      () =>
        read(
          keys().select((k) => ({ id: k.user_id, first: k.token.reveal().lt('b') })),
          { column: 'first' },
        ),
      SORTS,
    );
    await refuses(
      () =>
        read(
          users().select((u) => ({
            id: u.id,
            token: db()
              .from('kin_keys')
              .where((k) => k.user_id.eq(u.id))
              .select((k) => ({ t: k.token.reveal() }))
              .limit(1)
              .asValue(),
          })),
          { column: 'token' },
        ),
      SORTS,
    );
    // The number of rows a secret chose.
    await refuses(
      () =>
        read(
          db()
            .from({ k: 'kin_keys' })
            .where(({ k }) => k.token.reveal().lt('b'))
            .groupBy(({ k }) => k.user_id)
            .select(({ k }, fn) => ({ id: k.user_id, n: fn.count() })),
          { column: 'n' },
        ),
      'orderBy() takes an aggregate of rows that a reveal() chose or gave',
    );
    await refuses(
      () =>
        paginate(
          keys()
            .orderBy((k) => (k.token as any).reveal())
            .select((k) => ({ id: k.user_id })),
        ),
      SORTS,
    );
    // Beside it, the row may hold one: it is no part of the cursor.
    const { data } = await read(
      keys()
        .where((k) => k.token.equalsHash(SECRET))
        .select((k) => ({ id: k.user_id, token: k.token.reveal() })),
    );

    expect(data).toEqual([{ id: 1, token: SECRET }]);
    // Without a select() it is not selected at all.
    await refuses(() => read(keys(), { column: 'token', key: 'user_id' }), 'orders by "token", but the query does not select it');
  });

  it('refuses what no cursor can hold', async () => {
    const select = (columns: (u: any) => object) => (users() as any).select(columns);

    await refuses(() => read(users(), { column: 'data' }), 'twin_users.data holds JSON');
    await refuses(() => read(users(), { column: 'raw' }), 'cannot order by "raw": it holds bytes');
    await refuses(
      () =>
        read(
          select((u) => ({ id: u.id, notes: related(u as never, 'notes' as never) })),
          { column: 'notes' },
        ),
      'holds the rows of a relation',
    );
    const MINE = 'SQL of your own has a part in it';

    await refuses(
      () =>
        read(
          select((u) => ({ id: u.id, up: sql`upper(${u.name})` })),
          { column: 'up' },
        ),
      MINE,
    );
    await refuses(
      () =>
        read(
          select((u) => ({ id: u.id, up: coalesce(sql`upper(${u.name})`, u.name) })),
          { column: 'up' },
        ),
      MINE,
    );
    await refuses(
      () =>
        read(
          untyped()
            .from({ q: select((u) => ({ id: u.id, up: coalesce(sql`upper(${u.name})`, u.name) })) })
            .select(({ q }: any) => ({ id: q.id, up: q.up })),
          { column: 'up' },
        ),
      MINE,
    );
    // Of the type of its column, so that only the walk through the value finds the SQL.
    const inner = () => select((u) => ({ id: u.id, up: coalesce(sql`upper(${u.name})`, u.name) }));
    const outer = (columns: (q: any, fn: any) => object) =>
      untyped()
        .from({ q: inner() })
        .select(({ q }: any, fn: any) => columns(q, fn));

    await refuses(
      () =>
        read(
          outer((q) => ({ id: q.id, up: coalesce(q.up, 'x') })),
          { column: 'up' },
        ),
      MINE,
    );
    await refuses(
      () =>
        read(
          outer((q, fn) => ({ id: fn.min(q.id), up: fn.max(q.up) })),
          { column: 'up' },
        ),
      MINE,
    );
    const value = untyped()
      .from({ o: 'twin_users' })
      .select(({ o }: any) => ({
        id: o.id,
        up: untyped()
          .from({ q: inner() })
          .where(({ q }: any) => q.id.eq(o.id))
          .select(({ q }: any) => ({ up: q.up }))
          .limit(1)
          .asValue(),
      }));

    await refuses(() => read(value, { column: 'up' }), MINE);
  });

  it('refuses a name that is not selected, and a query that has no columns yet', async () => {
    const names = users().select((u) => ({ name: u.name }));

    await refuses(() => read(names, { column: 'name' }), KEY('id'));
    await refuses(() => read(names, { column: 'name', key: 'uuid' }), KEY('uuid'));
    await refuses(
      () => read(users(), { column: 'nope' }),
      new TypeError(
        'cursorPaginate() orders by "nope", but the query does not select it: a cursor is made from the last row. The query was not sent.',
      ),
    );
    await refuses(() => read(users(), { column: ['constructor'] }), 'orders by "constructor", but the query does not select it');
    await refuses(() => read(db().from({ u: 'twin_users' })), 'cursorPaginate() takes a query that knows what it selects');
    await refuses(() => paginate(db().from({ u: 'twin_users' }) as any), 'paginate() takes a query that knows what it selects');
    await refuses(() => read(undefined), 'cursorPaginate() takes a query, not undefined.');
    await refuses(() => read(connections.get<any>().selectFrom('twin_users').selectAll()), 'The two builders do not mix');
    await refuses(
      () => paginate(connections.get<any>().selectFrom('twin_users').selectAll() as any),
      'The two builders do not mix',
    );
  });

  it('refuses a query with a limit, an offset or a lock', async () => {
    const sets = (method: string, has: string) =>
      `${method}() sets the limit of a page itself, and this query has ${has}: leave it out, or read the query with from() to page through the rows it gives. The query was not sent.`;
    const locks = (method: string) =>
      `${method}() does not take a query with forUpdate() or forShare(): lock the rows a transaction changes with a query of their own. The query was not sent.`;

    for (const [query, message] of [
      [users().limit(2), (method: string) => sets(method, 'a limit')],
      [users().offset(0), (method: string) => sets(method, 'an offset')],
      [users().forUpdate(), locks],
    ] as const) {
      await refuses(() => read(query), new TypeError(message('cursorPaginate')));
      await refuses(() => paginate(query), new TypeError(message('paginate')));
    }

    // The way the message names.
    const five = db()
      .from('kin_notes')
      .orderBy((n) => n.id)
      .limit(5)
      .select((n) => ({ id: n.id }));

    expect(
      await paginate(
        db()
          .from({ q: five })
          .orderBy(({ q }) => q.id)
          .select(({ q }) => ({ id: q.id })),
        { page: 2, perPage: 3 },
      ),
    ).toMatchObject({
      data: [{ id: 4 }, { id: 5 }],
      meta: { total: 5, lastPage: 2 },
    });
  });

  it('refuses page numbers and sizes that are none, and a direction that is none', async () => {
    for (const wrong of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '2', null, {}, []]) {
      await refuses(() => paginate(users(), { page: wrong } as any), 'page must be a whole number ≥ 1');
      if (wrong !== null)
        await refuses(() => paginate(users(), { per_page: wrong } as any), 'perPage must be a whole number ≥ 1');
      await refuses(() => paginate(users(), { perPage: wrong } as any), 'perPage must be a whole number ≥ 1');
      await refuses(() => read(users(), { perPage: wrong }), 'perPage must be a whole number ≥ 1');
      // As the function of the other builder refuses them.
      const theirs = () =>
        pageInNumbers(connections.get<any>(), connections.get<any>().selectFrom('twin_users').selectAll(), {
          page: wrong,
        } as any);

      await refuses(theirs, 'page must be a whole number ≥ 1');
    }

    for (const wrong of ['ASC', 'asc; drop table x', null, 1])
      await refuses(() => read(users(), { direction: wrong }), "cursorPaginate() takes the direction 'asc' or 'desc'.");
  });

  it('answers a cursor that is not of the list with a 400, before the database sees it', async () => {
    const { cells, wrong } = WRONG[driver];
    const attempts: [string, unknown][] = [
      ...Object.entries(wrong).flatMap(([column, values]) =>
        [...values, ...(column === 'active' ? [] : [true])].map((value): [string, unknown] => [column, [value, 1]]),
      ),
      ['name', ['a', null]],
      ['name', ['a', '1; drop table x']],
      ['name', ['a', '99999999999999999999']],
      // A cell of SQLite can hold such a number.
      ...(driver === 'sqlite' ? [] : [['name', ['a', 2 ** 65]] as [string, unknown]]),
      ['name', ['a']],
      ['name', ['a', 1, 2]],
      ['name', [{ a: 1 }, 1]],
      ['name', 'a'],
      ['name', null],
    ];

    for (const [column, values] of attempts) {
      const cursor = await made(`${column},id`, values);
      const attempt = read(users(), { column, cursor });

      log.length = 0;
      await expect(attempt, `${column} ${JSON.stringify(values)}`).rejects.toBeInstanceOf(InvalidCursorError);
      expect(log, column).toEqual([]);
    }

    await expect(read(users(), { cursor: 'x' })).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(read(users(), { cursor: await made('id', [1]), direction: 'desc' })).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(read(users(), { cursor: await made('id', [1]), name: 'mine' })).rejects.toBeInstanceOf(InvalidCursorError);
    // What stands in one is taken.
    for (const [column, values] of Object.entries(cells))
      for (const value of values)
        expect(
          (await read(users(), { column, cursor: await made(`${column},id`, [value, 0]) })).data,
          `${column} ${value}`,
        ).toBeInstanceOf(Array);
  });

  it('compares a computed value with a cursor as its type does', async () => {
    const query = users()
      .where((u) => u.id.lt(5))
      .select((u) => ({
        id: u.id,
        price: coalesce(u.price, '0'),
        seen_at: coalesce(u.seen_at, new Date('2026-10-02T12:00:00Z')),
      }));
    // As the cursors of the other builder hold a decimal and a time.
    const after = async (column: string, value: unknown) =>
      (await read(query, { column, perPage: 9, cursor: await made(`${column},id`, [value, 0]) })).data.map(({ id }: any) => id);

    // -3.25, 0.00, 0.10, 12.50
    expect(await after('price', '-3.25')).toEqual([3, 4, 2, 1]);
    expect(await after('price', '0.05')).toEqual([2, 1]);
    expect(await after('price', '9.00')).toEqual([1]);
    expect(await after('seen_at', '2026-10-02T12:00:00.000Z')).toEqual([3, 4]);
  });

  it('refuses a key that two rows share at the end of a page, and shows neither', async () => {
    const posts = db()
      .from('twin_posts')
      .select((p) => ({ title: p.title, views: p.views }));
    // a, a, b, b, c
    const first = await cursorPaginate(posts, { column: 'title', key: 'title', perPage: 2, encrypter });

    expect(first.data.map(({ title }) => title)).toEqual(['a', 'a']);
    const refused = cursorPaginate(posts, { column: 'title', key: 'title', perPage: 1, encrypter });

    await expect(refused).rejects.toThrow(
      new TypeError(
        `cursorPaginate() found two rows, one on each side of the end of a page, that are equal in all it orders by, the key "title" among it: the next page would leave one out. Name a key that no two rows of this query share: { key: 'uuid' }.`,
      ),
    );
    // Rows equal in the columns, and told apart by the key.
    expect((await cursorPaginate(posts, { column: 'title', key: 'views', perPage: 1, encrypter })).data).toEqual([
      { title: 'a', views: 0 },
    ]);
  });

  it('says that it takes the query alone', async () => {
    const taken = new TypeError(
      'paginate() of `@marmeon/database/query` takes the query first: paginate(query, ctx.query). The query was not sent.',
    );

    await refuses(() => paginate(db() as any, users() as any), taken);
    await refuses(() => paginate(connections.get() as any, users() as any), taken);
    await refuses(() => paginate(connections as any, users() as any), taken);
    await refuses(() => paginate(undefined as any), 'paginate() takes a query');
    await connections.transaction(async () => {
      await refuses(() => paginate(connections.get() as any, users() as any), taken);
    });
  });

  it('reads both statements in the transaction the query was built on', async () => {
    const undone = new Error('undone');

    await expect(
      connections
        .get<any>()
        .transaction()
        .execute(async (trx) => {
          const inside = databaseOf<KinTables>(trx as any);

          await inside.insertInto('kin_docs').values({ id: '019a0000-0000-7000-8000-0000000000c9', title: 'z' }).run();
          expect(
            (
              await paginate(
                inside.from('kin_docs').orderBy((d) => d.id),
                { perPage: 9 },
              )
            ).meta,
          ).toMatchObject({
            total: 3,
            to: 3,
          });
          expect((await cursorPaginate(inside.from('kin_docs'), { column: 'title', perPage: 9, encrypter })).data).toHaveLength(
            3,
          );
          throw undone;
        }),
    ).rejects.toBe(undone);
    expect((await paginate(db().from('kin_docs'))).meta.total).toBe(2);
  });

  it('checks the options of a cursor page before anything is sent', async () => {
    const page = (options: unknown) => () => cursorPaginate(users(), options as any);
    const good = { column: 'id', encrypter };
    const NOT_SENT = 'The query was not sent.';
    const cases: [string, unknown, string][] = [
      ['no options', undefined, 'takes its options as'],
      ['null', null, 'takes its options as'],
      ['a list', [], 'takes its options as'],
      ['an unknown key', { ...good, perpage: 2 }, 'takes its options as'],
      ['no column', { encrypter }, 'takes column as'],
      ['an empty list', { ...good, column: [] }, 'takes column as'],
      ['a list with a number', { ...good, column: ['id', 5] }, 'takes column as'],
      ['a number', { ...good, column: 5 }, 'takes column as'],
      ['no encrypter', { column: 'id' }, 'takes an encrypter'],
      ['half an encrypter', { ...good, encrypter: { encrypt: () => '' } }, 'takes an encrypter'],
      ['a key that is no text', { ...good, key: 5 }, 'takes key as a text'],
      ['a name that is no text', { ...good, name: {} }, 'takes name as a text'],
    ];

    for (const [label, options, message] of cases) {
      await refuses(page(options), message);
      await expect(page(options)(), label).rejects.toThrow(NOT_SENT);
    }

    // As a spread of a parsed query gives: the message names the key, and no value.
    await refuses(
      page({ ...good, q: 'what was searched' }),
      new TypeError(
        'cursorPaginate() takes its options as { column, encrypter, … }, without a key that it does not know, such as "q". The query was not sent.',
      ),
    );

    for (const cursor of [5, {}, ['a', 'b']]) {
      log.length = 0;
      await expect(page({ ...good, cursor })()).rejects.toBeInstanceOf(InvalidCursorError);
      expect(log).toEqual([]);
    }

    for (const cursor of [undefined, null, ''])
      expect((await cursorPaginate(users(), { ...good, cursor, key: undefined } as any)).data).toHaveLength(5);
  });

  it.skipIf(driver === 'pgsql')('pages over a text that holds NUL, both ways', async () => {
    const ids = ['a', 'a\0', 'a\0b', 'b'].map((title, index) => ({ id: `019a0000-0000-7000-8000-0000000000e${index}`, title }));

    // The builder writes no NUL; a tool that does may have.
    await connections.get<any>().insertInto('kin_docs').values(ids).execute();

    try {
      for (const direction of ['asc', 'desc'] as const) {
        const query = db()
          .from('kin_docs')
          .where((d) => d.id.in(ids.map(({ id }) => id)));
        const read: string[] = [];
        let cursor: string | null = null;

        do {
          const page: any = await cursorPaginate(query, { column: 'title', perPage: 1, direction, cursor, encrypter });

          read.push(...page.data.map(({ title }: any) => title));
          cursor = page.meta.nextCursor;
        } while (cursor);

        expect(read).toEqual(direction === 'asc' ? ids.map(({ title }) => title) : ids.map(({ title }) => title).toReversed());
      }
    } finally {
      await db()
        .deleteFrom('kin_docs')
        .where((d) => d.id.in(ids.map(({ id }) => id)))
        .run();
    }
  });

  it.skipIf(driver === 'sqlite')('ends with an error where a column was changed, and not with pages without end', async () => {
    const { connections: own, close: drop } = await kin(driver, 'pages-changed');

    try {
      // A decimal that became a double holds more digits than it is read with.
      const changes =
        driver === 'mysql'
          ? ['alter table twin_users modify price double', 'update twin_users set price = price + 0.001']
          : [
              "alter table twin_users alter column name type timestamptz using timestamptz '2026-01-01' + id * interval '1.000001 second'",
            ];

      for (const change of changes) await kyselySql.raw(change).execute(own.get<any>());
      const column = driver === 'mysql' ? 'price' : 'name';
      let cursor: string | null = null;
      let turns = 0;
      const read = async () => {
        do {
          const page: any = await cursorPaginate(databaseOf<KinTables>(own).from('twin_users'), {
            column,
            perPage: 1,
            cursor,
            encrypter,
          });

          cursor = page.meta.nextCursor;
        } while (cursor && ++turns < 20);
      };

      await expect(read()).rejects.toThrow(new TypeError(AGAIN));
      if (driver !== 'pgsql') return;
      // A time that became a text: the row of the cursor comes back behind other rows, not first.
      for (const change of [
        'alter table twin_users alter column seen_at type text',
        // All of one day, written with a space where a cursor has a T.
        "update twin_users set seen_at = '2026-01-01 00:00:0' || id",
      ])
        await kyselySql.raw(change).execute(own.get<any>());
      cursor = null;
      turns = 0;
      const again = async () => {
        do {
          const page: any = await cursorPaginate(databaseOf<KinTables>(own).from('twin_users'), {
            column: 'seen_at',
            direction: 'desc',
            perPage: 2,
            cursor,
            encrypter,
          });

          cursor = page.meta.nextCursor;
        } while (cursor && ++turns < 20);
      };

      await expect(again()).rejects.toThrow(new TypeError(AGAIN));
    } finally {
      await drop();
    }
  });

  it.skipIf(driver === 'sqlite')('refuses a NULL at the end of a page in a column that the schema calls NOT NULL', async () => {
    const { connections: own, close: drop } = await kin(driver, 'pages-null');

    try {
      const change =
        driver === 'mysql'
          ? 'alter table twin_users modify name varchar(255) null'
          : 'alter table twin_users alter column name drop not null';

      await kyselySql.raw(change).execute(own.get<any>());
      await kyselySql.raw('update twin_users set name = null where id = 1').execute(own.get<any>());
      // Where NULL comes first without being asked for.
      const direction = driver === 'mysql' ? 'asc' : 'desc';

      await expect(
        cursorPaginate(databaseOf<KinTables>(own).from('twin_users'), { column: 'name', perPage: 1, direction, encrypter }),
      ).rejects.toThrow('found a value at the end of a page that no cursor can hold, in "name"');
    } finally {
      await drop();
    }
  });

  it('waits for a schema that is not known yet', async () => {
    const fresh = unfresh(connections);

    try {
      const whole = await users()
        .orderBy((u) => u.seen_at, 'asc', { nulls: 'last' })
        .orderBy((u) => u.id)
        .rows();
      const { data, meta } = await read(users(), { column: 'seen_at' });
      const rest = await read(users(), { column: 'seen_at', perPage: 9, cursor: meta.nextCursor });

      expect([...data, ...rest.data]).toEqual(whole);
      expect((await paginate(users())).meta.total).toBe(5);
      await expect(read(users(), { column: 'seen_at', cursor: await made('seen_at,id', [7.5, 'x']) })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    } finally {
      fresh();
    }
  });
});

describe.runIf(drivers.includes('pgsql') || drivers.includes('mysql'))('a cursor whose text a column cannot hold', () => {
  const encrypter = testEncrypter();
  const made = (values: unknown) => encrypter.encrypt(JSON.stringify(values), 'marmeon:cursor:asc:word,id');

  describe.each(drivers.filter((driver) => driver !== 'sqlite'))('on %s', (driver) => {
    let connections: Connections;
    let close: () => Promise<void>;
    const db = () => databaseOf(connections) as any;
    const sets = driver === 'mysql' ? ['latin1', 'ascii', 'utf8mb3'] : ['latin1'];
    const beyond: Record<string, string> = { latin1: '\u4e2d', ascii: '\u00e9', utf8mb3: '\u{1f600}' };

    beforeAll(async () => {
      ({ connections, close } = await freshConnections(driver, {
        managed: false,
        ...(driver === 'pgsql' ? { encoding: 'LATIN1' as const } : {}),
      }));
      for (const set of sets) {
        const column = driver === 'mysql' ? `varchar(20) character set ${set}` : 'text';

        await kyselySql
          .raw(`create table words_${set} (id integer primary key, word ${column} not null)`)
          .execute(connections.get<any>());
        await kyselySql.raw(`insert into words_${set} values (1, 'a'), (2, 'b')`).execute(connections.get<any>());
      }
    });
    afterAll(() => close());

    it.each(sets)('is one that is not of the list, in %s', async (set) => {
      const query = db().from(`words_${set}`);
      const read = async (values: unknown, where = query) =>
        cursorPaginate(where, { column: 'word', perPage: 1, cursor: await made(values), encrypter } as any);

      await expect(read([beyond[set], 1])).rejects.toBeInstanceOf(InvalidCursorError);
      // The same text in the query itself fails as it does without a cursor.
      const chosen = query.where((w: any) => w.word.eq(beyond[set]));
      const failed = expect.not.objectContaining({ name: 'InvalidCursorError' });

      await expect(chosen.rows()).rejects.toThrow();
      await expect(read(['a', 1], chosen)).rejects.toEqual(failed);
      await expect(read([beyond[set], 1], chosen)).rejects.toEqual(failed);
    });
  });
});

const AGAIN =
  'cursorPaginate() found the last row of the page before again: a column it orders by holds its values in another way than the schema says, so the pages would not end. Has the type of a column been changed?';

const KEY = (key: string) =>
  `cursorPaginate() orders by the unique key "${key}" last, but the query does not select it — select it, or name another: { key: 'uuid' }.`;

/** What a column cannot hold (`wrong`), and what is unusual and fine. */
const WRONG: Record<Driver, { cells: Record<string, CursorValue[]>; wrong: Record<string, unknown[]> }> = {
  sqlite: {
    cells: {
      seen_at: ['x', 5, null],
      price: ['1.50', 1.005, 'Infinity', null],
      active: [true, 5],
      ref: ['x'],
      big: ['9223372036854775807'],
    },
    wrong: {
      name: [5],
      price: ['x', '1e5', ''],
      active: ['true'],
      big: ['9223372036854775808', '1.5', ''],
      ref: [5],
      ratio: ['1.5'],
    },
  },
  pgsql: {
    cells: {
      seen_at: [
        '2026-01-01T00:00:00.000001Z',
        '2026-01-01T00:00:00+05:30',
        'infinity',
        '2024-02-29T00:00:00Z',
        '294275-12-31T00:00:00Z',
        '4712-01-01T00:00:00Z BC',
      ],
      born_on: ['2024-02-29', '2000-02-29', 'infinity', '5874897-12-31', '4712-01-01 BC', '0001-02-29 BC'],
      price: ['1.5', 'NaN', '-Infinity'],
      ratio: ['NaN', 1e300],
      big: ['9223372036854775807'],
      active: [false],
    },
    wrong: {
      name: [5, 'a\0', '\ud800'],
      price: ['x', '1e5', '', 5],
      active: ['true', 1],
      age: ['2147483648', 1.5, 'x'],
      big: ['9223372036854775808', '1.5', ''],
      ref: ['x', 5, UUIDS[0]!.slice(1)],
      ratio: ['x', '1.5'],
      seen_at: [
        'x',
        5,
        '',
        '2026-02-30T00:00:00Z',
        '2026-01-01T24:00:00Z',
        '2026-01-01T00:61:00Z',
        '2026-01-01T00:00:00+16:00',
        '294276-12-31T00:00:00Z',
        '4713-01-01T00:00:00Z BC',
        '0000-01-01T00:00:00Z',
        'now',
      ],
      born_on: [
        '1900-02-29',
        '2025-02-29',
        'today',
        '2026-13-01',
        '2026-00-01',
        '0000-01-01',
        '5874898-01-01',
        '4714-01-01 BC',
        '0002-02-29 BC',
      ],
    },
  },
  mysql: {
    cells: {
      seen_at: ['2026-01-01T00:00:00.000001Z', '2024-02-29T00:00:00Z', '0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999999Z'],
      born_on: ['2024-02-29', '2000-02-29', '9999-12-31'],
      price: ['1.5', '-12.25'],
      ratio: [1e300],
      big: ['9223372036854775807'],
      active: [false, 5],
    },
    wrong: {
      name: [5, '\ud800'],
      price: ['x', '1e5', '', 5, '1.005', 'NaN', '9'.repeat(64)],
      active: ['true', 1.5, 4096],
      age: ['2147483648', 1.5, 'x'],
      big: ['9223372036854775808', '1.5', ''],
      ratio: ['NaN', '1.5'],
      seen_at: [
        'x',
        5,
        '',
        '2026-02-30T00:00:00Z',
        '2026-01-01T24:00:00Z',
        '2026-01-01T00:00:00+02:00',
        'infinity',
        '0000-00-00T00:00:00Z',
      ],
      born_on: ['1900-02-29', '2025-02-29', '0000-00-00', '2026-13-01', 'infinity'],
    },
  },
};
