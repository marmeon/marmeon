import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { authors } from './__fixtures__/authors.ts';
import type { TwinTables } from './__fixtures__/twins.ts';
import { coalesce, exists, isCombined, not, readsOn, selecting, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf } from './database.ts';
import { NOT_SENT } from './guard.ts';
import { cursorPaginate, paginate } from './pages.ts';
import { all, many, one } from './relations.ts';
import { combined, select } from './nodes.ts';
import { render } from './render.ts';
import type { Expr } from './types.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

type Row = Record<string, unknown>;
type Operator = 'union' | 'unionAll' | 'intersect' | 'except';
const OPERATORS: readonly Operator[] = ['union', 'unionAll', 'intersect', 'except'];

/** The same numbers in every run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;

  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return Math.floor((state / 2_147_483_648) * below);
  };
}

const plain = (value: unknown) => (value instanceof Uint8Array ? [...value] : value);
/** A row as text, its columns by name: what two rows are the same by. */
const keyOf = (row: Row) =>
  JSON.stringify(
    Object.entries(row)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => [name, plain(value)]),
  );
const bag = (rows: readonly Row[]) => rows.map(keyOf).toSorted();
const once = (rows: readonly Row[]) => [...new Map(rows.map((row) => [keyOf(row), row])).values()];

/** What an operator gives, in JavaScript. */
function put(operator: Operator, left: readonly Row[], right: readonly Row[]): Row[] {
  const other = new Set(right.map(keyOf));

  if (operator === 'unionAll') return [...left, ...right];
  if (operator === 'union') return once([...left, ...right]);

  return once(left).filter((row) => other.has(keyOf(row)) === (operator === 'intersect'));
}

describe.each(drivers)('queries put together, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  const db = readsOn<TwinTables>(() => connections.get());
  /** What a caller without types can write. */
  const untyped = db as any;
  const users = () => db.from('twin_users');
  const posts = () => db.from('twin_posts');

  beforeAll(async () => {
    ({ connections, close } = await authors(driver, 'sets'));
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(query: () => { rows(): Promise<unknown> }, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect((async () => query().rows())()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  const names = () => users().select((u) => ({ id: u.id, text: u.name }));
  const titles = () => posts().select((p) => ({ text: p.title, id: p.id }));

  describe('the operators', () => {
    it('leaves out a soft-deleted row only where each query of the chain does', async () => {
      const gone = (deleted: Date | null) =>
        (connections.get() as any).updateTable('twin_users').set({ deleted_at: deleted }).where('id', '=', 3).execute();
      const live = () => users().where((u) => u.deleted_at.isNull());

      await gone(new Date('2026-10-01T00:00:00Z'));
      try {
        const filtered = await live()
          .where((u) => u.id.gte(3))
          .select((u) => ({ id: u.id }))
          .unionAll((db) =>
            db
              .from({ o: 'twin_users' })
              .where(({ o }) => o.id.lte(3))
              .where(({ o }) => o.deleted_at.isNull())
              .select(({ o }) => ({ id: o.id })),
          )
          .rows();
        const unfiltered = await live()
          .where((u) => u.id.gte(3))
          .select((u) => ({ id: u.id }))
          .unionAll((db) =>
            db
              .from({ o: 'twin_users' })
              .where(({ o }) => o.id.lte(3))
              .select(({ o }) => ({ id: o.id })),
          )
          .rows();

        expect(bag(filtered)).toEqual(bag([{ id: 1 }, { id: 2 }, { id: 4 }]));
        expect(bag(unfiltered)).toEqual(bag([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]));
      } finally {
        await gone(null);
      }
    });

    it('put the rows together, each column by its name', async () => {
      const shared = [
        { id: 1, text: 'a' },
        { id: 2, text: 'b' },
      ];
      const own = [
        { id: 1, text: 'ada' },
        { id: 2, text: 'bob' },
        { id: 3, text: 'cid' },
        { id: 4, text: 'ada' },
      ];
      const few = () => titles().unionAll(() => titles());
      const listed = [...shared, { id: 3, text: 'a' }, { id: 4, text: 'c' }, { id: 5, text: 'b' }];

      expect(
        bag(
          await names()
            .unionAll(() => titles())
            .rows(),
        ),
      ).toEqual(bag([...own, ...listed]));
      expect(bag(await few().rows())).toEqual(bag([...listed, ...listed]));
      expect(
        bag(
          await few()
            .union(() => names())
            .rows(),
        ),
      ).toEqual(bag([...listed, ...own]));
      expect(
        bag(
          await titles()
            .intersect((other) =>
              other
                .from('twin_posts')
                .where((p) => p.id.lt(3))
                .select((p) => ({ id: p.id, text: p.title })),
            )
            .rows(),
        ),
      ).toEqual(bag(shared));
      expect(
        bag(
          await titles()
            .except(() =>
              posts()
                .where((p) => p.id.gt(2))
                .select((p) => ({ id: p.id, text: p.title })),
            )
            .rows(),
        ),
      ).toEqual(bag(shared));
      // The names are in the order of the first query.
      expect(
        Object.keys(
          (
            await titles()
              .union(() => names())
              .rows()
          )[0]!,
        ),
      ).toEqual(['text', 'id']);
    });

    it('take every column that can be read where a query has no select()', async () => {
      const whole = await users()
        .where((u) => u.id.eq(1))
        .unionAll((other) =>
          other
            .from('twin_users')
            .where((u) => u.id.eq(2))
            .select((u) => ({ ...all(u) })),
        )
        .orderBy((r) => r.id)
        .rows();

      expect(whole).toEqual([
        ...(await users()
          .where((u) => u.id.in([1, 2]))
          .orderBy((u) => u.id)
          .rows()),
      ]);
      expect(whole[0]).not.toHaveProperty('token');
      // The same table in another order of its columns.
      const turned = posts().select((p) => ({ views: p.views, title: p.title, user_id: p.user_id, id: p.id }));

      expect(bag(await turned.except((other) => other.from('twin_posts')).rows())).toEqual([]);
      expect(bag(await turned.intersect((other) => other.from('twin_posts')).rows())).toEqual(bag(await posts().rows()));
    });

    it('refuse names that differ, and tell which', async () => {
      const swapped = () => untyped.from('twin_posts').select((p: any) => ({ id: p.id, titel: p.title }));

      await refuses(
        () =>
          untyped
            .from('twin_posts')
            .select((p: any) => ({ id: p.id, title: p.title }))
            .union(swapped),
        `union() puts columns together by their name, and its query does not select "title", and the one before it does not select "titel": select the same names in both, constant(null) where one has no such column. ${NOT_SENT}`,
      );
      // Without a select() it is every column of its table.
      await refuses(
        () => untyped.from('twin_posts').except(() => untyped.from('twin_users')),
        /except\(\) puts columns together by their name/,
      );
      // The third one is told apart from the second.
      await refuses(
        () =>
          untyped
            .from('twin_posts')
            .select((p: any) => ({ id: p.id }))
            .union(() => untyped.from('twin_users').select((u: any) => ({ id: u.id })))
            .intersect(swapped),
        'intersect() puts columns together by their name, and the one before it does not select "titel"',
      );
      // A key whose value is undefined is not selected.
      await refuses(
        () =>
          untyped
            .from('twin_posts')
            .select((p: any) => ({ id: p.id, title: p.title }))
            .unionAll(() => untyped.from('twin_users').select((u: any) => ({ id: u.id, title: undefined }))),
        'unionAll() puts columns together by their name, and its query does not select "title"',
      );
      await refuses(
        () =>
          untyped
            .from('twin_posts')
            .select((p: any) => ({ id: p.id, ID: p.views }))
            .union(() => untyped.from('twin_posts').select((p: any) => ({ id: p.id, ID: p.views }))),
        'The queries of union() select "id" and "ID", which a database takes for one name',
      );
    });

    it('take a query as it stands, and the same one twice', async () => {
      const query = titles();
      const twice = query.unionAll(() => query);

      expect(await twice.rows()).toHaveLength(10);
      expect(await query.rows()).toHaveLength(5);
      expect(await query.except(() => query).rows()).toEqual([]);
      // Further ones do not change those before.
      twice.union(() => names());
      expect(await twice.rows()).toHaveLength(10);
    });
  });

  describe('chains and nestings', () => {
    /** Each kind of column with the value for 0 to 3; on SQLite the same instant and the same UUID in more than one form. */
    const COLUMNS = {
      name: ['a', 'A', 'a ', 'é'],
      active: [true, false, true, false],
      price: ['1.50', '-2.00', '0.00', '99999999.99'],
      wide: ['0.1250', '1.5000', '-2.0000', '9999999999.0001'],
      whole: ['0', '-7', '900719925474099', '12'],
      big: [0, -1, 9007199254740991, 7],
      ratio: [0.1, -2.5, 1e30, 0],
      seen_at: ['2026-10-01T12:00:00.000Z', '2026-10-01T12:00:00.123Z', '1999-12-31T23:59:59.999Z', '2026-01-01T00:00:00.000Z'],
      born_on: ['2000-02-29', '1815-12-10', '1999-12-31', '2026-01-01'],
      ref: [
        '019a0000-0000-7000-8000-0000000000aa',
        '019a0000-0000-7000-8000-0000000000ab',
        '019a0000-0000-7000-8000-0000000000ac',
        '019a0000-0000-7000-8000-0000000000ad',
      ],
      raw: [Buffer.from([1]), Buffer.from([1, 0]), Buffer.from([]), Buffer.from([255])],
    } as const;

    type Column = keyof typeof COLUMNS;
    const kinds = Object.keys(COLUMNS) as Column[];
    let own: Connections;
    let end: () => Promise<void>;
    let stored: Row[];
    const from = () => readsOn<TwinTables>(() => own.get()) as any;

    beforeAll(async () => {
      ({ connections: own, close: end } = await freshConnections(driver));
      const migrations = new URL('./__fixtures__/migrations/', import.meta.url);

      await new Migrator(appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-set-cells-')), own).migrate();
      const random = seeded(3);
      const rows = Array.from({ length: 24 }, (_, index): Row => {
        const k = index % 6 === 5 ? null : random(4);
        const cells = Object.fromEntries(
          kinds.map((kind) => {
            const value = k === null ? null : COLUMNS[kind][k]!;

            if (kind === 'ref' && k !== null && index % 2) return [kind, String(value).toUpperCase()];
            if (kind === 'seen_at' && k !== null)
              return [
                kind,
                driver === 'sqlite' && index % 2
                  ? String(value).replace('T', ' ').replace('Z', '+00:00')
                  : new Date(String(value)),
              ];

            return [kind, kind === 'name' ? (value ?? 'none') : value];
          }),
        );

        return {
          id: index + 1,
          age: k,
          data: k === null ? null : JSON.stringify(['[1]', { a: null }, 1.5, k][k]),
          token: null,
          email: null,
          deleted_at: null,
          ...cells,
        };
      });

      for (const row of rows) await (own.get() as any).insertInto('twin_users').values(row).execute();
      stored = await from()
        .from('twin_users')
        .orderBy((u: any) => u.id)
        .rows();
    });
    afterAll(() => end());

    interface Tree {
      readonly query: any;
      readonly rows: readonly Row[];
      readonly told: string;
    }

    /** By `k`, which says every other column: NULL last, or first going down. */
    const sorted = (rows: readonly Row[], down: boolean) =>
      rows.toSorted((a, b) => {
        const [left, right] = [a.k as number | null, b.k as number | null].map((k) => k ?? 99) as [number, number];

        return down ? right - left : left - right;
      });
    const same = (kind: Column, value: unknown) => (kind === 'ref' && typeof value === 'string' ? value.toLowerCase() : value);

    function leaf(random: (below: number) => number, kind: Column): Tree {
      const [low, high] = [random(24), random(24)].toSorted((a, b) => a - b) as [number, number];
      const distinct = random(4) === 0;
      const limit = !distinct && random(4) === 0 ? 1 + random(5) : undefined;
      const turned = random(2) === 1;
      let query = from()
        .from('twin_users')
        .where((u: any) => u.id.gt(low))
        .where((u: any) => u.id.lte(high + 1));
      let rows = stored.filter(({ id }) => (id as number) > low && (id as number) <= high + 1);

      if (limit !== undefined) {
        query = query.orderBy((u: any) => u.id, 'desc').limit(limit);
        rows = rows.toReversed().slice(0, limit);
      }

      // A column that is never NULL beside one that can be: a database gives the two one type, and that says which it is.
      const firm = random(3) === 0 && kind !== 'name';
      const zero = stored.find(({ age }) => age === 0)!;
      const of = (u: any, name: string) => (firm ? coalesce(u[name], (name === 'age' ? 0 : COLUMNS[kind][0]) as never) : u[name]);

      query = query.select((u: any) => (turned ? { x: of(u, kind), k: of(u, 'age') } : { k: of(u, 'age'), x: of(u, kind) }));
      let read = rows.map((row): Row => {
        const cells = firm && row.age === null ? { ...row, age: 0, [kind]: zero[kind] } : row;

        return { k: cells.age, x: same(kind, cells[kind]) };
      });

      // SQLite and MySQL keep the letter case of a UUID, which distinct() tells apart.
      if (distinct && kind !== 'ref' && kind !== 'seen_at') {
        query = query.distinct();
        read = once(read);
      }

      return { query, rows: read, told: `[${low + 1}..${high + 1}${limit === undefined ? '' : ` limit ${limit}`}]` };
    }

    function tree(random: (below: number) => number, kind: Column, depth: number): Tree {
      let made = depth > 0 && random(3) === 0 ? tree(random, kind, depth - 1) : leaf(random, kind);

      for (let more = 1 + random(4); more > 0; more--) {
        const operator = OPERATORS[random(4)]!;
        const other = depth > 0 && random(3) === 0 ? tree(random, kind, depth - 1) : leaf(random, kind);

        made = {
          query: made.query[operator](() => other.query),
          rows: put(operator, made.rows, other.rows),
          told: `${made.told} ${operator} ${other.told.includes(' ') ? `(${other.told})` : other.told}`,
        };
        if (random(4)) continue;
        const [count, skipped, down] = [random(6), random(3), random(2) === 1];

        made = {
          query: made.query
            .orderBy((r: any) => r.k, down ? 'desc' : 'asc')
            .limit(count)
            .offset(skipped),
          rows: sorted(made.rows, down).slice(skipped, skipped + count),
          told: `(${made.told} limit ${count} offset ${skipped})`,
        };
      }

      return made;
    }

    it.each(kinds)('give from left to right what JavaScript gives, with %s', async (kind) => {
      const random = seeded(kinds.indexOf(kind) + 11);
      let found = 0;

      for (let run = 0; run < 60; run++) {
        const { query, rows, told } = tree(random, kind, 2);
        const given: Row[] = (await query.rows()).map((row: Row) => ({ k: row.k, x: same(kind, row.x) }));

        expect(bag(given), told).toEqual(bag(rows));
        found += given.length;
        // The number of them, and whether there is one, asked of the whole.
        const counted = await from()
          .from({ q: query })
          .select((_: unknown, fn: any) => ({ n: fn.count() }))
          .rows();

        expect(counted, told).toEqual([{ n: rows.length }]);
        // MySQL carries a condition from outside into each of the queries.
        const some = await from()
          .from({ q: query })
          .where(({ q }: any) => q.k.gte(2))
          .select(({ q }: any) => ({ k: q.k, x: q.x }))
          .rows();

        expect(bag(some.map((row: Row) => ({ k: row.k, x: same(kind, row.x) }))), told).toEqual(
          bag(rows.filter(({ k }) => (k as number | null) !== null && (k as number) >= 2)),
        );
      }

      expect(found).toBeGreaterThan(60);
    });

    /** What a query can select under one name, by its class; the values are those of the row it is asked of. */
    const SIDES: Record<string, { of: string; select: (u: any) => unknown }> = {
      ...Object.fromEntries(
        (
          [
            ['integer', 'age'],
            ['a large integer', 'big'],
            ['float', 'ratio'],
            ['decimal', 'price'],
            ['a finer decimal', 'wide'],
            ['a whole decimal', 'whole'],
            ['text', 'name'],
            ['boolean', 'active'],
            ['time', 'seen_at'],
            ['date', 'born_on'],
            ['uuid', 'ref'],
            ['bytes', 'raw'],
            ['json', 'data'],
          ] as const
        ).map(([name, column]) => [name, { of: name.split(' ').at(-1)!, select: (u: any) => u[column] }]),
      ),
      sql: { of: 'sql', select: () => sql`1 + 1` },
      condition: { of: 'boolean', select: (u: any) => u.id.gt(5) },
      null: { of: 'null', select: () => constant(null) },
    };
    const scaleOf = (value: unknown) => String(value).split('.')[1]?.length ?? 0;

    /** What the two become in one column, or `undefined` where they are none. */
    function joinedValues(a: string, b: string, left: unknown[], right: unknown[]): unknown[] | undefined {
      const both = [...left, ...right];

      if (a === b && a === 'decimal') {
        const scale = Math.max(...both.map(scaleOf));

        return both.map((value) =>
          scale ? `${String(value).split('.')[0]}.${(String(value).split('.')[1] ?? '').padEnd(scale, '0')}` : value,
        );
      }

      if (a === b || a === 'null' || b === 'null') return both;
      const kinds = [a, b].toSorted().join();

      return kinds === 'float,integer' ? both : kinds === 'sql,text' ? both.map(String) : undefined;
    }

    const pairs = Object.keys(SIDES).flatMap((a) => Object.keys(SIDES).map((b) => [a, b] as const));

    it.each(pairs)('one column of %s and %s keeps the values of both, or is refused', async (a, b) => {
      const side = (name: string, id: number) => () =>
        from()
          .from('twin_users')
          .where((u: any) => u.id.eq(id))
          .select((u: any) => ({ x: SIDES[name]!.select(u) }));
      const [one, two] = [stored.find(({ age }) => age === 1)!.id as number, stored.find(({ age }) => age === 2)!.id as number];
      const alone = async (name: string, id: number) => ((await side(name, id)().rows()) as Row[]).map(({ x }) => plain(x));
      const values = joinedValues(SIDES[a]!.of, SIDES[b]!.of, await alone(a, one), await alone(b, two));
      const text = (list: readonly unknown[]) => list.map((value) => JSON.stringify(value)).toSorted();

      for (const operator of OPERATORS) {
        const query = side(a, one)()[operator](side(b, two));
        const compares = operator !== 'unionAll';

        if (!values || (compares && [a, b].includes('json'))) {
          await expect(query.rows(), operator).rejects.toThrow(NOT_SENT);
          continue;
        }

        const given = ((await query.rows()) as Row[]).map(({ x }) => plain(x));
        const lower = (value: unknown) =>
          SIDES[a]!.of === 'uuid' || SIDES[b]!.of === 'uuid' ? (value === null ? null : String(value).toLowerCase()) : value;
        const [first, second] = values.map((x): Row[] => [{ x: compares ? lower(x) : x }]);
        const expected = put(operator, first!, second!).map(({ x }) => x);

        expect(text(given), operator).toEqual(text(expected));
      }
    });
  });

  describe('constant()', () => {
    const one = () => users().where((u) => u.id.eq(1));

    it('keeps the values of a query whose one column is constant(null) beside a value of its column', async () => {
      const unnamed = () =>
        db
          .from({ n: 'twin_users' })
          .where(({ n }) => n.id.eq(2))
          .select(() => ({ y: constant(null) }))
          .limit(1)
          .asValue();
      const rows = await one()
        .select((u) => ({ x: u.id }))
        .unionAll(() => one().select(() => ({ x: unnamed() })))
        .rows();

      expect(bag(rows)).toEqual(bag([{ x: 1 }, { x: null }]));
    });

    it('is the value itself in every row, as what it is', async () => {
      const at = new Date('2026-10-01T12:00:00.123Z');
      const row = await users()
        .orderBy((u) => u.id)
        .select(() => ({
          text: constant('é "x"'),
          none: constant(''),
          whole: constant(5),
          large: constant(Number.MAX_SAFE_INTEGER),
          part: constant(1.5),
          huge: constant(1e300),
          yes: constant(true),
          no: constant(false),
          at: constant(at),
          nothing: constant(null),
        }))
        .rows();

      at.setTime(0);
      expect(row).toHaveLength(4);
      expect(row[0]).toEqual({
        text: 'é "x"',
        none: '',
        whole: 5,
        large: Number.MAX_SAFE_INTEGER,
        part: 1.5,
        huge: 1e300,
        yes: true,
        no: false,
        at: '2026-10-01T12:00:00.123Z',
        nothing: null,
      });
      // The same through a query that is read like a table, in a group, distinct, and inside a row.
      const same = { text: 'x', whole: 5, part: 1.5, yes: true, at: '2026-10-01T00:00:00.000Z', nothing: null };
      const given = () => ({
        text: constant('x'),
        whole: constant(5),
        part: constant(1.5),
        yes: constant(true),
        at: constant(new Date('2026-10-01')),
        nothing: constant(null),
      });
      const inner = one().select(given);

      expect(
        await db
          .from({ q: inner })
          .select(({ q }) => ({ text: q.text, whole: q.whole, part: q.part, yes: q.yes, at: q.at, nothing: q.nothing }))
          .rows(),
      ).toEqual([same]);
      expect(await users().distinct().select(given).rows()).toEqual([same]);
      expect(
        await db
          .from({ u: 'twin_users' })
          .where(({ u }) => u.name.eq('ada'))
          .groupBy(({ u }) => u.name)
          .select(({ u }, fn) => ({ n: fn.count(), name: u.name, ...given() }))
          .rows(),
      ).toEqual([{ n: 2, name: 'ada', ...same }]);
      expect(
        await posts()
          .where((p) => p.id.eq(1))
          .select((p) => ({ id: p.id, rows: many(one().select(given)) }))
          .rows(),
      ).toEqual([{ id: 1, rows: [same] }]);
    });

    it('is bound as what the column holds', async () => {
      const uuid = '019A0000-0000-7000-8000-00000000000F';
      const whole = one()
        .select((u) => ({
          id: u.id,
          ref: u.ref,
          day: u.born_on,
          price: u.price,
          ratio: u.ratio,
          at: u.seen_at,
          active: u.active,
          email: u.email,
        }))
        .unionAll((other) =>
          other
            .from('twin_users')
            .where((u) => u.id.eq(2))
            .select(() => ({
              email: constant(null),
              active: constant(false),
              at: constant('2026-10-01T14:00:00+02:00'),
              ratio: constant(2),
              price: constant('7.5'),
              day: constant('2000-02-29'),
              ref: constant(uuid),
              id: constant(9),
            })),
        )
        .orderBy((r) => r.id, 'desc');

      expect(await whole.first()).toEqual({
        id: 9,
        ref: uuid.toLowerCase(),
        day: '2000-02-29',
        price: '7.50',
        ratio: 2,
        at: '2026-10-01T12:00:00.000Z',
        active: false,
        email: null,
      });
      // Beside each other, so that the two are one row.
      const same = one()
        .select((u) => ({ ref: u.ref, at: u.seen_at, price: u.price }))
        .union(() =>
          one().select(() => ({
            ref: constant('019A0000-0000-7000-8000-00000000000A'),
            at: constant(new Date('2026-10-01T12:00:00Z')),
            price: constant('12.5'),
          })),
        );

      expect(await same.rows()).toHaveLength(1);
    });

    it('is refused where it is no value of the column', async () => {
      const beside = (column: string, value: any) => () =>
        untyped
          .from('twin_users')
          .select((u: any) => ({ x: u[column] }))
          .unionAll(() => untyped.from('twin_users').select(() => ({ x: constant(value) })));

      await refuses(
        beside('ref', 'no uuid'),
        `"x" is a constant() in one query of unionAll() that is no value of what the others hold (UUIDs): write it as one. ${NOT_SENT}`,
      );
      await refuses(beside('price', '1.234'), '(decimals with 2 digits after the point)');
      // SQLite keeps fewer digits of a decimal than the others, and only it says so.
      await refuses(
        beside('price', '1.234'),
        driver === 'sqlite' ? `write it as one. SQLite takes at most 15 digits. ${NOT_SENT}` : `write it as one. ${NOT_SENT}`,
      );
      for (const [column, value] of [
        ['age', 1.5],
        ['age', 'x'],
        ['name', 5],
        ['active', 1],
        ['born_on', '2026-02-30'],
        ['seen_at', '2026-01-01T00:00:00'],
        ['raw', 'x'],
      ] as const)
        await refuses(beside(column, value), 'that is no value of what the others hold');
      await refuses(beside('data', '{}'), 'that is no value of what the others hold');
      for (const value of [
        undefined,
        Number.NaN,
        Infinity,
        1n,
        new Date(Number.NaN),
        'a\0',
        '\ud800',
        {},
        [],
        new Uint8Array(1),
        users(),
        untyped,
      ])
        expect(() => constant(value as never), String(typeof value)).toThrow(TypeError);

      for (const [value, why] of [
        [Number.NaN, 'NaN or an infinity, which not every database has'],
        [1n, 'a bigint, which no row gives back: write it in sql`…`'],
        [new Date(Number.NaN), 'an invalid Date'],
        [new Date('+010000-01-01T00:00:00Z'), 'a time outside the years 1 to 9999'],
        [new Date('-000001-01-01T00:00:00Z'), 'a time outside the years 1 to 9999'],
        ['a\0', 'a text with NUL or half a surrogate pair, which not every database takes'],
      ] as const)
        expect(() => constant(value as never), String(value)).toThrow(
          `constant() takes text, a number, true, false, a Date or null, not ${why}.`,
        );
    });

    it('is no way to write a longer text than a union of MySQL keeps', async () => {
      const long = '\u00e9'.repeat(200_000);
      const whole = one()
        .select((u) => ({ text: u.name }))
        .union(() => one().select(() => ({ text: constant(long) })));

      expect((await whole.rows()).map(({ text }) => text.length).toSorted((a, b) => a - b)).toEqual([3, 200_000]);
      expect(
        await posts()
          .where((p) => p.id.eq(1))
          .select(() => ({ rows: many(whole) }))
          .rows()
          .then(([row]) => row!.rows.map(({ text }) => text.length).toSorted((a, b) => a - b)),
      ).toEqual([3, 200_000]);
      expect(
        await db
          .from({ q: one().select(() => ({ text: constant(long) })) })
          .select(({ q }) => ({ text: q.text }))
          .rows(),
      ).toEqual([{ text: long }]);
    });

    it('makes a column of nothing but values, and of NULL in any place', async () => {
      const values = (x: any) => () =>
        untyped
          .from('twin_users')
          .where((u: any) => u.id.eq(1))
          .select(() => ({ x: constant(x) }));
      const xs = async (query: any) => ((await query.rows()) as Row[]).map(({ x }) => x);

      expect(
        await xs(
          values(1)()
            .unionAll(values(1.5))
            .orderBy((r: any) => r.x),
        ),
      ).toEqual([1, 1.5]);
      expect(
        await xs(
          values('a')()
            .union(values('a'))
            .union(values('b'))
            .orderBy((r: any) => r.x),
        ),
      ).toEqual(['a', 'b']);
      expect(await xs(values(null)().union(values(null)))).toEqual([null]);
      for (const x of [7, 1.5, 'a', true, '2026-01-01T00:00:00.000Z']) {
        const value = values(typeof x === 'string' && x.length > 1 ? new Date(x) : x);

        expect(
          await xs(
            values(null)()
              .unionAll(values(null))
              .unionAll(value)
              .orderBy((r: any) => r.x),
          ),
        ).toEqual([x, null, null]);
        expect(
          await xs(
            value()
              .unionAll(() => values(null)().unionAll(values(null)))
              .orderBy((r: any) => r.x),
          ),
        ).toEqual([x, null, null]);
        expect(
          await xs(
            value()
              .unionAll(() => values(null)().limit(1))
              .orderBy((r: any) => r.x),
          ),
        ).toEqual([x, null]);
      }
    });

    it('is a value beside a column, and is written as one', async () => {
      expect(
        await users()
          .where((u) => u.name.eq(constant('bob')))
          .select((u) => ({ id: u.id }))
          .rows(),
      ).toEqual([{ id: 2 }]);
      expect(
        await users()
          .where((u) => u.active.eq(constant(true)))
          .select((u) => ({ id: u.id }))
          .orderBy((u) => u.id)
          .rows(),
      ).toEqual([{ id: 1 }, { id: 4 }]);
      await refuses(
        () => untyped.from('twin_users').where((u: any) => u.name.eq(constant(null))),
        'constant() is NULL, which is compared with nothing',
      );
      await refuses(
        () =>
          untyped
            .from({ u: 'twin_users' })
            .groupBy(() => constant(true))
            .select((_: unknown, fn: any) => ({ n: fn.count() })),
        'groupBy() takes a column',
      );
      const root = databaseOf(connections) as any;

      await expect(
        root
          .update('twin_users')
          .set(() => ({ price: constant('1.234') }))
          .all()
          .run(),
      ).rejects.toThrow('more than 2 digits after the point');
      await expect(
        root
          .update('twin_users')
          .set(() => ({ name: constant(null) }))
          .all()
          .run(),
      ).rejects.toThrow('cannot be null');
      // A condition that names no row is none, also as a value.
      await expect(
        root
          .deleteFrom('twin_users')
          .where(() => constant(true))
          .run(),
      ).rejects.toThrow('may hold for every row');
      await expect(
        root
          .deleteFrom('twin_users')
          .where(() => not(constant(false) as never))
          .run(),
      ).rejects.toThrow('may hold for every row');
      expect(
        await root
          .deleteFrom('twin_users')
          .where(() => constant(false))
          .run(),
      ).toBe(0);
    });
  });

  describe('the kinds of a column', () => {
    it('takes NULL for no value of a column that is never NULL, also when it is counted', async () => {
      const root = databaseOf(connections);
      const ids = () => users().select((u) => ({ x: u.id }));
      const unknown = () =>
        users()
          .where((u) => u.id.eq(3))
          .select((u) => ({ x: u.age }));
      const count = ids()
        .rows()
        .then((rows) => rows.length);

      expect(await unknown().rows()).toEqual([{ x: null }]);
      for (const [query, found] of [
        [ids().intersect(unknown), 0],
        [ids().except(unknown), await count],
        [unknown().intersect(ids as never), 0],
        [unknown().except(ids as never), 1],
        [ids().except(unknown).unionAll(unknown), (await count) + 1],
        [
          ids()
            .union(() => ids())
            .intersect(unknown),
          0,
        ],
      ] as const) {
        expect(await query.rows()).toHaveLength(found);
        expect(
          await root
            .from({ q: query as any })
            .select(({ q }: any) => ({ x: q.x }))
            .rows(),
        ).toHaveLength(found);
        expect((await paginate(query as any)).meta.total).toBe(found);
      }
    });

    it('finds a UUID whatever its letter case, where rows are compared', async () => {
      const uuid = '019a0000-0000-7000-8000-0000000000ab';
      const refs = (id: number) => () =>
        users()
          .where((u) => u.id.eq(id))
          .select((u) => ({ ref: u.ref }));

      await databaseOf(connections).run(
        sql`insert into twin_users (id, name, ref) values (91, 'x', ${uuid}), (92, 'y', ${uuid.toUpperCase()})`,
      );
      try {
        expect(await refs(91)().union(refs(92)).rows()).toEqual([{ ref: uuid }]);
        expect(await refs(92)().intersect(refs(91)).rows()).toEqual([{ ref: uuid }]);
        expect(await refs(92)().except(refs(91)).rows()).toEqual([]);
        expect(await refs(91)().unionAll(refs(92)).rows()).toEqual([
          { ref: uuid },
          { ref: driver === 'pgsql' ? uuid : uuid.toUpperCase() },
        ]);
      } finally {
        await databaseOf(connections).run(sql`delete from twin_users where id in (91, 92)`);
      }
    });

    it('name both queries where they are none of one kind', async () => {
      const select = (table: string, of: (row: any) => unknown) => () =>
        untyped.from(table).select((row: any) => ({ x: of(row) }));

      await refuses(
        () => select('twin_users', (u) => u.name)().union(select('twin_posts', (p) => p.views)),
        `"x" holds text in one query of union() (twin_users.name) and whole numbers in another (twin_posts.views): give what is of one kind the same name. ${NOT_SENT}`,
      );
      // The third is judged beside what the first two are.
      await refuses(
        () =>
          select('twin_users', (u) => u.age)()
            .unionAll(select('twin_users', (u) => u.ratio))
            .unionAll(select('twin_users', (u) => u.active)),
        '"x" holds whole numbers in one query of unionAll() (twin_users.age) and true/false values in another (twin_users.active)',
      );
      await refuses(
        () => select('twin_users', (u) => u.age)().unionAll(select('twin_users', () => sql`1.5`)),
        `"x" comes from SQL of your own in one query of unionAll() and holds whole numbers in another (twin_users.age). Nobody knows the type of what your SQL gives, and a database that takes it for another one changes the values of both without a word: write the column in sql\`…\` with the same cast in every query, or compute it from the rows that from() reads. ${NOT_SENT}`,
      );
      await refuses(
        () =>
          select('twin_users', (u) => u.data)()
            .unionAll(select('twin_users', (u) => u.data))
            .union(select('twin_users', (u) => u.data)),
        `union() compares every column of its queries, and twin_users.data holds JSON, which the databases compare differently: leave the column out, or put the rows together with unionAll(). ${NOT_SENT}`,
      );
      await refuses(
        () => select('twin_users', () => many(posts()))().unionAll(select('twin_users', () => many(posts()))),
        `"x" holds the rows of a relation (many()), which cannot be a column of unionAll(): leave them out, and load them for the rows it gives. ${NOT_SENT}`,
      );
    });

    it('add up, count and compute as they do in one query', async () => {
      const sums = db
        .from({ p: 'twin_posts' })
        .groupBy(({ p }) => p.title)
        .select(({ p }, fn) => ({ of: p.title, n: fn.sum(p.views) }))
        .unionAll((other) =>
          other
            .from({ u: 'twin_users' })
            .groupBy(({ u }) => u.name)
            .select(({ u }, fn) => ({ of: u.name, n: fn.count() })),
        )
        .unionAll((other) =>
          other
            .from('twin_users')
            .where((u) => u.id.eq(1))
            .select((u) => ({ of: u.name, n: u.age })),
        )
        .orderBy((r) => r.of)
        .orderBy((r) => r.n);

      expect(await sums.rows()).toEqual([
        { of: 'a', n: 10 },
        { of: 'ada', n: 2 },
        { of: 'ada', n: 36 },
        { of: 'b', n: 4 },
        { of: 'bob', n: 1 },
        { of: 'c', n: 5 },
        { of: 'cid', n: 1 },
      ]);
      const prices = db
        .from({ u: 'twin_users' })
        .select(({ u }, fn) => ({ n: fn.sum(u.price) }))
        .union((other) => other.from({ u: 'twin_users' }).select(({ u }, fn) => ({ n: fn.max(u.price) })))
        .orderBy((r) => r.n);

      expect(await prices.rows()).toEqual([{ n: '9.35' }, { n: '12.50' }]);
      // What a group is of, in another form than the group.
      const grouped = db
        .from({ u: 'twin_users' })
        .where(({ u }) => u.age.isNotNull())
        .groupBy(({ u }) => u.age)
        .select(({ u }) => ({ n: u.age }))
        .unionAll((other) =>
          other
            .from('twin_users')
            .where((u) => u.id.lt(3))
            .select((u) => ({ n: u.ratio })),
        )
        .orderBy((r) => r.n);

      expect(await grouped.rows()).toEqual([{ n: -0.5 }, { n: 0 }, { n: 1.5 }, { n: 36 }]);
    });
  });

  describe('the order and the limit', () => {
    const mixed = () => names().unionAll(() => titles());

    it('are those of the whole after it, and of one query before it', async () => {
      const newest = (count: number) => () =>
        posts()
          .orderBy((p) => p.id, 'desc')
          .limit(count)
          .select((p) => ({ id: p.id, text: p.title }));

      expect(
        await mixed()
          .orderBy((r) => r.text)
          .orderBy((r) => r.id, 'desc')
          .limit(3)
          .offset(1)
          .rows(),
      ).toEqual([
        { id: 1, text: 'a' },
        { id: 4, text: 'ada' },
        { id: 1, text: 'ada' },
      ]);
      expect(
        await newest(1)()
          .unionAll(newest(2))
          .orderBy((r) => r.id)
          .rows(),
      ).toEqual([
        { id: 4, text: 'c' },
        { id: 5, text: 'b' },
        { id: 5, text: 'b' },
      ]);
      // A whole with a limit is the first query of the next one.
      expect(
        await mixed()
          .orderBy((r) => r.id)
          .orderBy((r) => r.text)
          .limit(1)
          .unionAll(newest(1))
          .orderBy((r) => r.id)
          .rows(),
      ).toEqual([
        { id: 1, text: 'a' },
        { id: 5, text: 'b' },
      ]);
      expect(
        await mixed()
          .orderBy((r) => r.text, 'desc')
          .first(),
      ).toEqual({ id: 3, text: 'cid' });
      expect(await mixed().limit(0).rows()).toEqual([]);
      expect(await mixed().first()).toBeDefined();
    });

    it('place NULL, and sort by what is computed from the columns', async () => {
      const ages = () =>
        users()
          .where((u) => u.id.in([2, 3]))
          .select((u) => ({ age: u.age }))
          .union(() =>
            users()
              .where((u) => u.id.eq(1))
              .select((u) => ({ age: u.age })),
          );

      expect(
        (
          await ages()
            .orderBy((r) => r.age)
            .rows()
        ).map(({ age }) => age),
      ).toEqual([0, 36, null]);
      expect(
        (
          await ages()
            .orderBy((r) => r.age, 'desc')
            .rows()
        ).map(({ age }) => age),
      ).toEqual([null, 36, 0]);
      expect(
        (
          await ages()
            .orderBy((r) => r.age, 'desc', { nulls: 'last' })
            .rows()
        ).map(({ age }) => age),
      ).toEqual([36, 0, null]);
      expect(
        (
          await ages()
            .orderBy((r) => r.age.eq(36), 'desc', { nulls: 'last' })
            .rows()
        ).map(({ age }) => age),
      ).toEqual([36, 0, null]);
      // By a query that puts others together itself, for each row of the whole.
      const posted = (id: any) =>
        posts()
          .where((p) => p.user_id.eq(id))
          .select((p) => ({ n: p.views }))
          .unionAll(() =>
            posts()
              .where((p) => p.id.eq(id))
              .select((p) => ({ n: p.views })),
          );

      expect(
        await names()
          .union(() => names())
          .orderBy((r) =>
            posted(r.id)
              .orderBy((p) => p.n, 'desc')
              .limit(1)
              .asValue(),
          )
          .orderBy((r) => r.id)
          .rows()
          .then((rows) => rows.map(({ id }) => id)),
      ).toEqual([3, 2, 4, 1]);
    });

    it('are refused where they would be lost, or name no column', async () => {
      await refuses(
        () =>
          posts()
            .orderBy((p) => p.id)
            .select((p) => ({ id: p.id }))
            .union(() => posts().select((p) => ({ id: p.id }))),
        `union() puts rows together in no order, so the orderBy() of the query before it would be lost without a limit() or an offset(): order the whole after union(). ${NOT_SENT}`,
      );
      await refuses(
        () =>
          posts()
            .select((p) => ({ id: p.id }))
            .except(() =>
              posts()
                .orderBy((p) => p.id)
                .select((p) => ({ id: p.id })),
            ),
        'so the orderBy() of its query would be lost without a limit() or an offset(): order the whole after except()',
      );
      await refuses(
        () => (mixed() as any).orderBy((r: any) => r.titel),
        `The queries of unionAll() select no column "titel". ${NOT_SENT}`,
      );
      await refuses(() => (mixed() as any).orderBy((r: any) => r.Text), 'Did you mean "text"?');
      await refuses(
        () => (mixed() as any).orderBy((_: unknown, fn: any) => fn.count()),
        'A query without groupBy() is aggregated',
      );
      await refuses(() => (mixed() as any).distinct(), 'distinct() is no part of queries put together');
    });

    it('page through the whole, by number and by cursor', async () => {
      const encrypter = testEncrypter();
      const events = () =>
        users()
          .select((u) => ({ id: u.id, at: u.seen_at, price: u.price, on: u.active }))
          .unionAll((other) =>
            other
              .from('twin_posts')
              .select((p) => ({ id: p.id, at: constant(null), price: constant('1.5'), on: constant(true) })),
          )
          .except(() =>
            users()
              .where((u) => u.id.eq(3))
              .select((u) => ({ id: u.id, at: u.seen_at, price: u.price, on: u.active })),
          );
      const whole = await events().rows();

      expect(whole).toHaveLength(8);
      const first = await paginate(
        events()
          .orderBy((r) => r.at)
          .orderBy((r) => r.id),
        { page: 2, perPage: 3 },
      );

      expect(first.meta).toMatchObject({ total: 8, lastPage: 3 });
      expect(first.data).toHaveLength(3);
      for (const column of ['at', 'price', 'on', 'id'] as const)
        for (const direction of ['asc', 'desc'] as const) {
          const own = () =>
            users()
              .select((u) => ({ id: u.id, at: u.seen_at, price: u.price, on: u.active }))
              .union(() =>
                users()
                  .where((u) => u.id.gt(1))
                  .select((u) => ({ id: u.id, at: u.seen_at, price: u.price, on: u.active })),
              );
          const found: Row[] = [];
          let cursor: string | undefined;

          do {
            const page = await cursorPaginate(own(), { column, direction, perPage: 1, encrypter, ...(cursor && { cursor }) });

            found.push(...page.data);
            cursor = page.meta.nextCursor ?? undefined;
          } while (cursor);

          const sorted = own()
            .orderBy((r) => r[column], direction, { nulls: 'last' })
            .orderBy((r) => r.id, direction);

          expect(found, `${column} ${direction}`).toEqual(await sorted.rows());
        }

      // The ids are those of two tables, so none is a key: with a border between the same two it says so.
      const twice = () =>
        users()
          .select((u) => ({ id: u.id, name: u.name }))
          .unionAll(() => posts().select((p) => ({ id: p.id, name: p.title })));

      await expect(cursorPaginate(twice(), { column: 'id', perPage: 1, encrypter })).rejects.toThrow(
        'that are equal in all it orders by',
      );
      await expect(cursorPaginate(twice().limit(5), { column: 'id', perPage: 1, encrypter })).rejects.toThrow(
        'and this query has a limit',
      );
      await expect(paginate(twice().offset(5))).rejects.toThrow('and this query has an offset');
      // A limit of one query is a part of it.
      expect(
        (
          await paginate(
            names().unionAll(() =>
              posts()
                .orderBy((p) => p.id)
                .limit(2)
                .select((p) => ({ id: p.id, text: p.title })),
            ),
          )
        ).meta.total,
      ).toBe(6);
      await expect(
        cursorPaginate(
          users()
            .select((u) => ({ id: u.id, x: sql<string>`'a'` }))
            .unionAll(() => users().select((u) => ({ id: u.id, x: u.name }))) as any,
          { column: 'x', encrypter } as never,
        ),
      ).rejects.toThrow('SQL of your own has a part in it');
      const mine = (x: any) => () => untyped.from('twin_users').select((u: any) => ({ id: u.id, x: x(u) }));
      const made = () => sql<string>`'a'`;
      const xs = (of: any) => () => untyped.from('twin_users').select((u: any) => ({ x: of(u) }));
      const last = () =>
        xs((u: any) => u.name)()
          .unionAll(xs(made))
          .limit(1);
      const outer = (x: () => unknown) => untyped.from('twin_posts').select((p: any) => ({ id: p.id, x: x() }));
      // Whichever query it stands in, and however deep.
      const queries = [
        mine((u: any) => u.name)().unionAll(mine(made)),
        mine((u: any) => u.name)().union(() =>
          untyped.from({ q: mine((u: any) => u.name)().unionAll(mine(made)) }).select(({ q }: any) => ({ id: q.id, x: q.x })),
        ),
        outer(() => last().asValue()),
        outer(() =>
          untyped
            .from({ q: last() })
            .select(({ q }: any) => ({ x: q.x }))
            .limit(1)
            .asValue(),
        ),
      ];

      for (const query of queries)
        await expect(cursorPaginate(query, { column: 'x', encrypter } as never)).rejects.toThrow(
          'SQL of your own has a part in it',
        );
    });
  });

  describe('inside another query', () => {
    /** The titles of the posts of a user, and the name of the user. */
    const about = (u: { id: Expr<number>; name: Expr<string> }) =>
      db
        .from({ i: 'twin_posts' })
        .where(({ i }) => i.user_id.eq(u.id))
        .select(({ i }) => ({ text: i.title }))
        .union((other) =>
          other
            .from({ o: 'twin_users' })
            .where(({ o }) => o.id.eq(u.id))
            .select(() => ({ text: u.name })),
        );
    const TEXTS = [['a', 'ada', 'b'], ['a', 'bob'], ['cid'], ['ada']];

    it('names the row outside in each of them', async () => {
      const read = await users()
        .orderBy((u) => u.id)
        .select((u) => ({
          id: u.id,
          texts: many(about(u).orderBy((r) => r.text)),
          bare: many(about(u)),
          last: one(about(u).orderBy((r) => r.text, 'desc')),
          first: about(u)
            .orderBy((r) => r.text)
            .limit(1)
            .asValue(),
          b: exists(about(u).intersect((other) => other.from({ o: 'twin_posts' }).select(({ o }) => ({ text: o.title })))),
        }))
        .rows();

      expect(read.map(({ texts }) => texts.map(({ text }) => text))).toEqual(TEXTS);
      expect(read.map(({ bare }) => bare.map(({ text }) => text).toSorted())).toEqual(TEXTS);
      expect(read.map(({ last }) => last?.text)).toEqual(TEXTS.map((list) => list.at(-1)));
      expect(read.map(({ first }) => first)).toEqual(TEXTS.map((list) => list[0]));
      expect(read.map(({ b }) => b)).toEqual([true, true, false, false]);
      // Two levels down.
      const deep = users()
        .where((u) =>
          exists(
            posts().where((p) =>
              p.title.in(
                db
                  .from({ q: 'twin_posts' })
                  .where(({ q }) => q.user_id.eq(u.id))
                  .where(({ q }) => q.id.eq(p.id))
                  .select(({ q }) => ({ t: q.title }))
                  .except(() =>
                    db
                      .from({ q: 'twin_posts' })
                      .where(({ q }) => q.title.eq(u.name))
                      .select(({ q }) => ({ t: q.title })),
                  ),
              ),
            ),
          ),
        )
        .orderBy((u) => u.id)
        .select((u) => ({ id: u.id }));

      expect(await deep.rows()).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('is read like a table, joined, and looked in', async () => {
      const both = names().unionAll(() => titles());

      expect(
        await db
          .from({ u: 'twin_users' })
          .leftJoin({ q: both }, ({ u, q }) => q.id.eq(u.id))
          .groupBy(({ u }) => u.id)
          .orderBy(({ u }) => u.id)
          .select(({ u }, fn) => ({ id: u.id, n: fn.count() }))
          .rows(),
      ).toEqual([1, 2, 3, 4].map((id) => ({ id, n: 2 })));
      const idsOf = async (query: any) =>
        (
          (await query
            .orderBy((u: any) => u.id)
            .select((u: any) => ({ id: u.id }))
            .rows()) as Row[]
        ).map(({ id }) => id);
      const ids = posts()
        .where((p) => p.id.eq(1))
        .select((p) => ({ x: p.id }))
        .union(() =>
          posts()
            .where((p) => p.id.eq(4))
            .select((p) => ({ x: p.id })),
        );

      expect(await idsOf(users().where((u) => u.id.in(ids)))).toEqual([1, 4]);
      expect(await idsOf(users().where((u) => u.id.in(ids.orderBy((r) => r.x).limit(1))))).toEqual([1]);
      const other = (id: number) => db.from({ o: 'twin_users' }).where(({ o }) => o.id.eq(id));
      const times = other(1)
        .select(({ o }) => ({ x: o.seen_at }))
        .union(() => other(2).select(({ o }) => ({ x: o.seen_at })));

      expect(await idsOf(users().where((u) => u.seen_at.in(times)))).toEqual([1, 2]);
      const refs = other(1)
        .select(({ o }) => ({ x: o.ref }))
        .unionAll(() => other(2).select(() => ({ x: constant(null) })));

      expect(await idsOf(users().where((u) => u.ref.in(refs)))).toEqual([1]);
      await refuses(
        () => untyped.from('twin_users').where((u: any) => u.id.in(titles().union(() => titles()))),
        'A query used as a value selects exactly one column.',
      );
      expect(
        (await (databaseOf(connections) as any).first(sql`select q.x from ${ids.orderBy((r) => r.x).limit(1)} as q`)).x,
      ).toBe(1);
    });
  });

  // MySQL merges a query inside another into it, and then gets these wrong.
  describe('a query that is read like a table', () => {
    const ids = async (query: { rows(): Promise<unknown> }) => ((await query.rows()) as { id: number }[]).map(({ id }) => id);

    it('gives NULL for a constant() where the join finds nothing', async () => {
      const joined = () =>
        db.from({ u: 'twin_users' }).leftJoin(
          {
            g: db
              .from({ p: 'twin_posts' })
              .where(({ p }) => p.id.eq(1))
              .select(({ p }) => ({ user_id: p.user_id, role: constant('admin') })),
          },
          ({ g, u }) => g.user_id.eq(u.id),
        );
      const admins = joined()
        .where(({ g }) => g.role.eq('admin'))
        .select(({ u }) => ({ id: u.id }));
      const others = joined()
        .where(({ g }) => g.role.isNull())
        .orderBy(({ u }) => u.id)
        .select(({ u }) => ({ id: u.id }));

      expect(await ids(admins)).toEqual([1]);
      expect(await ids(others)).toEqual([2, 3, 4]);
    });

    it.each(['except', 'intersect'] as const)(
      'keeps the row of a query of one row that %s() is asked about',
      async (operator) => {
        const one = () =>
          db
            .from({ a: 'twin_users' })
            .where(({ a }) => a.id.eq(1))
            .select(({ a }) => ({ x: a.id }));
        const other = () =>
          db
            .from({ b: 'twin_users' })
            .where(({ b }) => (operator === 'except' ? b.id.gt(100) : b.id.gt(0)))
            .select(({ b }) => ({ x: b.id }));
        const without = users()
          .where((u) =>
            not(
              exists(
                db
                  .from({ q: one()[operator](other) })
                  .where(({ q }) => q.x.eq(u.id))
                  .select(({ q }) => ({ x: q.x })),
              ),
            ),
          )
          .orderBy((u) => u.id)
          .select((u) => ({ id: u.id }));

        expect(await ids(without)).toEqual([2, 3, 4]);
      },
    );
  });

  describe('secret columns', () => {
    const tokens = (u: any) => ({ id: u.id, x: u.token.reveal() });
    const ask = () =>
      untyped
        .from('twin_users')
        .where((u: any) => u.id.eq(1))
        .select(tokens);
    const emails = () =>
      untyped
        .from('twin_users')
        .where((u: any) => u.id.eq(2))
        .select((u: any) => ({ id: u.id, x: u.name }));
    const WHY = 'union(), intersect() and except() compare every column of their queries.';

    it('are compared by no operator, wherever they stand and whichever query asks', async () => {
      const hidden: [string, () => any][] = [
        ['revealed', ask],
        ['in SQL', () => untyped.from('twin_users').select((u: any) => ({ id: u.id, x: sql`concat(${u.token.reveal()}, 'x')` }))],
        ['read like a table', () => untyped.from({ q: ask() }).select(({ q }: any) => ({ id: q.id, x: q.x.reveal() }))],
        [
          'as a value',
          () =>
            untyped.from('twin_posts').select((p: any) => ({
              id: p.id,
              x: untyped
                .from('twin_users')
                .select((u: any) => ({ t: u.token.reveal() }))
                .limit(1)
                .asValue(),
            })),
        ],
        ['put together', () => ask().unionAll(emails)],
        [
          'a limited whole',
          () =>
            ask()
              .unionAll(emails)
              .orderBy((r: any) => r.id)
              .limit(5),
        ],
      ];

      for (const [what, query] of hidden)
        for (const operator of ['union', 'intersect', 'except'] as const) {
          await refuses(() => emails()[operator](query), WHY).catch((error: Error) =>
            Promise.reject(new Error(`${what}, ${operator}`, { cause: error })),
          );
          await refuses(() => query()[operator](emails), WHY);
          // Also in front of a unionAll() that something compared follows.
          await refuses(() => emails().unionAll(query)[operator](emails), WHY);
          await refuses(
            () =>
              untyped
                .from({ o: 'twin_posts' })
                .where(() => exists(query()[operator](emails)))
                .select(({ o }: any) => ({ id: o.id })),
            WHY,
          );
        }

      await refuses(
        () =>
          untyped
            .from('twin_users')
            .select((u: any) => ({ x: u.token }))
            .unionAll(() => untyped.from('twin_users').select((u: any) => ({ x: u.name }))),
        'twin_users.token is a secret column',
      );
      // An answer about one, and an aggregate of rows that one chose.
      const chosen = () =>
        untyped
          .from({ u: 'twin_users' })
          .where(({ u }: any) => u.token.reveal().eq('kept'))
          .select((_: unknown, fn: any) => ({ x: fn.count() }));

      await refuses(
        () => chosen().union(() => untyped.from({ u: 'twin_users' }).select((_: unknown, fn: any) => ({ x: fn.count() }))),
        'an aggregate of rows that a reveal() chose or gave',
      );
      const joined = () =>
        untyped
          .from({ p: 'twin_posts' })
          .leftJoin({ u: 'twin_users' }, ({ p, u }: any) => u.token.reveal().eq(p.title))
          .select(({ p, u }: any) => ({ id: p.id, x: u.name }));

      await refuses(
        () => emails().except(joined),
        'an aggregate of rows that a reveal() chose or gave, or what the on of an outer join with reveal() decides',
      );
      expect(
        await chosen()
          .unionAll(() => untyped.from({ u: 'twin_users' }).select((_: unknown, fn: any) => ({ x: fn.count() })))
          .rows(),
      ).toHaveLength(2);
    });

    it('stay secret after unionAll(), by whichever query has them', async () => {
      for (const whole of [
        () => ask().unionAll(emails),
        () => emails().unionAll(ask),
        () => emails().unionAll(emails).unionAll(ask),
      ]) {
        const values = ((await whole().rows()) as Row[]).map(({ x }) => x);

        expect(new Set(values)).toEqual(new Set(['kept', 'bob']));
        const { tables, askedSecret, secrets } = render(selecting(whole(), 'test'), connections.metadata());

        expect({ tables, askedSecret, secrets: [...secrets] }).toEqual({
          tables: ['twin_users'],
          askedSecret: true,
          secrets: ['x'],
        });
        await refuses(
          () => whole().orderBy((r: any) => r.x),
          '[marmeon:D9] "x" of unionAll() is a secret column, and this query sorts by it',
        );
        await refuses(() => whole().orderBy((r: any) => r.x.reveal()), 'this query sorts by it');
        await refuses(
          () => untyped.from({ q: whole() }).select(({ q }: any) => ({ x: q.x })),
          'q.x is a secret column, and this query selects it without asking',
        );
        expect(
          await untyped
            .from({ q: whole() })
            .select(({ q }: any) => ({ x: q.x.reveal() }))
            .rows(),
        ).toHaveLength(values.length);
        await refuses(
          () => untyped.from('twin_posts').select(() => ({ r: many(whole()) })),
          'a relation, as related(), many() and one() give it, never holds a secret',
        );
        await expect(cursorPaginate(whole(), { column: 'x', encrypter: testEncrypter() } as never)).rejects.toThrow(
          'this query sorts by it',
        );
      }
    });

    it('refuse an answer about a secret however deep the query that gives it stands', async () => {
      const token = 'ab'.repeat(32);
      const answer = () => untyped.from('twin_users').select((u: any) => ({ x: u.token.equalsHash(token) }));
      const nested: [string, () => any][] = [
        [
          'to the right',
          () =>
            untyped
              .from('twin_users')
              .select(() => ({ x: constant(true) }))
              .unionAll(answer),
        ],
        ['with a limit', () => answer().unionAll(answer).limit(5)],
        [
          'ordered and limited',
          () =>
            answer()
              .unionAll(answer)
              .orderBy((r: any) => r.x)
              .limit(5),
        ],
      ];

      for (const [what, query] of nested)
        for (const operator of ['union', 'intersect', 'except'] as const) {
          const yes = () => untyped.from('twin_users').select(() => ({ x: constant(true) }));

          await refuses(() => yes()[operator](query), 'union(), intersect() and except() compare every column').catch(
            (error: Error) => Promise.reject(new Error(`${what}, ${operator}`, { cause: error })),
          );
          await refuses(() => query()[operator](yes), 'union(), intersect() and except() compare every column');
          await refuses(() => yes().unionAll(query)[operator](yes), 'union(), intersect() and except() compare every column');
        }
    });

    it('choose the rows of one query, as in any other', async () => {
      const token = 'ab'.repeat(32);
      const held = () =>
        untyped
          .from('twin_users')
          .where((u: any) => u.token.equalsHash(token))
          .select((u: any) => ({ id: u.id, x: u.name }));

      expect(await emails().union(held).rows()).toEqual([{ id: 2, x: 'bob' }]);
      // Its answer is one of the columns only where nothing is compared, and a plain condition after that.
      const answer = () => untyped.from('twin_users').select((u: any) => ({ x: u.token.equalsHash(token) }));

      expect(
        await answer()
          .unionAll(answer)
          .orderBy((r: any) => r.x)
          .limit(1)
          .rows(),
      ).toEqual([{ x: false }]);
      await refuses(() => answer().union(answer), 'union(), intersect() and except() compare every column of their queries');
      expect(
        await emails()
          .union(() =>
            untyped
              .from('twin_users')
              .where((u: any) => u.token.reveal().eq('kept'))
              .select((u: any) => ({ id: u.id, x: u.name })),
          )
          .orderBy((r: any) => r.id)
          .rows(),
      ).toEqual([
        { id: 1, x: 'ada' },
        { id: 2, x: 'bob' },
      ]);
    });
  });

  describe('what the other query may be', () => {
    it('makes a query that can be told from one over a table', () => {
      const own = () => untyped.from('twin_users').select((u: any) => ({ id: u.id }));
      const whole = own().unionAll(own);

      for (const query of [whole, whole.orderBy((r: any) => r.id), whole.limit(1), whole.union(own)])
        expect(isCombined(query)).toBe(true);
      for (const query of [own(), untyped.from('twin_users'), untyped.from({ q: whole }).select(({ q }: any) => ({ id: q.id }))])
        expect(isCombined(query)).toBe(false);
    });

    it('is told for everything that is none', async () => {
      const own = () => untyped.from('twin_users').select((u: any) => ({ id: u.id }));
      const kysely = connections.get() as any;

      await refuses(
        () => own().union(own()),
        "union() takes a function that gives the other query, union((db) => db.from('users')), not the query itself.",
      );
      await refuses(() => own().union(), 'not undefined');
      await refuses(() => own().union(() => undefined), 'The function of union() gives the other query: it returned undefined.');
      await refuses(() => own().union(async () => ({})), 'The function of union() is async, or runs its query');
      await refuses(() => own().union(() => kysely.selectFrom('twin_users').select('id')), 'The two builders do not mix');
      await refuses(() => own().union((other: any) => other), 'cannot be used as a value of a query');
      await refuses(
        () => own().union((other: any) => other.from({ u: 'twin_users' })),
        'union() takes a query that knows what it selects: call select() first.',
      );
      await refuses(
        () => own().union(() => (databaseOf(connections) as any).deleteFrom('twin_users')),
        'An insert, update or delete cannot be a part of another query',
      );
      // It names no source of the query before it.
      let outside: any;

      await refuses(
        () =>
          untyped
            .from('twin_users')
            .where((u: any) => (outside = u).id.gt(0))
            .select((u: any) => ({ id: u.id }))
            .union(() =>
              untyped
                .from('twin_posts')
                .where((p: any) => p.user_id.eq(outside.id))
                .select((p: any) => ({ id: p.id })),
            ),
        'The column "twin_users.id" belongs to a source that is not part of this query',
      );
      // It only reads.
      let given: any;

      await own()
        .union((other: any) => ((given = other), own()))
        .rows();
      expect(given.insertInto).toBeUndefined();
    });

    it('runs where the query before it does', async () => {
      const { connections: elsewhere, close: end } = await freshConnections(driver);

      try {
        const foreign = readsOn<TwinTables>(() => elsewhere.get()) as any;

        await refuses(
          () =>
            untyped
              .from('twin_users')
              .select((u: any) => ({ id: u.id }))
              .union(() => foreign.from('twin_users').select((u: any) => ({ id: u.id }))),
          'A query built on another connection',
        );
        await refuses(
          () => untyped.from('twin_users').unionAll(() => foreign.from('twin_users')),
          'A query built on another connection',
        );
        // Before this connection is asked for a table it does not have.
        await refuses(
          () => untyped.from('twin_users').unionAll(() => foreign.from('other_users')),
          'A query built on another connection',
        );
      } finally {
        await end();
      }

      const seen = await connections.transaction(async () => {
        const inside = databaseOf(connections);

        await inside
          .insertInto('twin_posts' as never)
          .values({ id: 90, title: 'z', views: 1 } as never)
          .run();

        return (
          await titles()
            .union((other) =>
              other
                .from('twin_posts')
                .where((p) => p.id.eq(90))
                .select((p) => ({ id: p.id, text: p.title })),
            )
            .rows()
        ).length;
      });

      await databaseOf(connections)
        .deleteFrom('twin_posts' as never)
        .where((p: any) => p.id.eq(90))
        .run();
      expect(seen).toBe(6);
    });

    it('takes no lock, and gives none', async () => {
      const locked = () =>
        posts()
          .forUpdate()
          .select((p) => ({ id: p.id }));

      await refuses(
        () => locked().union(() => posts().select((p) => ({ id: p.id }))),
        'forUpdate() stands in a query that is a part of another one, where the databases lock different rows or none: lock the rows with a query of their own first.',
      );
      await refuses(
        () =>
          posts()
            .select((p) => ({ id: p.id }))
            .union(locked),
        'forUpdate() stands in a query that is a part of another one, where the databases lock different rows or none: lock the rows with a query of their own first.',
      );
      await refuses(
        () => (names().union(() => titles()) as any).forUpdate(),
        'forUpdate() locks the rows of one query, and this one puts those of several together',
      );
      await refuses(() => (names().union(() => titles()) as any).forShare(), 'forShare() locks the rows of one query');
    });

    it('puts rows together only by an operator it knows', () => {
      const own = () =>
        selecting(
          untyped.from('twin_users').select((u: any) => ({ id: u.id })),
          'test',
        );
      const unknown = select({ from: combined('toString' as never, own(), own()) });

      expect(() => render(unknown, connections.metadata())).toThrow(
        `The query puts rows together in a way nobody knows. ${NOT_SENT}`,
      );
    });

    it('orders NULL where it can be, by what each operator leaves', async () => {
      const ages = () => users().select((u) => ({ x: u.age }));
      const ids = () => users().select((u) => ({ x: u.id }));
      const last = async (query: any, direction: 'asc' | 'desc' = 'asc') =>
        ((await query.orderBy((r: any) => r.x, direction).rows()) as { x: number | null }[]).map(({ x }) => x);
      const all = [...new Set(((await ages().rows()) as { x: number | null }[]).map(({ x }) => x))];
      const numbers = all.filter((x): x is number => x !== null).toSorted((a, b) => a - b);

      expect(all).toContain(null);
      // NULL counts as the largest, from the left side of except() and from either side of union().
      const left = await last((ages() as any).except(() => ids().where((u: any) => u.id.lt(0))));
      const either = await last(
        (ids() as any).union(() => ages()),
        'desc',
      );

      expect(left).toEqual([...numbers, null]);
      expect(either[0]).toBeNull();
      expect(await last((ages() as any).intersect(() => ages()))).toEqual([...numbers, null]);
    });

    it('is one of 500 at most, on every database', async () => {
      const chained = (count: number) => {
        let query: any = posts()
          .where((p) => p.id.eq(1))
          .select((p) => ({ id: p.id }));

        for (let at = 1; at < count; at++)
          query = query.unionAll((other: any) =>
            other
              .from('twin_posts')
              .where((p: any) => p.id.eq(1))
              .select((p: any) => ({ id: p.id })),
          );

        return query;
      };

      expect(await chained(500).rows()).toHaveLength(500);
      await refuses(
        () => chained(501),
        `unionAll() puts together 501 queries, and SQLite takes at most 500 in one: use a condition with in(), or read them in parts. ${NOT_SENT}`,
      );
      // More than a stack holds is refused as well, and does not end in a RangeError.
      await refuses(() => chained(20_000), 'puts together 20000 queries');
    });

    it('stops with its signal, and gives its rows one by one', async () => {
      const whole = names()
        .unionAll(() => titles())
        .orderBy((r) => r.id)
        .orderBy((r) => r.text);

      await expect(whole.rows({ signal: AbortSignal.abort(new Error('gone')) })).rejects.toThrow('gone');
      if (driver === 'pgsql') return;
      const found: unknown[] = [];

      for await (const row of whole.stream()) found.push(row);
      expect(found).toEqual(await whole.rows());
    });
  });
});
