import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { all, and, coalesce, constant, countOf, databaseOf, exists, has, not, or, sql } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const REF = '019a0000-0000-7000-8000-0000000000cd';
const HASH = 'h'.repeat(40);

describe.each(drivers)('writes on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  let db: ReturnType<typeof databaseOf<WrittenTables>>;
  /** What a caller without types can write. */
  let untyped: any;
  const mysql = driver === 'mysql';
  const sqlite = driver === 'sqlite';

  beforeAll(async () => {
    ({ connections, close } = await written(driver, 'writes'));
    db = databaseOf<WrittenTables>(connections);
    untyped = db;
  });
  afterAll(() => close());
  beforeEach(async () => {
    stop?.();
    for (const table of ['written', 'written_nodes', 'written_alone', 'written_kept', 'written_links'] as const)
      await untyped.deleteFrom(table).all().run();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(make: () => Promise<unknown>, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect((async () => make())()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  const names = () =>
    db
      .from('written')
      .orderBy((t) => t.id)
      .select((t) => ({ name: t.name }))
      .rows()
      .then((rows) => rows.map(({ name }) => name));
  const people = (...rows: Partial<{ id: number; views: number; prev: number | null; name: string; last: number | null }>[]) =>
    db
      .insertInto('written')
      .values(rows.map((row, index) => ({ id: index + 1, name: `p${index + 1}`, views: 0, prev: null, last: null, ...row })))
      .run();
  const numbers = () =>
    db
      .from('written')
      .orderBy((t) => t.id)
      .select((t) => ({ id: t.id, views: t.views, prev: t.prev, last: t.last }))
      .rows();

  describe('every kind of column', () => {
    /** What is given, in every form the column takes, and what is read. */
    const VALUES: { [C in keyof WrittenTables['written']]?: { given: unknown[]; read: unknown } } = {
      note: { given: ['Grün 🌱'], read: 'Grün 🌱' },
      prev: { given: [-5], read: -5 },
      active: { given: [false], read: false },
      price: { given: ['12.50', '12.5', 12.5], read: '12.50' },
      wide: { given: ['1234567.0001'], read: '1234567.0001' },
      whole: { given: ['900719925474099', 900_719_925_474_099n], read: '900719925474099' },
      ratio: { given: [0.1], read: 0.1 },
      seen_at: {
        given: [new Date('2026-10-01T12:00:00.250Z'), '2026-10-01T14:00:00.250+02:00', '2026-10-01T12:00:00.25Z'],
        read: '2026-10-01T12:00:00.250Z',
      },
      born_on: { given: ['1815-12-10'], read: '1815-12-10' },
      ref: { given: [REF, REF.toUpperCase()], read: REF },
      raw: { given: [new Uint8Array([0, 1, 255])], read: [0, 1, 255] },
      data: { given: [JSON.stringify({ a: ['ä', 1, null] }), '"[1]"'].slice(0, 1), read: { a: ['ä', 1, null] } },
    };
    const plain = (value: unknown) => (value instanceof Uint8Array ? [...value] : value);
    const cases = Object.entries(VALUES).flatMap(([column, { given, read }]) => given.map((value) => ({ column, value, read })));
    /** What the row holds, and whether a comparison with the value finds it: it was stored in the one form that is compared. */
    const stored = async (column: string, value: unknown) => {
      const [row] = await untyped
        .from('written')
        .where((t: any) => t.id.eq(1))
        .select((t: any) => ({ x: t[column] }))
        .rows();

      if (column !== 'data' && !(sqlite && column === 'ratio')) {
        expect(
          await untyped
            .from('written')
            .where((t: any) => t[column].eq(value))
            .rows(),
        ).toHaveLength(1);
        expect(
          await untyped
            .from('written')
            .where((t: any) => t[column].in([value]))
            .rows(),
        ).toHaveLength(1);
      }

      return plain(row.x);
    };

    it.each(cases)('$column takes $value in an insert, in an update and from a query', async ({ column, value, read }) => {
      await untyped
        .insertInto('written')
        .values({ id: 1, name: 'a', [column]: value })
        .run();
      expect(await stored(column, value)).toEqual(read);

      await untyped
        .update('written')
        .set({ [column]: null })
        .where((t: any) => t.id.eq(1))
        .run();
      expect(await stored(column, value).catch(() => null)).toBe(null);
      expect(
        await db
          .from('written')
          .where((t) => (t as any)[column].isNull())
          .rows(),
      ).toHaveLength(1);

      await untyped
        .update('written')
        .set({ [column]: value })
        .where((t: any) => t.id.eq(1))
        .run();
      expect(await stored(column, value)).toEqual(read);

      // From another row of the table itself, through a query.
      await untyped.insertInto('written').values({ id: 2, name: 'b' }).run();
      const other = (id: number) =>
        untyped
          .from({ o: 'written' })
          .where(({ o }: any) => o.id.eq(id))
          .select(({ o }: any) => ({ x: o[column] }))
          .limit(1)
          .asValue();

      await untyped
        .update('written')
        .set({ [column]: other(1) })
        .where((t: any) => t.id.eq(2))
        .run();
      await db
        .deleteFrom('written')
        .where((t) => t.id.eq(1))
        .run();
      await untyped
        .insertInto('written')
        .values({ id: 1, name: 'c', [column]: other(2) })
        .run();
      await db
        .deleteFrom('written')
        .where((t) => t.id.eq(2))
        .run();
      expect(await stored(column, value)).toEqual(read);
    });

    it.each(['ratio', 'born_on', 'ref', 'raw', 'data', 'seen_at'])('set() takes an expression for %s', async (column) => {
      const { given, read } = VALUES[column as keyof typeof VALUES]!;

      await db.insertInto('written').values({ id: 1, name: 'a' }).run();
      expect(
        await untyped
          .update('written')
          // The builder does not compare JSON, so `coalesce()` takes none: SQL of the app is the expression there.
          .set((t: any) => ({
            [column]:
              column === 'data' ? sql`coalesce(${t[column]}, ${given.at(-1) as string})` : coalesce(t[column], given.at(-1)),
          }))
          .where((t: any) => t.id.eq(1))
          .run(),
      ).toBe(1);
      expect(await stored(column, given.at(-1))).toEqual(read);
    });

    it('set() takes a bigint beyond 2^53 from a query', async () => {
      const wide = 2n ** 53n + 1n;

      await db
        .insertInto('written')
        .values([
          { id: 1, name: 'a', big: wide },
          { id: 2, name: 'b' },
        ])
        .run();
      await untyped
        .update('written')
        .set({
          big: untyped
            .from({ o: 'written' })
            .where(({ o }: any) => o.id.eq(1))
            .select(({ o }: any) => ({ x: o.big }))
            .limit(1)
            .asValue(),
        })
        .where((t: any) => t.id.eq(2))
        .run();
      expect(
        await db
          .from('written')
          .where((t) => t.big.eq(wide))
          .orderBy((t) => t.id)
          .select((t) => ({ id: t.id }))
          .rows(),
      ).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('the row is found by its value in the condition of an update and a delete', async () => {
      for (const { column, value } of cases) {
        if (column === 'data') continue;
        await untyped
          .insertInto('written')
          .values({ id: 1, name: 'a', [column]: value })
          .run();
        expect(
          await untyped
            .update('written')
            .set({ name: 'b' })
            .where((t: any) => t[column].eq(value))
            .run(),
          column,
        ).toBe(1);
        expect(
          await untyped
            .deleteFrom('written')
            .where((t: any) => t[column].eq(value))
            .run(),
          column,
        ).toBe(1);
      }
    });

    it('a whole number beyond 2^53 goes in as a bigint', async () => {
      const wide = 2n ** 53n + 1n;

      // Given back by `returning()` or read, it is a `RangeError`, as everywhere: so it is found by a comparison.
      await db.insertInto('written').values({ id: 1, name: 'a', big: wide }).run();
      expect(
        await db
          .update('written')
          .set({ name: 'b' })
          .where((t) => t.big.eq(wide))
          .run(),
      ).toBe(1);
      expect(
        await db
          .update('written')
          .set({ big: wide - 1n })
          .where((t) => t.id.eq(1))
          .run(),
      ).toBe(1);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.big.eq(wide))
          .run(),
      ).toBe(0);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.big.eq(wide - 1n))
          .run(),
      ).toBe(1);
    });

    it('stores what SQL computes inside another expression as the column stores it', async () => {
      const at = '2026-10-01T12:00:00.250Z';
      const computed = (column: unknown, other: unknown) => coalesce(column as any, other as any);

      await db.insertInto('written').values({ id: 1, name: 'a', views: 0 }).run();
      await untyped
        .update('written')
        .set((t: any) => ({
          price: computed(t.price, sql`1.23456`),
          wide: computed(t.wide, sql`2.000049`),
          whole: computed(t.whole, sql`2.5`),
          views: computed(t.prev, sql`1.5`),
          seen_at: computed(t.seen_at, sql`'2026-10-01T12:00:00.250+00:00'`),
          ref: computed(t.ref, sql`'019A0000-0000-7000-8000-0000000000CD'`),
        }))
        .where((t: any) => t.id.eq(1))
        .run();
      const found = await untyped
        .from('written')
        .where((t: any) =>
          and(t.price.eq('1.23'), t.wide.eq('2.0000'), t.whole.eq('3'), t.views.eq(2), t.seen_at.eq(at), t.ref.eq(REF)),
        )
        .rows();

      expect(found).toHaveLength(1);

      await untyped
        .insertInto('written')
        .values({
          id: 2,
          name: 'b',
          price: coalesce(
            untyped
              .from({ o: 'written' })
              .where(({ o }: any) => o.id.eq(9))
              .select(({ o }: any) => ({ x: o.price }))
              .limit(1)
              .asValue(),
            sql`4.56789`,
          ),
        })
        .run();
      expect(
        await untyped
          .from('written')
          .where((t: any) => t.price.eq('4.57'))
          .rows(),
      ).toHaveLength(1);
    });

    it('a secret goes in as a value and is found by its hash', async () => {
      await db.insertInto('written').values({ id: 1, name: 'a', token: HASH }).run();
      expect(
        await db
          .update('written')
          .set({ views: 1 })
          .where((t) => t.token.equalsHash(HASH))
          .run(),
      ).toBe(1);
      expect(
        await db
          .update('written')
          .set({ token: null })
          .where((t) => t.token.equalsHash(HASH))
          .run(),
      ).toBe(1);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.token.equalsHash(HASH))
          .run(),
      ).toBe(0);
    });

    it('stores the one form of a time and a UUID that a text comparison of the database finds', async () => {
      await db
        .insertInto('written')
        .values({ id: 1, name: 'a', seen_at: '2026-10-01T14:00:00+02:00', ref: REF.toUpperCase() })
        .run();
      if (!sqlite) return;
      const { rows } = await kyselySql`select seen_at || '' as at, ref || '' as ref from written`.execute(connections.get());

      expect(rows).toEqual([{ at: '2026-10-01T12:00:00.000Z', ref: REF }]);
    });

    const REFUSED: [string, unknown, string][] = [
      ['views', '1', 'written.views holds whole numbers and cannot take text'],
      ['views', 1.5, 'cannot take a number with a fraction'],
      ['views', 2 ** 31, 'cannot take a number outside its range'],
      ['views', null, 'written.views cannot be null'],
      ['id', null, 'written.id cannot be null'],
      ['name', 5, 'written.name holds text and cannot take a number'],
      ['name', 'elf Zeichen', 'cannot take a text of more than 10 characters'],
      ['name', 'nul\0', 'The value for "name" is a text with NUL or half a surrogate pair'],
      ['name', '\ud800', 'half a surrogate pair'],
      ['active', 1, 'written.active holds true/false values and cannot take a number'],
      ['price', '1.005', 'cannot take more than 2 digits after the point'],
      ['price', '123456789', 'cannot take more than 8 digits before the point'],
      ['price', 'x', 'cannot take what is no plain decimal'],
      ['ratio', '1', 'cannot take text'],
      ['ratio', Number.NaN, 'The value for "ratio" is NaN or infinite'],
      ['ratio', Number.POSITIVE_INFINITY, 'The value for "ratio" is NaN or infinite'],
      ['share', '1.5', 'cannot take more than 0 digits before the point'],
      ['name', '🌱'.repeat(11), 'cannot take a text of more than 10 characters'],
      ['seen_at', '2026-10-01 12:00', 'cannot take text that is no time with a zone'],
      ['seen_at', new Date(Number.NaN), 'an invalid Date'],
      ['born_on', '2026-02-30', 'cannot take text that is no date YYYY-MM-DD'],
      ['ref', 'x', 'cannot take text that is no UUID'],
      ['raw', 'x', 'written.raw holds bytes and cannot take text'],
      ['data', { a: 1 }, 'A JSON column takes its text: JSON.stringify(value)'],
      ['data', [1], 'A JSON column takes its text: JSON.stringify(value)'],
      ['data', '{', 'cannot take what is no JSON text'],
      ['data', 5, 'cannot take what is no JSON text'],
      ['name', () => 'x', 'The value for "name" is a function'],
      ['name', Symbol('x'), 'The value for "name" is a symbol'],
      ['nope', 1, 'The table "written" has no column "nope"'],
      ['Name', 'x', 'Did you mean "name"?'],
      ['__proto__', 1, 'has no column "__proto__"'],
      ['constructor', 1, 'has no column "constructor"'],
    ];

    it.each(REFUSED)('%s refuses %s', async (column, value, message) => {
      const row = Object.defineProperty({ ...(column === 'name' ? {} : { name: 'a' }) }, column, { value, enumerable: true });

      await refuses(() => untyped.insertInto('written').values(row).run(), message);
      await refuses(
        () =>
          untyped
            .update('written')
            .set(Object.defineProperty({}, column, { value, enumerable: true }))
            .where((t: any) => t.id.eq(1))
            .run(),
        message,
      );
    });

    it('counts characters and digits as the databases do', async () => {
      // Twenty UTF-16 units, ten characters.
      await db
        .insertInto('written')
        .values({ id: 1, name: '🌱'.repeat(10), share: 0.5 })
        .run();
      expect(
        await db
          .from('written')
          .select((t) => ({ name: t.name, share: t.share }))
          .rows(),
      ).toEqual([{ name: '🌱'.repeat(10), share: '0.50' }]);
    });

    it('checks the name of a column also where its value is undefined', async () => {
      const unknown = 'The table "written" has no column "nope"';
      const writes = [
        () => untyped.insertInto('written').values({ name: 'a', nope: undefined }),
        () => untyped.insertInto('written').values([{ name: 'a' }, { name: 'b', nope: undefined }]),
        // Rows of different columns, which SQLite writes one statement after the other.
        () => untyped.insertInto('written').values([{ name: 'a' }, { name: 'b', views: 1, nope: undefined }]),
        () => untyped.insertInto('written').values({ nope: undefined }),
        () => untyped.update('written').set({ name: 'a', nope: undefined }).all(),
      ];

      for (const write of writes) await refuses(() => write().run(), unknown);
      expect(await names()).toEqual([]);
    });

    it('never quotes a value it refuses', async () => {
      const message = async (value: unknown) => {
        try {
          await untyped.insertInto('written').values({ name: 'a', token: value }).run();

          return 'stored';
        } catch (error) {
          return (error as Error).message;
        }
      };

      expect(await message(`kept${'\0'}`)).toMatch(/^The value for "token" is a text with NUL/);
      expect(await message(12_345)).toMatch(/^written\.token holds text and cannot take a number,/);
      for (const value of [`kept${'\0'}`, 12_345, { kept: 1 }, 'kept'.repeat(100)])
        expect(await message(value)).not.toMatch(/kept|12345|stored/);
    });
  });

  describe('an insert', () => {
    it('gives a column its default where a row leaves it out or says undefined, and NULL where it says null', async () => {
      const rows = [
        { id: 1, name: 'a' },
        { id: 2, name: 'b', note: null, active: null },
        { id: 3, name: 'c', note: undefined, views: 1 },
        { id: 4, views: 2, name: 'd', note: 'x' },
        { id: 5, note: 'y', name: 'e', views: 3 },
      ];

      expect(await db.insertInto('written').values(rows).run()).toBe(5);
      expect(
        await db
          .from('written')
          .orderBy((t) => t.id)
          .select((t) => ({ id: t.id, note: t.note, views: t.views, active: t.active }))
          .rows(),
      ).toEqual([
        { id: 1, note: 'none', views: 7, active: true },
        { id: 2, note: null, views: 7, active: null },
        { id: 3, note: 'none', views: 1, active: true },
        { id: 4, note: 'x', views: 2, active: true },
        { id: 5, note: 'y', views: 3, active: true },
      ]);
      const [made] = await db
        .from('written')
        .where((t) => t.id.eq(1))
        .select((t) => ({ at: t.made_at }))
        .rows();

      expect(Math.abs(Date.parse(made!.at) - Date.now())).toBeLessThan(120_000);
    });

    it('keeps the order of the rows, also where they name different columns', async () => {
      await db
        .insertInto('written_alone')
        .values([{ n: 1 }, {}, {}, { n: 4 }, { n: undefined }])
        .run();
      expect(
        (
          await db
            .from('written_alone')
            .orderBy((t) => t.id)
            .rows()
        ).map(({ n }) => n),
      ).toEqual([1, 3, 3, 4, 3]);
    });

    it('takes rows of nothing but defaults', async () => {
      expect(await db.insertInto('written_alone').values({}).run()).toBe(1);
      expect(await db.insertInto('written_alone').values([{}, {}, {}]).run()).toBe(3);
      expect((await db.from('written_alone').rows()).map(({ n }) => n)).toEqual([3, 3, 3, 3]);
      expect(await db.from('written_alone').rows()).toHaveLength(4);
    });

    it('writes nothing for an empty list and sends nothing', async () => {
      expect(await db.insertInto('written').values([]).run()).toBe(0);
      expect(
        await db
          .insertInto('written')
          .values([])
          .returning((t) => ({ id: t.id }))
          .rows(),
      ).toEqual([]);
      expect(
        await db
          .insertInto('written')
          .values([])
          .returning((t) => ({ id: t.id }))
          .first(),
      ).toBe(undefined);
      expect(log).toEqual([]);
    });

    it('is one statement, or on SQLite all of them or none', async () => {
      await db
        .insertInto('written')
        .values([
          { name: 'a', views: 1 },
          { views: 2, name: 'b' },
        ])
        .run();
      expect(log).toHaveLength(1);
      // The second row names no `name`: the database refuses it, and the first one goes with it.
      await expect(
        untyped
          .insertInto('written')
          .values([{ name: 'c' }, { views: 1 }])
          .run(),
      ).rejects.toThrow();
      expect(await names()).toEqual(['a', 'b']);
      // Refused by the builder: not even the first statement is sent.
      await refuses(
        () =>
          untyped
            .insertInto('written')
            .values([{ name: 'c' }, { name: 'd', nope: 1 }])
            .run(),
        'no column "nope"',
      );
      // Inside a transaction it takes back its own rows alone.
      await connections.transaction(async (trx) => {
        const inside = databaseOf<WrittenTables>(trx as any);

        await inside.insertInto('written').values({ name: 'kept' }).run();
        if (sqlite)
          await expect(
            (inside as any)
              .insertInto('written')
              .values([{ name: 'c' }, { views: 1 }])
              .run(),
          ).rejects.toThrow();
        else
          await (inside as any)
            .insertInto('written')
            .values([{ name: 'c' }, { name: 'd', views: 1 }])
            .run();
      });
      expect(await names()).toEqual(sqlite ? ['a', 'b', 'kept'] : ['a', 'b', 'kept', 'c', 'd']);
    });

    it('keeps what the caller passed when it was called', async () => {
      const raw = new Uint8Array([1]);
      const at = new Date('2026-10-01T00:00:00Z');
      const row = { id: 1, name: 'a', raw, seen_at: at };
      const rows = [row];
      const waiting = db.insertInto('written').values(rows);

      raw[0] = 9;
      at.setTime(0);
      row.name = 'b';
      rows.push({ ...row, id: 2 });
      expect(await waiting.run()).toBe(1);
      const [found] = await db.from('written').rows();

      expect([found!.name, [...found!.raw!], found!.seen_at]).toEqual(['a', [1], '2026-10-01T00:00:00.000Z']);
      // A tree is not used up by a run.
      await expect(waiting.run()).rejects.toThrow();
      await db.deleteFrom('written').all().run();
      expect(await waiting.run()).toBe(1);
    });

    it('reads a property once', async () => {
      let reads = 0;
      const row = {
        id: 1,
        get name() {
          return `n${++reads}`;
        },
      };

      await db.insertInto('written').values(row).run();
      expect(await names()).toEqual(['n1']);
    });

    it('takes what a query, SQL and coalesce() give', async () => {
      await people({ views: 4 }, { views: 6 });
      const most = db
        .from('written_nodes')
        .select((t, fn) => ({ n: fn.max(t.id) }))
        .asValue();

      await db
        .insertInto('written')
        .values({
          id: 9,
          name: sql<string>`lower(${'ABC'})`,
          views: coalesce(most, 11),
          prev: db
            .from('written')
            .select((t, fn) => ({ n: fn.sum(t.views) }))
            .asValue(),
          active: exists(db.from('written').where((t) => t.views.gt(5))),
          price: sql<string>`1.5 * 1.5`,
        })
        .run();
      const [row] = await db
        .from('written')
        .where((t) => t.id.eq(9))
        .rows();

      expect(row).toMatchObject({ name: 'abc', views: 11, prev: 10, active: true, price: '2.25' });
    });

    it('sees the table as it was before it, or is refused', async () => {
      await people({ id: 5 });
      const most = () =>
        db
          .from('written')
          .select((t, fn) => ({ n: fn.max(t.id) }))
          .asValue();
      const two = [
        { id: 10, name: 'a', prev: most() },
        { id: 11, name: 'b', prev: most() },
      ];

      if (mysql) await refuses(() => db.insertInto('written').values(two).run(), 'On MySQL, a row would see the ones before it');
      else {
        await db.insertInto('written').values(two).run();
        expect((await numbers()).map(({ prev }) => prev)).toEqual([null, 5, 5]);
      }

      await db.insertInto('written').values({ id: 20, name: 'c', prev: most() }).run();
      expect((await numbers()).at(-1)!.prev).toBe(mysql ? 5 : 11);
      const mixed = () =>
        db
          .insertInto('written')
          .values([
            { id: 30, name: 'd' },
            { id: 31, name: 'e', prev: most() },
          ])
          .run();

      if (driver === 'pgsql') expect(await mixed()).toBe(2);
      else await refuses(mixed, 'reads "written", the table it writes to');
    });

    it('is refused beyond the values one statement takes, before it is sent', async () => {
      const limit = sqlite ? 32_766 : 65_535;
      const rows = Array.from({ length: Math.floor(limit / 2) + 1 }, (_, index) => ({ id: index + 1, name: 'a' }));

      await refuses(
        () => db.insertInto('written').values(rows).run(),
        `binds ${rows.length * 2} values and the database takes at most ${limit}`,
      );
      expect(await db.insertInto('written').values(rows.slice(1)).run()).toBe(rows.length - 1);
    });

    it.each<[string, unknown, string]>([
      ['nothing', undefined, 'values() takes an object of columns and their values, not undefined'],
      ['null', null, 'not null'],
      ['text', 'x', 'not string'],
      ['a hole', Array(1), 'not undefined'],
      ['a list in the list', [[1]], 'not a list'],
      ['a promise', Promise.resolve({}), 'this one has no property of its own'],
      ['a map', new Map([['name', 'a']]), 'this one has no property of its own'],
      ['inherited columns alone', Object.create({ name: 'a' }), 'this one has no property of its own'],
      ['an expression', sql`1`, 'not an expression'],
      ['a value of Kysely', kyselySql`1`, 'comes from `@marmeon/database`'],
    ])('refuses %s as a row', async (_, row, message) => {
      await refuses(() => untyped.insertInto('written').values(row).run(), message);
    });

    it('refuses what is no value, also for a JSON column', async () => {
      const query = db.from('written');
      const refused: [unknown, string][] = [
        [kyselySql`1`, 'comes from `@marmeon/database`'],
        [connections.get().selectFrom('written' as never), 'comes from `@marmeon/database`'],
        [query, 'call asValue() on it'],
        [db, 'The `Database` of `@marmeon/database/query` cannot be used as a value'],
        [db.insertInto('written'), 'An insert, update or delete cannot be a part of another query'],
        [db.deleteFrom('written'), 'An insert, update or delete cannot be a part of another query'],
      ];

      for (const column of ['name', 'data'])
        for (const [value, message] of refused)
          await refuses(
            () =>
              untyped
                .insertInto('written')
                .values({ name: 'a', [column]: value })
                .run(),
            message,
          );
    });
  });

  describe('an update', () => {
    it('reads the row as it was, in whatever order the columns are named', async () => {
      await people({ views: 5, prev: 1, last: 2 });
      const next = (t: any) => sql<number>`${t.views} + 1`;
      const one = (t: any) => t.id.eq(1);

      await db
        .update('written')
        .set((t) => ({ views: next(t), prev: t.views }))
        .where(one)
        .run();
      expect(await numbers()).toEqual([{ id: 1, views: 6, prev: 5, last: 2 }]);
      // A chain, against the order a database would write it in.
      await db
        .update('written')
        .set((t) => ({ views: next(t), prev: t.views, last: t.prev }))
        .where(one)
        .run();
      expect(await numbers()).toEqual([{ id: 1, views: 7, prev: 6, last: 5 }]);
      await db
        .update('written')
        .set((t) => ({ last: t.prev, prev: t.views, views: next(t) }))
        .where(one)
        .run();
      expect(await numbers()).toEqual([{ id: 1, views: 8, prev: 7, last: 6 }]);
      // Values keep their places where the assignments are sorted.
      await db
        .update('written')
        .set((t) => ({ name: 'x', views: sql<number>`${t.views} + ${10}`, note: 'y', prev: sql<number>`${t.views} + ${100}` }))
        .where(one)
        .run();
      expect(
        await db
          .from('written')
          .select((t) => ({ name: t.name, note: t.note, views: t.views, prev: t.prev }))
          .rows(),
      ).toEqual([{ name: 'x', note: 'y', views: 18, prev: 108 }]);
    });

    it('refuses on MySQL what reads each other, also through a query, and swaps elsewhere', async () => {
      await people({ prev: 1, last: 2 });
      const swap = () =>
        db
          .update('written')
          .set((t) => ({ prev: t.last, last: t.prev }))
          .where((t) => t.id.eq(1))
          .run();
      const through = () =>
        db
          .update('written')
          .set((t) => ({
            prev: db
              .from('written_nodes')
              .where((n) => n.id.eq(t.last))
              .select((n, fn) => ({ n: fn.count() }))
              .asValue(),
            last: coalesce(t.prev, 0),
          }))
          .where((t) => t.id.eq(1))
          .run();

      if (mysql) {
        await refuses(swap, "these read each other's columns");
        await refuses(through, "these read each other's columns");
      } else {
        expect(await swap()).toBe(1);
        expect(await numbers()).toEqual([{ id: 1, views: 0, prev: 2, last: 1 }]);
        expect(await through()).toBe(1);
        expect(await numbers()).toEqual([{ id: 1, views: 0, prev: 0, last: 2 }]);
      }
    });

    it('puts a query that names a changed column before the change', async () => {
      await people({ views: 5 });
      await db
        .insertInto('written_nodes')
        .values([
          { id: 5, label: 'five' },
          { id: 6, label: 'six' },
        ])
        .run();
      await db
        .update('written')
        .set((t) => ({
          views: sql<number>`${t.views} + 1`,
          note: db
            .from('written_nodes')
            .where((n) => n.id.eq(t.views))
            .select((n) => ({ label: n.label }))
            .limit(1)
            .asValue(),
        }))
        .where((t) => t.id.eq(1))
        .run();
      expect(
        await db
          .from('written')
          .select((t) => ({ views: t.views, note: t.note }))
          .rows(),
      ).toEqual([{ views: 6, note: 'five' }]);
    });

    it('counts the rows the condition chose, also those it left as they were', async () => {
      await people({ views: 1 }, { views: 1 }, { views: 2 });
      const to1 = () => db.update('written').set({ views: 1 });

      expect(
        await to1()
          .where((t) => t.id.lt(3))
          .run(),
      ).toBe(2);
      expect(
        await to1()
          .where((t) => t.views.gt(0))
          .run(),
      ).toBe(3);
      expect(
        await to1()
          .where((t) => t.id.eq(99))
          .run(),
      ).toBe(0);
      expect(await to1().all().run()).toBe(3);
      // As a whole statement of one's own counts them.
      expect(await db.run(sql`update written set views = 1 where id < 3`)).toBe(2);
    });

    it('sees every row of its table as it was before the update', async () => {
      const rest = (t: any) =>
        db
          .from({ o: 'written' })
          .where(({ o }) => o.id.ne(t.id))
          .select(({ o }, fn) => ({ n: fn.max(o.views) }))
          .asValue();
      const start = async () => {
        await db.deleteFrom('written').all().run();
        await people({ views: 10 }, { views: 20 }, { views: 30 });
      };

      await start();
      // Each row takes the most of the others: read after the first was changed, the second would be another number.
      await db
        .update('written')
        .set((t) => ({ views: coalesce(rest(t), 0) }))
        .all()
        .run();
      expect((await numbers()).map(({ views }) => views)).toEqual([30, 30, 20]);

      await start();
      // Not read for the first row.
      await db
        .update('written')
        .set({ prev: 999 })
        .where((t) => t.id.eq(1))
        .run();
      await db
        .update('written')
        .set((t) => ({
          views: coalesce(t.prev, sql<number>`${db.from({ o: 'written' }).select(({ o }, fn) => ({ n: fn.max(o.views) }))}`),
        }))
        .all()
        .run();
      expect((await numbers()).map(({ views }) => views)).toEqual([999, 30, 30]);
    });

    // Each reader of the written table in such a nest needs a copy of its own.
    it('reads its own table twice in its condition, through a join in the from() of a query', async () => {
      await people({ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' });
      await untyped
        .update('written')
        .set({ views: 9 })
        .where((w: any) =>
          and(
            w.id.lt(4),
            untyped
              .from({ c: 'written' })
              .select((_: unknown, fn: any) => ({ n: fn.count() }))
              .asValue()
              .gte(0),
            exists(
              untyped
                .from({ a: 'written' })
                .where(({ a }: any) =>
                  exists(
                    untyped
                      .from({
                        q: untyped
                          .from({ m: 'written' })
                          .leftJoin({ w: 'written' }, ({ m, w: joined }: any) => joined.name.eq(m.name))
                          .select(({ w: joined }: any) => ({ x: joined.name })),
                      })
                      .where(({ q }: any) => q.x.eq(a.name))
                      .select(({ q }: any) => ({ x: q.x })),
                  ),
                )
                .select(({ a }: any) => ({ id: a.id })),
            ),
          ),
        )
        .run();

      expect((await numbers()).map(({ views }) => views)).toEqual([9, 9, 9, 0]);
    });

    it('chooses its rows as they were before the update', async () => {
      await people({ views: 1 }, { views: 2 }, { views: 3 });
      // True for the first row alone; once that one is changed, a table read later would say the same of the next ones.
      const smaller = (t: any) =>
        db
          .from({ o: 'written' })
          .where(({ o }) => o.views.lt(t.views))
          .select(({ o }) => ({ id: o.id }));

      expect(
        await db
          .update('written')
          .set({ views: 100 })
          .where((t) => or(t.views.eq(1), not(exists(smaller(t)))))
          .run(),
      ).toBe(1);
      expect((await numbers()).map(({ views }) => views)).toEqual([100, 2, 3]);
      const newest = db
        .from('written')
        .orderBy((t) => t.id, 'desc')
        .select((t) => ({ id: t.id }))
        .limit(2);
      // Under a name of its own: the row that is written has the name of the table.
      const last = db
        .from({ o: 'written' })
        .orderBy(({ o }) => o.id, 'desc')
        .select(({ o }) => ({ id: o.id }))
        .limit(2);

      await refuses(
        () =>
          db
            .update('written')
            .set({ views: 0 })
            .where((t) => t.id.in(newest))
            .run(),
        'is used twice',
      );
      expect(
        await db
          .update('written')
          .set({ views: 0 })
          .where((t) => t.id.in(last))
          .run(),
      ).toBe(2);
      expect((await numbers()).map(({ views }) => views)).toEqual([100, 0, 0]);
    });

    it('takes a condition, a sum, SQL and NULL as a value', async () => {
      await people({ views: 3 }, { views: 5 });
      await db.update('written').set({ price: '10.10' }).all().run();
      await db
        .update('written')
        .set((t) => ({
          active: t.views.gt(4),
          prev: db
            .from({ o: 'written' })
            .select(({ o }, fn) => ({ n: fn.sum(o.views) }))
            .asValue(),
          note: null,
          wide: db
            .from({ o: 'written' })
            .select(({ o }, fn) => ({ n: fn.sum(o.price) }))
            .asValue(),
          data: sql<null>`null` as any,
        }))
        .all()
        .run();
      expect(
        await db
          .from('written')
          .orderBy((t) => t.id)
          .select((t) => ({ active: t.active, prev: t.prev, note: t.note, wide: t.wide }))
          .rows(),
      ).toEqual([
        { active: false, prev: 8, note: null, wide: '20.2000' },
        { active: true, prev: 8, note: null, wide: '20.2000' },
      ]);
    });

    it('stores what is computed as the column holds it, so that it is found by its value', async () => {
      await people({ views: 3 });
      const one = (t: any) => t.id.eq(1);
      const found = async (condition: (t: any) => any) => (await db.from('written').where(condition).rows()).length;

      await db.update('written').set({ price: '0.10' }).where(one).run();
      await db
        .update('written')
        .set((t) => ({ price: sql<string>`${t.price} * 3`, prev: sql<number>`${t.views} * 1.5` }))
        .where(one)
        .run();
      expect(await found((t) => t.price.eq('0.30'))).toBe(1);
      // Rounded away from zero: 4.5.
      expect(await found((t) => t.prev.eq(5))).toBe(1);
      await db
        .update('written')
        .set((t) => ({ price: sql<string>`${t.price} / 7` }))
        .where(one)
        .run();
      expect(await found((t) => t.price.eq('0.04'))).toBe(1);

      // A time and a UUID that another writer stored in another form.
      if (sqlite)
        await kyselySql`update written set seen_at = '2026-10-01 14:00:00+02:00', ref = ${REF.toUpperCase()}`.execute(
          connections.get(),
        );
      else await db.update('written').set({ seen_at: '2026-10-01T12:00:00Z', ref: REF }).where(one).run();
      await db.insertInto('written').values({ id: 2, name: 'b' }).run();
      const other = (column: 'seen_at' | 'ref') =>
        untyped
          .from({ o: 'written' })
          .where(({ o }: any) => o.id.eq(1))
          .select(({ o }: any) => ({ x: o[column] }))
          .limit(1)
          .asValue();

      await untyped
        .update('written')
        .set({ seen_at: other('seen_at'), ref: other('ref') })
        .where((t: any) => t.id.eq(2))
        .run();
      expect(await found((t) => t.seen_at.eq('2026-10-01T12:00:00Z'))).toBe(2);
      if (sqlite) {
        const { rows } = await kyselySql`select seen_at || '' as at, ref || '' as ref from written where id = 2`.execute(
          connections.get(),
        );

        expect(rows).toEqual([{ at: '2026-10-01T12:00:00.000Z', ref: REF }]);
        await db
          .update('written')
          .set({ seen_at: sql<string>`datetime('2026-01-01 10:00:00')` })
          .where(one)
          .run();
        expect(await found((t) => t.seen_at.eq('2026-01-01T10:00:00Z'))).toBe(1);
      }
    });

    it.each<[string, (t: any) => object, string]>([
      [
        'text into a number',
        (t) => ({ views: t.name }),
        'written.views holds whole numbers and cannot take written.name, which gives text',
      ],
      ['a number into text', (t) => ({ name: t.views }), 'cannot take written.views, which gives whole numbers'],
      ['a time into text', (t) => ({ name: t.made_at }), 'which gives times'],
      ['text into a time', (t) => ({ seen_at: t.name }), 'which gives text'],
      ['a condition into a number', (t) => ({ views: t.id.eq(1) }), 'cannot take this condition, which gives true/false values'],
      ['JSON into text', (t) => ({ name: t.data }), 'which gives JSON'],
      [
        'more digits',
        (t) => ({ price: t.wide }),
        'written.price has 2 digits after the point and cannot take written.wide, which has 4',
      ],
      ['a column it has not', () => ({ nope: 1 }), 'no column "nope"'],
      ['NULL where there is none', () => ({ name: null }), 'written.name cannot be null'],
    ])('refuses %s', async (_, values, message) => {
      await refuses(
        () =>
          untyped
            .update('written')
            .set(values)
            .where((t: any) => t.id.eq(1))
            .run(),
        message,
      );
    });

    it('refuses to change nothing, and values that are none', async () => {
      const set = (given: unknown) => () => untyped.update('written').set(given).all().run();

      await refuses(set({}), 'set() takes at least one column with a value that is not undefined');
      await refuses(set({ views: undefined }), 'set() takes at least one column');
      await refuses(
        set(() => undefined),
        'not undefined',
      );
      await refuses(set(undefined), 'not undefined');
      await refuses(set([{ views: 1 }]), 'not a list');
      await refuses(
        set((t: any) => t),
        'is a source: name one of its columns',
      );
      await refuses(
        set((t: any) => t.views),
        'not an expression',
      );
      await refuses(set({ views: kyselySql`1` }), 'comes from `@marmeon/database`');
    });
  });

  it.each(['update', 'delete'])('refuses an %s with a list beyond the values one statement takes', async (kind) => {
    const limit = sqlite ? 32_766 : 65_535;
    const ids = Array.from({ length: kind === 'update' ? limit : limit + 1 }, (_, index) => index + 1);
    const write = kind === 'update' ? db.update('written').set({ views: 1 }) : db.deleteFrom('written');

    await refuses(
      () => write.where((t) => t.id.in(ids)).run(),
      `This ${kind} binds ${limit + 1} values and the database takes at most ${limit} in one statement`,
    );
  });

  it.each(['a query as a value', 'a query that is read like a table'])(
    'refuses more values than one statement takes in %s inside set()',
    async (where) => {
      const ids = Array.from({ length: 200_000 }, (_, index) => index + 1);
      const chosen = untyped.from({ n: 'written_nodes' }).where(({ n }: any) => n.id.in(ids));
      const value =
        where === 'a query as a value'
          ? chosen.select((_: any, fn: any) => ({ n: fn.count() })).asValue()
          : untyped
              .from({ q: chosen.select(({ n }: any) => ({ id: n.id })) })
              .select((_: any, fn: any) => ({ n: fn.count() }))
              .asValue();

      await refuses(
        () =>
          untyped
            .update('written')
            .set({ views: value })
            .where((t: any) => t.id.eq(1))
            .run(),
        /^This update binds \d+ values and the database takes at most \d+ in one statement/,
      );
    },
  );

  describe('a table with timestamps and soft deletes', () => {
    const AT = '2020-01-01T00:00:00.000Z';
    const kept = () =>
      db
        .from('written_kept')
        .orderBy((t) => t.id)
        .select((t) => ({ id: t.id, name: t.name, updated: t.updated_at, deleted: t.deleted_at }))
        .rows();
    const two = () =>
      db
        .insertInto('written_kept')
        .values([
          { id: 1, name: 'a', updated_at: AT },
          { id: 2, name: 'b', updated_at: AT, deleted_at: AT },
        ])
        .run();

    it('is updated as it stands: updated_at is left, and a soft-deleted row is chosen too', async () => {
      await two();
      expect(
        await db
          .update('written_kept')
          .set({ name: 'x' })
          .where((t) => t.id.gt(0))
          .run(),
      ).toBe(2);
      expect(await kept()).toEqual([
        { id: 1, name: 'x', updated: AT, deleted: null },
        { id: 2, name: 'x', updated: AT, deleted: AT },
      ]);
    });

    it('loses a deleted row for good, also a soft-deleted one', async () => {
      await two();
      expect(
        await db
          .deleteFrom('written_kept')
          .where((t) => t.id.eq(2))
          .run(),
      ).toBe(1);
      expect((await kept()).map(({ id }) => id)).toEqual([1]);
      expect(await db.deleteFrom('written_kept').all().run()).toBe(1);
      expect(await kept()).toEqual([]);
    });
  });

  // SQLite computes with doubles and keeps all of their digits, where the others round to those of the column.
  describe('a number that sql gives', () => {
    const calculated = () => untyped.from({ n: 'written_nodes' }).where(({ n }: any) => n.id.eq(1));
    const made = () => calculated().select(() => ({ whole: sql`2.6`, price: sql`2.567` }));
    const through: Record<string, (column: 'whole' | 'price') => any> = {
      'asValue()': (column) =>
        calculated()
          .orderBy(({ n }: any) => n.id)
          .select(() => ({ x: column === 'whole' ? sql`2.6` : sql`2.567` }))
          .limit(1)
          .asValue(),
      'from()': (column) =>
        untyped
          .from({ q: made() })
          .orderBy(({ q }: any) => q[column])
          .select(({ q }: any) => ({ x: q[column] }))
          .limit(1)
          .asValue(),
      'a named query': (column) =>
        untyped
          .cte('made', made)
          .from({ q: 'made' })
          .orderBy(({ q }: any) => q[column])
          .select(({ q }: any) => ({ x: q[column] }))
          .limit(1)
          .asValue(),
      'coalesce() of it': (column) => coalesce(through['from()']!(column), 0),
    };

    it.each(Object.keys(through))('rounds what sql gives through %s', async (name) => {
      await untyped.insertInto('written_nodes').values({ id: 1, label: 'n' }).run();
      const value = through[name]!;

      await untyped
        .insertInto('written')
        .values({ id: 1, name: 'a', views: value('whole'), price: value('price') })
        .run();
      await untyped.insertInto('written').values({ id: 2, name: 'b', views: 0, price: '0.00' }).run();
      await untyped
        .update('written')
        .set({ views: value('whole'), price: value('price') })
        .where((w: any) => w.id.eq(2))
        .run();

      expect(
        await untyped
          .from({ w: 'written' })
          .orderBy(({ w }: any) => w.id)
          .select(({ w }: any) => ({ views: w.views, price: w.price }))
          .rows(),
      ).toEqual([
        { views: 3, price: '2.57' },
        { views: 3, price: '2.57' },
      ]);
      // Also as it is stored, which a read of a decimal does not show.
      expect(
        await untyped
          .from({ w: 'written' })
          .where(({ w }: any) => w.price.eq('2.57'))
          .select(({ w }: any) => ({ id: w.id }))
          .rows(),
      ).toHaveLength(2);
    });

    it('leaves a plain column as it is', async () => {
      await people({ name: 'a' });
      log.length = 0;
      await untyped
        .update('written')
        .set((w: any) => ({ views: w.views }))
        .where((w: any) => w.id.eq(1))
        .run();

      expect(log[0]!.sql).not.toContain('round(');
    });
  });

  describe('a delete', () => {
    it('deletes what the condition chooses and counts it', async () => {
      await people({}, {}, {}, {});
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.id.gt(1))
          .where((t) => t.name.ne('p3'))
          .run(),
      ).toBe(2);
      expect(await names()).toEqual(['p1', 'p3']);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.id.in([]))
          .run(),
      ).toBe(0);
      expect(await names()).toEqual(['p1', 'p3']);
      expect(await db.deleteFrom('written').all().run()).toBe(2);
    });

    it('sees every row of its table as it was before the delete', async () => {
      await people({ prev: 999 }, {}, {});
      // True for the first row by its own column, so that the query is first read for the second one, after the first is gone.
      const earlier = (t: any) =>
        db
          .from({ o: 'written' })
          .where(({ o }) => o.id.lt(t.id))
          .select(({ o }) => ({ id: o.id }));

      expect(
        await db
          .deleteFrom('written')
          .where((t) => or(t.prev.eq(999), not(exists(earlier(t)))))
          .run(),
      ).toBe(1);
      expect(await names()).toEqual(['p2', 'p3']);
    });

    it('takes a limited query and a derived one on its own table', async () => {
      await people({}, {}, {}, {});
      const last = db
        .from({ o: 'written' })
        .orderBy(({ o }) => o.id, 'desc')
        .select(({ o }) => ({ id: o.id }))
        .limit(1);
      const through = db.from({ q: last }).select(({ q }) => ({ id: q.id }));

      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.id.in(last))
          .run(),
      ).toBe(1);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.id.in(through))
          .run(),
      ).toBe(1);
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.id.eq(last.asValue()))
          .run(),
      ).toBe(1);
      expect(await names()).toEqual(['p1']);
    });

    it('does not count the rows that go with the ones it chose', async () => {
      const tree = () =>
        db
          .insertInto('written_nodes')
          .values([
            { id: 1, label: 'root' },
            { id: 2, parent_id: 1, label: 'leaf' },
            { id: 3, parent_id: 1, label: 'leaf' },
          ])
          .run();

      expect(await tree()).toBe(3);
      expect(
        await db
          .deleteFrom('written_nodes')
          .where((t) => t.id.eq(1))
          .run(),
      ).toBe(1);
      expect(await db.from('written_nodes').rows()).toEqual([]);
      // All of them chosen: a row that went with its parent before its turn came is counted by Postgres alone.
      await tree();
      expect(await db.deleteFrom('written_nodes').all().run()).toBe(driver === 'pgsql' ? 3 : 1);
      expect(await db.from('written_nodes').rows()).toEqual([]);
    });
  });

  describe('which rows', () => {
    const inner = (condition?: (n: any) => any) => {
      const from = untyped.from('written_nodes');

      return condition ? from.where(condition) : from;
    };
    const always = (t: any) => t.name.contains('');
    /** A part that names no column, beside one that does: the whole is never true, and its negation always is. */
    const never = (t: any) => and(t.id.eq(1), sql<boolean>`${false}`);
    const nothing = () => exists(inner((n) => n.id.gt(1000)));
    // The relations have no type here: `Relations` is of the app's tables.
    const linked = (t: any, build?: (l: any) => any) => (has as any)(t, 'links', build && ((links: any) => links.where(build)));
    const links = (t: any, build?: (l: any) => any) => (countOf as any)(t, 'links', build && ((of: any) => of.where(build)));
    const none = (l: any) => l.id.in([]);

    const ids = () => untyped.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id }));
    const idsOf = (query: any) => query.select((n: any) => ({ id: n.id }));
    /** Finds no row whatever the table holds: its key is never NULL. */
    const absent = () => idsOf(inner((n) => n.id.isNull()));
    const absentFor = (t: any) => inner((n) => and(n.id.eq(t.id), n.id.isNull()));
    /** Every id of the table but those of a query that the schema leaves empty. */
    const exceptOf = (query: () => any) => (t: any) => t.id.in(ids().except(query));

    const linksOf = ({ o, l }: any) => l.written_id.eq(o.id);
    /** Every written row, with its links beside it. */
    const withLinks = () => untyped.from({ o: 'written' }).leftJoin({ l: 'written_links' }, linksOf);
    const idOf = (query: any) => query.select(({ o }: any) => ({ id: o.id }));
    const grouped = () => untyped.from({ o: 'written' }).groupBy(({ o }: any) => o.id);

    /** Every id of the table, a constant and a column that can be NULL, read like a table. */
    const readWritten = () =>
      untyped.from({
        q: untyped.from({ w: 'written' }).select(({ w }: any) => ({ id: w.id, one: constant(1), prev: w.prev })),
      });
    const linksOfRead = ({ q, l }: any) => l.written_id.eq(q.id);
    /** {@link readWritten} with its links beside it. */
    const readLinked = () => readWritten().leftJoin({ l: 'written_links' }, linksOfRead);
    const idOfRead = (query: any) => query.select(({ q }: any) => ({ id: q.id }));

    /** Every id of the table, with a constant and the id again. */
    const readRows = () => untyped.from({ w: 'written' }).select(({ w }: any) => ({ id: w.id, one: constant(1), same: w.id }));
    const noRows = () =>
      untyped
        .from({ w: 'written' })
        .where(({ w }: any) => w.id.isNull())
        .select(({ w }: any) => ({ id: w.id, one: constant(1), same: w.id }));
    /** What is read like a table, with the links of its rows beside it. */
    const joinedTo = (read: any) => read.leftJoin({ l: 'written_links' }, linksOfRead);
    const combinations: Record<string, () => any> = {
      'a union()': () => untyped.from({ q: readRows().union(readRows) }),
      'an intersect()': () => untyped.from({ q: readRows().intersect(readRows) }),
      'an except()': () => untyped.from({ q: readRows().except(noRows) }),
      'a named union()': () => untyped.cte('every', () => readRows().union(readRows)).from({ q: 'every' }),
    };
    const alwaysOfRead: Record<string, (q: any) => unknown> = {
      'a constant column': (q) => q.one.eq(1),
      'a column beside itself': (q) => q.same.eq(q.id),
      'in() of every id': (q) => q.id.in(ids()),
      'not(in()) of nothing': (q) => not(q.id.in(absent())),
      'not(exists()) of nothing': (q) => not(exists(absentFor(q))),
    };
    const ofCombined = Object.fromEntries(
      Object.entries(combinations).flatMap(([kind, read]) =>
        Object.entries(alwaysOfRead).map(([name, condition]) => [
          `${name} of ${kind} that is joined`,
          (t: any) => t.id.in(idOfRead(joinedTo(read()).where(({ q }: any) => condition(q)))),
        ]),
      ),
    );
    /** Every id, from the side of a right join that keeps all of its rows, which is a table or a query. */
    const rightTable = () =>
      untyped.from({
        q: untyped
          .from({ r: 'written_links' })
          .rightJoin({ w: 'written' }, ({ r, w }: any) => r.written_id.eq(w.id))
          .select(({ w }: any) => ({ id: w.id, one: constant(1), same: w.id })),
      });
    const rightQuery = () =>
      untyped.from({
        q: untyped
          .from({ r: 'written_links' })
          .rightJoin({ w: readRows() }, ({ r, w }: any) => r.written_id.eq(w.id))
          .select(({ w }: any) => ({ id: w.id, one: w.one, same: w.same })),
      });
    const ofRight = Object.fromEntries(
      Object.entries({ 'a table': rightTable, 'a query': rightQuery }).flatMap(([kind, read]) =>
        Object.entries({
          'isNotNull()': (q: any) => q.id.isNotNull(),
          'not(isNull())': (q: any) => not(q.id.isNull()),
          'a constant column': (q: any) => q.one.eq(1),
          'a column beside itself': (q: any) => q.same.eq(q.id),
          'in() of every id': (q: any) => q.id.in(ids()),
        }).map(([name, condition]) => [
          `${name} of a right join of ${kind} that is read and joined`,
          (t: any) => t.id.in(idOfRead(joinedTo(read()).where(({ q }: any) => condition(q)))),
        ]),
      ),
    );

    /** A filter on the related rows that finds none, by way of a query. */
    const byNone = (l: any) => l.written_id.in(absent());

    /** `t` is the written row. None of them leaves out a row by its form, so each would write them all. */
    const EVERY: Record<string, (t: any) => unknown> = {
      "contains('')": always,
      'notIn([])': (t) => t.id.notIn([]),
      'and() of nothing but such parts': (t) => and(always(t), t.id.notIn([])),
      'or() with one such part': (t) => or(t.id.eq(1), always(t)),
      'or() with one such part, deep': (t) => and(or(t.id.eq(1), and(always(t), always(t)))),
      'not(in([]))': (t) => not(t.id.in([])),
      'not(or()) of what never holds': (t) => not(or(t.id.in([]), t.name.in([]))),
      'a double negation': (t) => not(not(always(t))),
      'x = x': (t) => t.id.eq(t.id),
      'x <= x': (t) => t.id.lte(t.id),
      'x = x of a column that can be NULL': (t) => t.prev.eq(t.prev),
      'not(x <> x)': (t) => not(t.id.ne(t.id)),
      'x = x of what is computed': (t) => coalesce(t.prev, 5).eq(coalesce(t.prev, 5)),
      'isNotNull() of a column that never is': (t) => t.id.isNotNull(),
      'not(isNull()) of a column that never is': (t) => not(t.id.isNull()),
      'isNotNull() of what is never NULL': (t) => coalesce(t.prev, 0).isNotNull(),
      'isNotNull() of a condition': (t) => t.id.eq(1).isNotNull(),
      'isNull() = false': (t) => t.id.isNull().eq(false),
      'a condition that always holds, = true': (t) => always(t).eq(true),
      'a condition that never holds, <> true': (t) => t.id.in([]).ne(true),
      'true or false': (t) => t.active.in([true, false]),
      'at least false': (t) => t.active.gte(false),
      'at most true': (t) => t.id.eq(1).lte(true),
      'coalesce() of what always holds': (t) => coalesce(always(t), false),
      'coalesce(…, true) of what never holds': (t) => coalesce(t.prev.lt(t.prev), true),
      'SQL without a column of the row': () => sql<boolean>`1 = 1`,
      'SQL with a value': () => sql<boolean>`${1} = 1`,
      'exists() of a table': () => exists(inner()),
      'exists() with a condition that is none': () => exists(inner((n) => n.label.contains(''))),
      'exists() that does not name the row': () => exists(inner((n) => n.id.gt(0))),
      'exists() that names the row in what it selects': (t) =>
        exists(untyped.from({ n: 'written_nodes' }).select(() => ({ x: t.id }))),
      'exists() with one part that is enough': (t) => exists(inner((n) => or(n.id.eq(t.id), n.id.gt(0)))),
      'exists() of a count, which always has a row': (t) =>
        exists(inner((n) => n.id.eq(t.id)).select((_: any, fn: any) => ({ n: fn.count() }))),
      'exists() of SQL that may be a count': (t) => exists(inner((n) => n.id.eq(t.id)).select(() => ({ n: sql`count(*)` }))),
      'exists() with the row in the `on` of a left join': (t) =>
        exists(
          untyped
            .from({ n: 'written_nodes' })
            .leftJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.eq(t.id))
            .select(({ n }: any) => ({ id: n.id })),
        ),
      'exists() with the row in an `on` before a right join': (t) =>
        exists(
          untyped
            .from({ n: 'written_nodes' })
            .innerJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.eq(t.id))
            .rightJoin({ o: 'written_nodes' }, ({ o, n }: any) => o.id.eq(n.id))
            .select(({ o }: any) => ({ id: o.id })),
        ),
      'not(exists()) of what never finds': () => not(exists(inner((n) => n.id.in([])))),
      'not(exists()) of a count behind an offset': (t) =>
        not(
          exists(
            inner((n) => n.id.eq(t.id))
              .select((_: any, fn: any) => ({ n: fn.count() }))
              .offset(1),
          ),
        ),
      'id in every id': (t) => t.id.in(untyped.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id }))),
      'id in every id, with a condition that is none': (t) =>
        t.id.in(
          untyped
            .from({ o: 'written' })
            .where(({ o }: any) => o.name.contains(''))
            .select(({ o }: any) => ({ id: o.id })),
        ),
      'not(id in every id) with a condition nobody can tell': (t) =>
        not(
          t.id.in(
            untyped
              .from({ o: 'written' })
              .where(() => exists(inner()))
              .select(({ o }: any) => ({ id: o.id })),
          ),
        ),
      'a number in a query that does not name the row': () =>
        coalesce(sql<number>`1`, 1).in(inner().select((n: any) => ({ id: n.id }))),
      'a count that is not NULL': (t) =>
        inner((n) => n.id.eq(t.id))
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .asValue()
          .isNotNull(),
      'random() <> random()': () => sql<number>`1`.ne(sql<number>`1`),
      // A constant condition is written without its column, wherever it stands.
      'SQL around two constant conditions': (t) => sql<boolean>`${t.name.contains('')} or ${t.note.contains('')}`,
      'SQL around a negated constant condition': (t) => sql<boolean>`not ${t.id.in([])}`,
      'SQL around or() of constant conditions': (t) => sql<boolean>`${or(always(t), t.id.in([]))}`,
      'SQL around not() of a constant condition': (t) => sql<boolean>`${not(t.id.in([]))}`,
      'SQL around coalesce() of a constant condition': (t) => sql<boolean>`${coalesce(always(t), false)}`,
      'a constant condition = another': (t) => t.name.contains('').eq(t.note.contains('')),
      'a constant condition <> one that never holds': (t) => t.name.contains('').ne(t.id.in([])),
      'a condition <= one that always holds': (t) => t.id.eq(1).lte(always(t)),
      'one that always holds >= a condition': (t) => always(t).gte(t.id.eq(1)),
      'exists() with a constant condition in SQL': (t) => exists(inner(() => sql`${t.name.contains('')}`)),
      'a constant condition read from a derived table': (t) =>
        exists(
          untyped
            .from({ q: untyped.from({ n: 'written_nodes' }).select(() => ({ x: always(t) })) })
            .where(({ q }: any) => q.x)
            .select(({ q }: any) => ({ x: q.x })),
        ),
      'a constant condition as the value of a query': (t) =>
        untyped
          .from('written_nodes')
          .select(() => ({ x: always(t) }))
          .limit(1)
          .asValue(),
      // MySQL has no full join.
      ...(mysql
        ? {}
        : {
            'exists() of a full join on in([])': () =>
              exists(
                untyped
                  .from({ n: 'written_nodes' })
                  .fullJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.in([]))
                  .select(({ n }: any) => ({ id: n.id })),
              ),
          }),
      'isNotNull() of SQL without a column': () => sql`1`.isNotNull(),
      "contains('a') of SQL without a column": () => sql<string>`'a'`.contains('a'),
      'in([1]) of SQL without a column': () => sql<number>`1`.in([1]),
      'x = x of the query, as its value': () =>
        inner()
          .select((n: any) => ({ x: n.id.eq(n.id) }))
          .limit(1)
          .asValue(),
      'isNull() of SQL that is NULL': () => sql`null`.isNull(),
      'isNull() of a count behind an offset': () =>
        inner()
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .offset(1)
          .asValue()
          .isNull(),
      'isNull() of a correlated count behind an offset': (t) =>
        inner((n) => n.id.eq(t.id))
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .offset(1)
          .asValue()
          .isNull(),
      'isNull() of a count with a limit of 0': () =>
        inner()
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .limit(0)
          .asValue()
          .isNull(),
      'isNull() of a grouped count over no rows': () =>
        untyped
          .from({ n: 'written_nodes' })
          .where(({ n }: any) => n.id.in([]))
          .groupBy(({ n }: any) => n.label)
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .limit(1)
          .asValue()
          .isNull(),
      'isNull() of a count with having': () =>
        untyped
          .from({ n: 'written_nodes' })
          .having((_: any, fn: any) => fn.count().gt(99))
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .asValue()
          .isNull(),
      // A negation is judged part by part: what names no column may hold for every row once it is turned round.
      'not() of and() with SQL that names no column': (t) => not(never(t)),
      'not() of and() with a query that finds nothing': (t) => not(and(t.id.eq(1), nothing())),
      'and() with a part that names no column = false': (t) => never(t).eq(false),
      'and() with a part that names no column <> true': (t) => never(t).ne(true),
      'and() with a part that names no column in [false]': (t) => never(t).in([false]),
      'and() with a part that names no column < true': (t) => never(t).lt(true),
      'a condition that always holds > and() with a part that names no column': (t) => always(t).gt(never(t)),
      'not(coalesce()) of and() with a part that names no column': (t) => not(coalesce(never(t), false)),
      'three negations of and() with a part that names no column': (t) => not(not(not(never(t)))),
      'a revealed column of another source': () =>
        exists(
          untyped
            .from({ o: 'written' })
            .where(({ o }: any) => o.token.reveal().isNotNull())
            .select(({ o }: any) => ({ id: o.id })),
        ),
      'a derived column that is not the row, beside one that is': (t) =>
        exists(
          untyped
            .from({ q: untyped.from({ n: 'written_nodes' }).select(({ n }: any) => ({ a: t.id, b: n.id })) })
            .where(({ q }: any) => q.b.eq(1))
            .select(({ q }: any) => ({ b: q.b })),
        ),
      'sql of a nullable column beside itself': (t) => sql<boolean>`${t.prev.eq(t.prev)}`,
      'sql of in([true, false])': (t) => sql<boolean>`${t.active.in([true, false])}`,
      'sql of in(every value of the column)': (t) =>
        sql<boolean>`${t.prev.in(untyped.from({ o: 'written' }).select(({ o }: any) => ({ prev: o.prev })))}`,
      'sql of exists() that only selects the row': (t) =>
        sql<boolean>`${exists(untyped.from({ n: 'written_nodes' }).select(() => ({ x: t.id })))}`,
      'sql of exists() that only sorts by the row': (t) =>
        sql<boolean>`${exists(
          untyped
            .from({ n: 'written_nodes' })
            .orderBy(() => t.id)
            .select(({ n }: any) => ({ id: n.id })),
        )}`,
      'sql of a count that only sorts by the row': (t) =>
        sql<boolean>`${untyped
          .from({ n: 'written_nodes' })
          .orderBy(() => t.id)
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .asValue()} > 0`,
      'a correlated value with limit 0': (t) =>
        inner((n) => n.id.eq(t.id))
          .select((n: any) => ({ id: n.id }))
          .limit(0)
          .asValue()
          .isNull(),
      'at least an empty list': (t) => t.id.eq(1).gte(t.prev.in([])),
      'at least not(contains of nothing)': (t) => t.id.eq(1).gte(not(t.note.contains(''))),
      'one query as a value and under exists()': (t) => {
        const query = untyped
          .from({ n: 'written_nodes' })
          .select(() => ({ x: t.id }))
          .limit(1);

        return or(query.asValue().eq(1), sql<boolean>`${exists(query)}`);
      },
      'not(has()) with a filter that holds for none': (t) => not(linked(t, none)),
      'has() with a filter that holds for none = false': (t) => linked(t, none).eq(false),
      'SQL around has() with a filter that holds for none': (t) => sql<boolean>`not ${linked(t, none)}`,
      'three negations of has() with a filter that holds for none': (t) => not(not(not(linked(t, none)))),
      'or() with has() and one part that is enough': (t) => or(linked(t), always(t)),
      'or() with not(has()) and a query that does not name the row': (t) => or(not(linked(t)), nothing()),
      'isNotNull() of has()': (t) => linked(t).isNotNull(),
      'has() at least false': (t) => linked(t).gte(false),
      'has() in [true, false]': (t) => linked(t).in([true, false]),
      'has() = itself': (t) => linked(t).eq(linked(t)),
      'isNotNull() of countOf()': (t) => links(t).isNotNull(),
      'not(isNull()) of countOf()': (t) => not(links(t).isNull()),
      'countOf() of a filter that holds for none': (t) => links(t, none).eq(0),
      'SQL around countOf() of a filter that holds for none': (t) => sql<boolean>`${links(t, none)} = 0`,
      'coalesce() of countOf() of a filter that holds for none': (t) => coalesce(links(t, none), 1).lt(1),
      'has() of a row in a query': () => exists(inner((n) => (has as any)(n, 'children'))),
      'not(has()) of a row in a query': () => exists(inner((n) => not((has as any)(n, 'children')))),
      'countOf() of a row in a query': () => exists(inner((n) => (countOf as any)(n, 'children').eq(0))),
      'SQL around has() of a row in a query': () => exists(inner((n) => sql`${(has as any)(n, 'children')}`)),
      'not(has()) with a filter that holds for none by the schema': (t) => not(linked(t, (l) => l.id.isNull())),
      'has() through a pivot with such a filter, = false': (t) =>
        (has as any)(t, 'written_nodes', (of: any) => of.where((n: any) => n.id.isNull())).eq(false),
      'countOf() of a filter that holds for none by the schema': (t) => links(t, (l) => l.id.isNull()).eq(0),
      'SQL around countOf() through a pivot with such a filter': (t) =>
        sql<boolean>`${(countOf as any)(t, 'written_nodes', (of: any) => of.where((n: any) => not(n.label.isNotNull())))} = 0`,
      'not(has()) with a filter that relates back and holds for none by the schema': (t) =>
        not(linked(t, (l) => (has as any)(l, 'written', (of: any) => of.where((w: any) => w.id.isNull())))),
      'not(coalesce(x, false)) of a value that is NULL': () => {
        const seen = untyped
          .from({ l: 'written_links' })
          .where(({ l }: any) => l.id.in([]))
          .orderBy(({ l }: any) => l.id)
          .select(({ l }: any) => ({ x: l.seen }))
          .limit(1)
          .asValue();

        return not(coalesce(seen.lte(true), false));
      },
      'not(in()) of a query that finds nothing': (t) =>
        not(t.prev.in(inner((n) => n.id.in([])).select((n: any) => ({ id: n.id })))),
      'except() of isNull() of a column that never is': exceptOf(absent),
      'except() of not(isNotNull()) of such a column': exceptOf(() => idsOf(inner((n) => not(n.id.isNotNull())))),
      'except() of and() with such a part': exceptOf(() => idsOf(inner((n) => and(n.id.isNull(), n.label.eq('n'))))),
      'except() of isNull() = true': exceptOf(() => idsOf(inner((n) => n.id.isNull().eq(true)))),
      'except() of a NULL constant': exceptOf(() => inner().select(() => ({ id: constant(null) }))),
      'except() of an inner join on such a part': exceptOf(() =>
        untyped
          .from({ n: 'written_nodes' })
          .innerJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.isNull())
          .select(({ n }: any) => ({ id: n.id })),
      ),
      'except() of a left join that keeps a side left empty': exceptOf(() =>
        untyped
          .from({ n: 'written_nodes' })
          .leftJoin({ m: 'written_nodes' }, ({ n, m }: any) => m.id.eq(n.id))
          .where(({ n }: any) => n.id.isNull())
          .select(({ n }: any) => ({ id: n.id })),
      ),
      'except() of a group that having() leaves out': exceptOf(() =>
        untyped
          .from({ n: 'written_nodes' })
          .groupBy(({ n }: any) => n.id)
          .having(({ n }: any) => n.id.isNull())
          .select(({ n }: any) => ({ id: n.id })),
      ),
      'except() of a derived table that finds nothing': exceptOf(() =>
        untyped.from({ x: absent() }).select(({ x }: any) => ({ id: x.id })),
      ),
      'except() of a union of such queries': exceptOf(() => absent().union(absent)),
      'except() of an intersect() with such a query': exceptOf(() => ids().intersect(absent)),
      'except() of such a query under a name': (t) =>
        t.id.in(
          untyped
            .cte('no', absent)
            .from({ o: 'written' })
            .select(({ o }: any) => ({ id: o.id }))
            .except((d: any) => d.from('no')),
        ),
      'not(in()) of a query that the schema leaves empty': (t) => not(t.id.in(absent())),
      'isNotNull() of a derived table that is joined': (t) =>
        t.id.in(idOfRead(readLinked().where(({ q }: any) => q.id.isNotNull()))),
      'not(isNull()) of a derived table that is joined': (t) =>
        t.id.in(idOfRead(readLinked().where(({ q }: any) => not(q.id.isNull())))),
      'every id in() of a derived table that is joined': (t) =>
        t.id.in(idOfRead(readLinked().where(({ q }: any) => q.id.in(ids())))),
      'not(in()) of nothing over a derived table that is joined': (t) =>
        t.id.in(idOfRead(readLinked().where(({ q }: any) => not(q.id.in(absent()))))),
      'a constant column of a derived table that is joined': (t) =>
        t.id.in(idOfRead(readLinked().where(({ q }: any) => q.one.eq(1)))),
      'isNotNull() of a derived table of a derived table that is joined': (t) =>
        t.id.in(
          idOfRead(
            untyped
              .from({ q: idOfRead(readWritten()) })
              .leftJoin({ l: 'written_links' }, linksOfRead)
              .where(({ q }: any) => q.id.isNotNull()),
          ),
        ),
      'isNotNull() of a union read like a table that is joined': (t) =>
        t.id.in(
          idOfRead(
            untyped
              .from({ q: ids().union(ids) })
              .leftJoin({ l: 'written_links' }, linksOfRead)
              .where(({ q }: any) => q.id.isNotNull()),
          ),
        ),
      'isNotNull() of a named query that is joined': (t) =>
        t.id.in(
          idOfRead(
            untyped
              .cte('every', ids)
              .from({ q: 'every' })
              .leftJoin({ l: 'written_links' }, linksOfRead)
              .where(({ q }: any) => q.id.isNotNull()),
          ),
        ),
      'a having() of a derived table that always holds': (t) =>
        t.id.in(
          idOfRead(
            readWritten()
              .groupBy(({ q }: any) => q.id)
              .having(({ q }: any) => q.id.isNotNull()),
          ),
        ),
      'the depth of a tree that is joined': (t) =>
        t.id.in(
          untyped
            .recursiveCte('tree', {
              start: (d: any) => idOf(d.from({ o: 'written' })),
              next: (d: any) =>
                d
                  .from({ n: 'tree' })
                  .where(({ n }: any) => n.id.eq(0))
                  .select(({ n }: any) => ({ id: n.id })),
              maxDepth: 2,
            })
            .from({ q: 'tree' })
            .leftJoin({ l: 'written_links' }, linksOfRead)
            .where(({ q }: any) => q.depth.lte(9))
            .select(({ q }: any) => ({ id: q.id })),
        ),
      ...ofCombined,
      ...ofRight,
      'coalesce() of a countOf() of such a filter = 0': (t) => (coalesce as any)(links(t, byNone), 5).eq(0),
      'countOf() of such a filter outside a list without 0': (t) => links(t, byNone).notIn([5]),
      'not(in()) of a query with such a has()': (t) =>
        not(t.id.in(idOf(untyped.from({ o: 'written' }).where(({ o }: any) => linked(o, (l) => l.id.isNull()))))),
      'not(has()) with a filter that the schema leaves empty': (t) => not(linked(t, byNone)),
      'has() of such a filter = false': (t) => linked(t, byNone).eq(false),
      'countOf() of such a filter = 0': (t) => links(t, byNone).eq(0),
      '0 = countOf() of such a filter': (t) => (constant(0) as any).eq(links(t, byNone)),
      'countOf() of such a filter below 1': (t) => links(t, byNone).lt(1),
      'countOf() of such a filter in [0]': (t) => links(t, byNone).in([0]),
      'not(exists()) of a correlated query with such a has()': (t) =>
        not(exists(idOf(untyped.from({ o: 'written' }).where(({ o }: any) => and(o.id.eq(t.id), linked(o, byNone)))))),
      'not(exists()) of a correlated query with such a countOf() > 0': (t) =>
        not(exists(idOf(untyped.from({ o: 'written' }).where(({ o }: any) => and(o.id.eq(t.id), links(o, byNone).gt(0)))))),
      'in() of such a query = false': (t) => t.id.in(absent()).eq(false),
      'not(exists()) of a query that the schema leaves empty': () => not(exists(absent())),
      'not(exists()) of a correlated such query': (t) => not(exists(absentFor(t))),
      'not(in()) of a correlated such query': (t) => not(t.id.in(idsOf(absentFor(t)))),
      'a correlated count of such a query = 0': (t) =>
        absentFor(t)
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .asValue()
          .eq(0),
      'coalesce() of the value of such a correlated query': (t) => coalesce(idsOf(absentFor(t)).limit(1).asValue(), 1).eq(1),
      'every id through a left join': (t) => t.id.in(idOf(withLinks())),
      'every id through a left join, with a whereIf() for no value': (t) =>
        t.id.in(idOf(withLinks().whereIf(undefined, ({ l }: any, label: string) => l.label.eq(label)))),
      "every id through a left join, with contains('') of the joined table": (t) =>
        t.id.in(idOf(withLinks().where(({ l }: any) => l.label.contains('')))),
      'every id through a right join to the table': (t) =>
        t.id.in(idOf(untyped.from({ l: 'written_links' }).rightJoin({ o: 'written' }, linksOf))),
      'every id as max() of each group of one id': (t) =>
        t.id.in(grouped().select(({ o }: any, fn: any) => ({ id: fn.max(o.id) }))),
      'every id of a group by it, with a having() that always holds': (t) =>
        t.id.in(idOf(grouped().having((_: any, fn: any) => fn.count().notIn([])))),
      'every id in a coalesce()': (t) =>
        t.id.in(untyped.from({ o: 'written' }).select(({ o }: any) => ({ id: coalesce(o.id, 0) }))),
      'coalesce() of the id in every id': (t) => coalesce(t.id, 0).in(idOf(untyped.from({ o: 'written' }))),
      'every id through a left join, read as a table': (t) =>
        t.id.in(untyped.from({ s: idOf(withLinks()) }).select(({ s }: any) => ({ id: s.id }))),
      'every id of a named query that is joined': (t) =>
        t.id.in(
          idOf(
            untyped
              .cte('every', (d: any) => d.from('written'))
              .from({ o: 'every' })
              .leftJoin({ l: 'written_links' }, linksOf),
          ),
        ),
      'every id as the start of a tree': (t) =>
        t.id.in(
          untyped
            .recursiveCte('tree', {
              start: (d: any) => idOf(d.from({ o: 'written' }).leftJoin({ l: 'written_links' }, linksOf)),
              next: (d: any) =>
                d
                  .from({ n: 'tree' })
                  .where(({ n }: any) => n.id.eq(0))
                  .select(({ n }: any) => ({ id: n.id })),
              maxDepth: 2,
            })
            .from('tree')
            .select((n: any) => ({ id: n.id })),
        ),
      // MySQL has no full join.
      ...(mysql
        ? {}
        : {
            'every id through a full join': (t) =>
              t.id.in(idOf(untyped.from({ o: 'written' }).fullJoin({ l: 'written_links' }, linksOf))),
          }),
      'id in every id, named by all()': (t) =>
        t.id.in(
          untyped.from({ o: 'written' }).select(({ o }: any) => ({
            ...(all as any)(o, {
              except: connections
                .metadata()
                .columns.get('written')!
                .filter((name) => name !== 'id'),
            }),
          })),
        ),
    };

    /** Each leaves out a row by its form, and which it chooses of three. */
    const SOME: Record<string, [(t: any) => unknown, number[]]> = {
      'in() through a left join with a filter on the joined table': [
        (t) => t.id.in(idOf(withLinks().where(({ l }: any) => l.label.eq('x')))),
        [3],
      ],
      'a filter on the column of a derived table that is joined': [
        (t) => t.id.in(idOfRead(readLinked().where(({ q }: any) => q.id.lt(2)))),
        [1],
      ],
      'a filter on what can be NULL in a derived table that is joined': [
        (t) => t.id.in(idOfRead(readLinked().where(({ q }: any) => q.prev.isNotNull()))),
        [1],
      ],
      'a filter on the table joined to a derived one': [
        (t) => t.id.in(idOfRead(readLinked().where(({ l }: any) => l.label.eq('x')))),
        [3],
      ],
      'the rows of a derived table without a joined one': [
        (t) => t.id.in(idOfRead(readLinked().where(({ l }: any) => l.id.isNull()))),
        [1, 2],
      ],
      'or() of a filter on each side of a joined derived table': [
        (t) => t.id.in(idOfRead(readLinked().where(({ q, l }: any) => or(q.id.eq(1), l.label.eq('x'))))),
        [1, 3],
      ],
      'in() of the rows without a joined one': [(t) => t.id.in(idOf(withLinks().where(({ l }: any) => l.id.isNull()))), [1, 2]],
      'in() with or() of a filter on each side of a left join': [
        (t) => t.id.in(idOf(withLinks().where(({ o, l }: any) => or(o.id.eq(1), l.label.eq('x'))))),
        [1, 3],
      ],
      'in() of the groups that have two rows': [
        (t) => t.id.in(idOf(grouped().having((_: any, fn: any) => fn.count().gte(2)))),
        [],
      ],
      'in() through a right join from the table': [
        (t) => t.id.in(idOf(untyped.from({ o: 'written' }).rightJoin({ l: 'written_links' }, linksOf))),
        [3],
      ],
      'in() through an inner join': [
        (t) => t.id.in(idOf(untyped.from({ o: 'written' }).innerJoin({ l: 'written_links' }, linksOf))),
        [3],
      ],
      'in() of another column through a left join': [(t) => t.id.in(withLinks().select(({ o }: any) => ({ x: o.prev }))), [1]],
      'except() of an anti-join': [
        exceptOf(() =>
          untyped
            .from({ n: 'written_nodes' })
            .leftJoin({ m: 'written_nodes' }, ({ n, m }: any) => m.parent_id.eq(n.id))
            .where(({ m }: any) => m.id.isNull())
            .select(({ n }: any) => ({ id: n.id })),
        ),
        [1, 2],
      ],
      'except() of a filter on a column that can be NULL': [exceptOf(() => idsOf(inner((n) => n.parent_id.isNull()))), [1, 2]],
      'has()': [(t) => linked(t), [3]],
      'has() with a filter': [(t) => linked(t, (l) => l.label.eq('x')), [3]],
      'has() with a filter that finds none': [(t) => linked(t, (l) => l.label.eq('y')), []],
      'has() with a filter that is none': [(t) => linked(t, (l) => l.label.contains('')), [3]],
      'has() with a filter that names the row': [(t) => linked(t, () => t.id.lt(3)), []],
      'has() with a filter that holds for none': [(t) => linked(t, none), []],
      'not(has())': [(t) => not(linked(t)), [1, 2]],
      'not(has()) with a filter': [(t) => not(linked(t, (l) => l.label.eq('x'))), [1, 2]],
      'has() = true': [(t) => linked(t).eq(true), [3]],
      'has() = false': [(t) => linked(t).eq(false), [1, 2]],
      'isNull() of has()': [(t) => linked(t).isNull(), []],
      'has() that relates further': [(t) => linked(t, (l) => (has as any)(l, 'written')), [3]],
      'has() through a pivot': [(t) => (has as any)(t, 'written_nodes'), [2]],
      'SQL around has()': [(t) => sql<boolean>`not ${linked(t)}`, [1, 2]],
      'not(has()) with a filter on what can be NULL': [(t) => not(linked(t, (l) => l.seen.isNull())), [1, 2]],
      'countOf() of a filter on what is never NULL': [(t) => links(t, (l) => l.id.isNotNull()).eq(0), [1, 2]],
      'countOf() in a comparison': [(t) => links(t).gt(0), [3]],
      'countOf() of a filter that the schema leaves empty > 0': [(t) => links(t, byNone).gt(0), []],
      'countOf() of such a filter outside a list with 0': [(t) => links(t, byNone).notIn([0, 5]), []],
      'the latest row, asked for under the name of the query that is read': [
        (t) =>
          t.id.in(
            idOfRead(
              readWritten().where(({ q }: any) =>
                not(
                  exists(
                    untyped
                      .from({ w: 'written' })
                      .where(({ w }: any) => w.id.gt(q.id))
                      .select(({ w }: any) => ({ id: w.id })),
                  ),
                ),
              ),
            ),
          ),
        [3],
      ],
      'the latest row of a joined query, asked for under its name': [
        (t) =>
          t.id.in(
            idOfRead(
              readLinked().where(({ q }: any) =>
                not(
                  exists(
                    untyped
                      .from({ w: 'written' })
                      .where(({ w }: any) => w.id.gt(q.id))
                      .select(({ w }: any) => ({ id: w.id })),
                  ),
                ),
              ),
            ),
          ),
        [3],
      ],
      'an outer join under the name of the query that is read': [
        (t) =>
          t.id.in(
            idOfRead(
              readWritten()
                .leftJoin({ w: 'written' }, ({ q, w }: any) => w.id.eq(q.prev))
                .where(({ q, w }: any) => q.id.eq(w.id)),
            ),
          ),
        [1],
      ],
      'countOf() = 0': [(t) => links(t).eq(0), [1, 2]],
      'countOf() in a list': [(t) => links(t, (l) => l.label.eq('x')).in([1, 2]), [3]],
      'countOf() of a column': [(t) => t.id.gt(links(t)), [1, 2, 3]],
      'SQL around countOf()': [(t) => sql<boolean>`${links(t)} > 0`, [3]],
      'exists() that names the row beside has() of its own row': [
        (t) => exists(inner((n) => and(not((has as any)(n, 'children')), n.id.eq(t.id)))),
        [3],
      ],
      'has() of a row in a query, with a filter that names the row': [
        (t) => not(exists(inner((n) => (has as any)(n, 'children', (of: any) => of.where((c: any) => c.id.eq(t.id)))))),
        [1, 2, 3],
      ],
      'countOf() of a row in a query, with a filter that names the row': [
        (t) => exists(inner((n) => (countOf as any)(n, 'children', (of: any) => of.where(() => t.id.lt(3))).eq(0))),
        [1, 2, 3],
      ],
      'in([])': [(t) => t.id.in([]), []],
      "not(contains(''))": [(t) => not(always(t)), []],
      'x <> x': [(t) => t.id.ne(t.id), []],
      'isNull() of a column that never is': [(t) => t.id.isNull(), []],
      'isNotNull() of a column that can be': [(t) => t.prev.isNotNull(), [1]],
      'or() of what never holds and one part': [(t) => or(t.id.in([]), t.id.eq(2)), [2]],
      'and() with one part that is one': [(t) => and(always(t), t.id.lt(3)), [1, 2]],
      'a bare column': [(t) => t.active, [2]],
      'true alone': [(t) => t.active.in([true]), [2]],
      'a column = false': [(t) => t.active.eq(false), [1, 3]],
      'two columns': [(t) => t.id.eq(t.prev), [1]],
      'coalesce()': [(t) => coalesce(t.prev, 5).eq(5), [2, 3]],
      'SQL with a column of the row': [(t) => sql<boolean>`${t.id} % 2 = 1`, [1, 3]],
      'exists() that names the row': [(t) => exists(inner((n) => n.id.eq(t.id))), [3]],
      'exists() that names the row beside a part that is none': [
        (t) => exists(inner((n) => and(n.label.contains(''), n.id.eq(t.id)))),
        [3],
      ],
      'exists() with the row in the `on` of an inner join': [
        (t) =>
          exists(
            untyped
              .from({ n: 'written_nodes' })
              .innerJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.eq(t.id))
              .select(({ n }: any) => ({ id: n.id })),
          ),
        [3],
      ],
      'exists() that names the row and groups': [
        (t) =>
          exists(
            untyped
              .from({ n: 'written_nodes' })
              .where(({ n }: any) => n.id.eq(t.id))
              .groupBy(({ n }: any) => n.label)
              .having((_: any, fn: any) => fn.count().gt(0))
              .select((_: any, fn: any) => ({ n: fn.count() })),
          ),
        [3],
      ],
      'not(exists())': [(t) => not(exists(inner((n) => n.id.eq(t.id)))), [1, 2]],
      'not(in(every id))': [(t) => not(t.id.in(untyped.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id })))), []],
      'in(query)': [(t) => t.id.in(inner().select((n: any) => ({ id: n.id }))), [3]],
      'in(query) that finds nothing': [(t) => t.id.in(inner((n) => n.id.in([])).select((n: any) => ({ id: n.id }))), []],
      'id in other ids of its table': [
        (t) =>
          t.id.in(
            untyped
              .from({ o: 'written' })
              .where(({ o }: any) => o.id.lt(2))
              .select(({ o }: any) => ({ id: o.id })),
          ),
        [1],
      ],
      'id in another column of its table': [
        (t) => t.id.in(untyped.from({ o: 'written' }).select(({ o }: any) => ({ x: o.prev }))),
        [1],
      ],
      'id in a joined query on its table': [
        (t) =>
          t.id.in(
            untyped
              .from({ o: 'written' })
              .innerJoin({ n: 'written_nodes' }, ({ o, n }: any) => n.id.eq(o.id))
              .select(({ o }: any) => ({ id: o.id })),
          ),
        [3],
      ],
      'a correlated value with a part that does not name the row': [
        (t) =>
          coalesce(
            untyped
              .from({ n: 'written_nodes' })
              .where(({ n }: any) => or(n.id.eq(t.id), n.id.eq(99)))
              .select(({ n }: any, fn: any) => ({ x: fn.max(n.id) }))
              .asValue(),
            0,
          ).gt(2),
        [3],
      ],
      'SQL with a column behind a derived table': [
        (t) =>
          exists(
            untyped
              .from({ q: untyped.from({ n: 'written_nodes' }).select(({ n }: any) => ({ x: n.id.eq(t.id) })) })
              .where(({ q }: any) => q.x)
              .select(({ q }: any) => ({ x: q.x })),
          ),
        [3],
      ],
      'a value of a query': [
        (t) =>
          t.id.eq(
            untyped
              .from({ o: 'written' })
              .select(({ o }: any, fn: any) => ({ n: fn.max(o.id) }))
              .asValue(),
          ),
        [3],
      ],
      'not(and()) of two conditions on columns': [(t) => not(and(t.id.eq(1), t.name.eq('a'))), [2, 3]],
      'not(or()) with a query that does not name the row': [(t) => not(or(t.id.eq(1), nothing())), [2, 3]],
      'not(or()) of a negation and a part that names no column': [(t) => not(or(not(t.id.eq(1)), sql<boolean>`${false}`)), [1]],
      'two negations of and() with a part that names no column': [(t) => not(not(never(t))), []],
      // The only column of the row stands in one place of a query.
      'the row in a derived source': [
        (t) =>
          untyped
            .from({ q: inner((n) => n.id.eq(t.id)).select((n: any) => ({ id: n.id })) })
            .select(({ q }: any) => ({ id: q.id }))
            .limit(1)
            .asValue()
            .eq(3),
        [3],
      ],
      'the row in having': [
        (t) =>
          untyped
            .from({ n: 'written_nodes' })
            .having((_: any, fn: any) => fn.count().lt(t.id))
            .select((_: any, fn: any) => ({ n: fn.count() }))
            .asValue()
            .eq(1),
        [2, 3],
      ],
      'the row in groupBy': [
        (t) =>
          untyped
            .from({ n: 'written_nodes' })
            .groupBy(({ n }: any) => n.id.eq(t.id))
            .select((_: any, fn: any) => ({ x: fn.count() }))
            .limit(1)
            .asValue()
            .eq(1),
        [1, 2, 3],
      ],
      'the row in the `on` of a join': [
        (t) =>
          untyped
            .from({ n: 'written_nodes' })
            .innerJoin({ m: 'written_nodes' }, ({ m }: any) => m.id.eq(t.id))
            .select(({ n }: any) => ({ id: n.id }))
            .limit(1)
            .asValue()
            .eq(3),
        [3],
      ],
      'the row as the value a query selects': [
        (t) =>
          inner()
            .select(() => ({ x: t.id }))
            .limit(1)
            .asValue()
            .eq(3),
        [3],
      ],
      'the row in an aggregated output under exists()': [
        (t) =>
          sql<boolean>`${exists(
            untyped
              .from({ n: 'written_nodes' })
              .having((_: any, fn: any) => fn.count().gt(0))
              .select(({ n }: any, fn: any) => ({ x: fn.max(coalesce(n.id, t.id)) })),
          )}`,
        [1, 2, 3],
      ],
      'the row in a grouped aggregate behind an offset': [
        (t) =>
          sql<boolean>`${exists(
            untyped
              .from({ n: 'written_nodes' })
              .groupBy(({ n }: any) => n.id)
              .select(({ n }: any, fn: any) => ({ x: fn.max(coalesce(n.id, t.id)) }))
              .limit(5)
              .offset(1),
          )}`,
        [],
      ],
      'the row in the order of a value with a limit': [
        (t) =>
          coalesce(
            untyped
              .from({ o: 'written' })
              .orderBy(({ o }: any) => o.id.eq(t.id), 'desc')
              .select(({ o }: any) => ({ id: o.id }))
              .limit(1)
              .asValue(),
            0,
          ).eq(2),
        [2],
      ],
      'the row in an aggregate': [
        (t) =>
          inner()
            .select((n: any, fn: any) => ({ x: fn.max(coalesce(t.id, n.id)) }))
            .asValue()
            .eq(3),
        [3],
      ],
      'the row in the query of in()': [
        (t) =>
          sql<boolean>`${coalesce(sql<number>`3`, 3).in(inner((n) => or(n.id.eq(t.id), n.id.gt(99))).select((n: any) => ({ id: n.id })))}`,
        [3],
      ],
    };

    const three = async () => {
      await untyped
        .insertInto('written')
        .values([
          { id: 1, name: 'a', prev: 1, active: false },
          { id: 2, name: 'b', active: true, prev: null },
          { id: 3, name: 'c', active: false, prev: null },
        ])
        .run();
      await db.insertInto('written_nodes').values({ id: 3, label: 'n' }).run();
      await db
        .insertInto('written_links')
        .values([
          { written_id: 3, label: 'x' },
          { written_id: null, label: 'y' },
        ])
        .run();
      await db.insertInto('written_pairs').values({ written_id: 2, node_id: 3 }).run();
    };

    it.each(Object.entries(EVERY))('refuses %s, alone and beside another such call', async (_, condition) => {
      await three();
      for (const write of [untyped.deleteFrom('written'), untyped.update('written').set({ views: 1 })])
        for (const chosen of [write.where(condition), write.where(condition).where(always)])
          await refuses(() => chosen.run(), /^The condition of this (update|delete) may hold for every row of "written"/);
      expect(await names()).toEqual(['a', 'b', 'c']);
      // Beside one that leaves out rows it is allowed.
      expect(
        await untyped
          .deleteFrom('written')
          .where(condition)
          .where((t: any) => t.id.in([]))
          .run(),
      ).toBe(0);
      expect(await names()).toEqual(['a', 'b', 'c']);
    });

    it.each(Object.entries(SOME))('takes %s', async (_, [condition, ids]) => {
      await three();
      expect(await untyped.update('written').set({ views: 77 }).where(condition).run()).toBe(ids.length);
      expect((await numbers()).filter(({ views }) => views === 77).map(({ id }) => id)).toEqual(ids);
      expect(await untyped.deleteFrom('written').where(condition).run()).toBe(ids.length);
      expect((await numbers()).map(({ id }) => id)).toEqual([1, 2, 3].filter((id) => !ids.includes(id)));
    });

    it('refuses no condition at all, and what is none', async () => {
      await three();
      await refuses(
        () => untyped.deleteFrom('written').run(),
        'This delete has no condition and would delete every row of "written": call where(), or all() where every row is meant.',
      );
      await refuses(
        () => untyped.update('written').set({ views: 1 }).run(),
        'This update has no condition and would change every row of "written"',
      );
      for (const given of [undefined, true, null, 1, 'id = 1'])
        await refuses(
          () =>
            untyped
              .deleteFrom('written')
              .where(() => given)
              .run(),
          'where() takes a condition: the callback returned',
        );
      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .where((t: any) => t.id)
            .run(),
        'where() takes a condition, and written.id holds whole numbers',
      );
      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .where((t: any) => t)
            .run(),
        'is a source',
      );
      // A table without a column that can be NULL.
      await refuses(
        () =>
          untyped
            .deleteFrom('written_alone')
            .where((t: any) => t.id.isNotNull())
            .run(),
        'The condition of this delete may hold for every row of "written_alone"',
      );
      expect('whereIf' in db.deleteFrom('written')).toBe(false);
      expect(await names()).toEqual(['a', 'b', 'c']);
    });

    it('all() is every row, and never beside where()', async () => {
      await three();
      const both = 'all() says that every row is meant, and where() that some are';

      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .all()
            .where((t: any) => t.id.eq(1))
            .run(),
        both,
      );
      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .where((t: any) => t.id.eq(1))
            .all()
            .run(),
        both,
      );
      expect(await db.update('written').set({ views: 1 }).all().all().run()).toBe(3);
      expect(await db.deleteFrom('written').all().run()).toBe(3);
    });

    it('a write that is built further leaves the one before it as it was', async () => {
      await three();
      const all = db.deleteFrom('written');
      const first = all.where((t) => t.id.eq(1));

      first.where((t) => t.id.in([]));
      await refuses(() => all.run(), 'has no condition');
      expect(await first.run()).toBe(1);
      expect(await names()).toEqual(['b', 'c']);
    });
  });

  describe('a secret', () => {
    const D9 = /^\[marmeon:D9\] .* The query was not sent\.$/s;
    const holds = (id: number, token: string) =>
      db
        .from('written')
        .where((t) => and(t.id.eq(id), t.token.equalsHash(token)))
        .rows();
    const other = (choose: (o: any) => any, condition?: (o: any) => any) => {
      const from = untyped.from({ o: 'written' });

      return (condition ? from.where(({ o }: any) => condition(o)) : from)
        .select(({ o }: any) => ({ x: choose(o) }))
        .limit(1)
        .asValue();
    };

    beforeEach(async () => {
      await db
        .insertInto('written')
        .values([
          { id: 1, name: 'a', token: HASH },
          { id: 2, name: 'b', token: null },
        ])
        .run();
    });

    /** Each would put a secret, or what one decides, where everyone reads it. */
    const INTO_PLAIN: Record<string, (t: any) => unknown> = {
      'as it is': (t) => t.token,
      'with reveal()': (t) => t.token.reveal(),
      'in coalesce()': (t) => coalesce(t.token.reveal(), 'none'),
      'as the fallback of coalesce()': (t) => coalesce(t.note, t.token.reveal()),
      'in SQL': (t) => sql<string>`upper(${t.token.reveal()})`,
      'in SQL, unasked': (t) => sql<string>`upper(${t.token})`,
      'from a query': () => other((o) => o.token.reveal()),
      'from a query, unasked': () => other((o) => o.token),
      'from a query of a query': () =>
        untyped
          .from({ q: untyped.from({ o: 'written' }).select(({ o }: any) => ({ x: o.token.reveal() })) })
          .select(({ q }: any) => ({ y: q.x.reveal() }))
          .limit(1)
          .asValue(),
      'in the condition of a query': () =>
        other(
          (o) => o.name,
          (o) => o.token.reveal().gt('g'),
        ),
      'in the condition of a query, for a largest value': () =>
        untyped
          .from({ o: 'written' })
          .where(({ o }: any) => o.token.reveal().gt('g'))
          .select(({ o }: any, fn: any) => ({ n: fn.max(o.name) }))
          .asValue(),
      'in the order of a query': () =>
        untyped
          .from({ o: 'written' })
          .orderBy(({ o }: any) => o.token.reveal())
          .select(({ o }: any) => ({ n: o.name }))
          .limit(1)
          .asValue(),
      'under exists()': (t) =>
        sql<string>`case when ${exists(
          untyped
            .from({ o: 'written' })
            .where(({ o }: any) => o.token.reveal().eq(t.name))
            .select(({ o }: any) => ({ id: o.id })),
        )} then 'x' end`,
    };

    it.each(Object.entries(INTO_PLAIN))('does not go into a plain column: %s', async (_, value) => {
      await refuses(
        () =>
          untyped
            .update('written')
            .set((t: any) => ({ note: value(t) }))
            .where((t: any) => t.id.eq(2))
            .run(),
        D9,
      );
      // An insert has no row of its own to read.
      if (value.length === 0)
        await refuses(
          () =>
            untyped
              .insertInto('written')
              .values({ id: 9, name: 'c', note: value(undefined) })
              .run(),
          D9,
        );
      expect(
        (
          await db
            .from('written')
            .where((t) => t.note.ne('none'))
            .rows()
        ).length,
      ).toBe(0);
    });

    it('says where it may go', async () => {
      await refuses(
        () =>
          untyped
            .update('written')
            .set((t: any) => ({ note: t.token.reveal() }))
            .where((t: any) => t.id.eq(1))
            .run(),
        '[marmeon:D9] written.token is asked for with reveal(), and this query writes it, or what it decides, into a column that is not secret, which everyone who reads that one could see. A secret goes only into a secret column. The query was not sent.',
      );
      await refuses(
        () =>
          untyped
            .update('written')
            .set(() => ({ token: other((o) => o.token) }))
            .where((t: any) => t.id.eq(2))
            .run(),
        '[marmeon:D9] written.token is a secret column, and this query writes it into a secret column without asking. Ask for it with reveal(). The query was not sent.',
      );
    });

    it('goes into a secret column when it is asked for', async () => {
      const token = other(
        (o) => o.token.reveal(),
        (o) => o.id.eq(1),
      );

      expect(
        await untyped
          .update('written')
          .set({ token })
          .where((t: any) => t.id.eq(2))
          .run(),
      ).toBe(1);
      expect(await holds(2, HASH)).toHaveLength(1);
      await untyped
        .insertInto('written')
        .values({ id: 3, name: 'c', token: coalesce(token, 'none') })
        .run();
      expect(await holds(3, HASH)).toHaveLength(1);
      await untyped
        .update('written')
        .set((t: any) => ({ token: sql`concat(${t.token.reveal()}, 'x')` }))
        .where((t: any) => t.id.eq(2))
        .run();
      expect(await holds(2, `${HASH}x`)).toHaveLength(1);
      // A plain value may become one.
      await untyped
        .update('written')
        .set((t: any) => ({ token: t.name }))
        .where((t: any) => t.id.eq(3))
        .run();
      expect(
        await db
          .from('written')
          .where((t) => t.token.reveal().eq('c'))
          .rows(),
      ).toHaveLength(1);
    });

    it('the answer of equalsHash() may be written', async () => {
      await db
        .update('written')
        .set((t) => ({ active: t.token.equalsHash(HASH) }))
        .all()
        .run();
      expect(
        (
          await db
            .from('written')
            .orderBy((t) => t.id)
            .rows()
        ).map(({ active }) => active),
      ).toEqual([true, false]);
    });

    it('chooses rows only when it is asked for', async () => {
      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .where((t: any) => t.token.eq(HASH))
            .run(),
        '[marmeon:D9] written.token is a secret column, and this query has a condition on it without asking. Compare a hash with equalsHash(), or ask for the column with reveal(). The query was not sent.',
      );
      await refuses(
        () =>
          untyped
            .deleteFrom('written')
            .where((t: any) => sql`${t.token} is null`)
            .run(),
        D9,
      );
      expect(
        await db
          .deleteFrom('written')
          .where((t) => t.token.reveal().isNull())
          .run(),
      ).toBe(1);
      expect(await names()).toEqual(['a']);
    });
  });

  describe('returning()', () => {
    it('gives the written rows, or is refused on MySQL before it is sent', async () => {
      const insert = () =>
        db
          .insertInto('written')
          .values([
            {
              id: 1,
              name: 'a',
              price: '1.5',
              seen_at: '2026-10-01T14:00:00+02:00',
              data: '{"a":1}',
              active: true,
              raw: new Uint8Array([1]),
            },
            { id: 2, name: 'b' },
          ])
          .returning((t) => ({
            id: t.id,
            views: t.views,
            price: t.price,
            at: t.seen_at,
            data: t.data,
            active: t.active,
            big: t.views.gt(6),
            more: sql<number>`${t.views} + ${1}`,
          }));

      if (mysql) {
        await refuses(() => insert().rows(), 'MySQL has no returning, so the query was not sent');
        await refuses(
          () =>
            db
              .update('written')
              .set({ views: 1 })
              .all()
              .returning((t) => ({ id: t.id }))
              .first(),
          'insert() and update()',
        );
        await refuses(
          () =>
            db
              .deleteFrom('written')
              .all()
              .returning((t) => ({ id: t.id }))
              .firstOrThrow(),
          'MySQL has no returning',
        );

        return;
      }

      expect((await insert().rows()).toSorted((a, b) => a.id - b.id)).toEqual([
        { id: 1, views: 7, price: '1.50', at: '2026-10-01T12:00:00.000Z', data: { a: 1 }, active: true, big: true, more: 8 },
        { id: 2, views: 7, price: null, at: null, data: null, active: true, big: true, more: 8 },
      ]);
      const update = db.update('written').set((t) => ({ views: sql<number>`${t.views} * 2`, prev: t.views }));

      expect(
        await update
          .where((t) => t.id.eq(1))
          .returning((t) => ({ views: t.views, prev: t.prev }))
          .rows(),
      ).toEqual([{ views: 14, prev: 7 }]);
      expect(
        await update
          .where((t) => t.id.eq(9))
          .returning((t) => ({ id: t.id }))
          .first(),
      ).toBe(undefined);
      await expect(
        update
          .where((t) => t.id.eq(9))
          .returning((t) => ({ id: t.id }))
          .firstOrThrow(),
      ).rejects.toThrow('firstOrThrow() found no row: nothing was written');
      // Also beside a copy of the table.
      const most = db
        .from({ o: 'written' })
        .select(({ o }, fn) => ({ n: fn.max(o.views) }))
        .asValue();

      expect(
        await db
          .update('written')
          .set({ prev: most })
          .where((t) => t.id.eq(2))
          .returning((t) => ({ prev: t.prev }))
          .firstOrThrow(),
      ).toEqual({ prev: 14 });
      expect(
        (
          await db
            .deleteFrom('written')
            .all()
            .returning((t) => ({ id: t.id, name: t.name }))
            .rows()
        ).toSorted((a, b) => a.id - b.id),
      ).toEqual([
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
      ]);
      expect(await names()).toEqual([]);
    });

    if (!mysql) {
      it.each([
        ['ratio', 0.1],
        ['born_on', '1815-12-10'],
        ['ref', REF],
        ['raw', new Uint8Array([0, 1, 255])],
      ] as const)('gives %s in a form that finds its row again', async (column, value) => {
        const [row] = await untyped
          .insertInto('written')
          .values({ id: 1, name: 'a', [column]: value })
          .returning((t: any) => ({ x: t[column] }))
          .rows();

        expect(row.x instanceof Uint8Array ? [...row.x] : row.x).toEqual(value instanceof Uint8Array ? [...value] : value);
        // SQLite compares no float.
        if (sqlite && column === 'ratio') return;
        expect(
          await untyped
            .update('written')
            .set({ name: 'b' })
            .where((t: any) => t[column].eq(row.x))
            .run(),
        ).toBe(1);
      });

      it('refuses to give a bigint beyond 2^53, as a read does', async () => {
        const insert = db.insertInto('written').values({ id: 1, name: 'a', big: 2n ** 53n + 1n });

        await expect(insert.returning((t) => ({ big: t.big })).rows()).rejects.toThrow(RangeError);
      });

      it('gives the rows of an insert in several statements together', async () => {
        const rows = await db
          .insertInto('written')
          .values([
            { id: 1, name: 'a' },
            { id: 2, name: 'b', views: 1 },
            { id: 3, name: 'c' },
          ])
          .returning((t) => ({ id: t.id, views: t.views }))
          .rows();

        expect(rows.toSorted((a, b) => a.id - b.id)).toEqual([
          { id: 1, views: 7 },
          { id: 2, views: 1 },
          { id: 3, views: 7 },
        ]);
      });

      it('gives a secret only when it is asked for', async () => {
        const insert = untyped.insertInto('written').values({ id: 1, name: 'a', token: HASH });

        for (const choose of [(t: any) => ({ x: t.token }), (t: any) => ({ x: sql`${t.token}` })])
          await refuses(() => insert.returning(choose).rows(), /D9|is no expression/);
        expect(await insert.returning((t: any) => ({ x: t.token.reveal(), hit: t.token.equalsHash(HASH) })).rows()).toEqual([
          { x: HASH, hit: true },
        ]);
      });

      it.each<[string, (t: any) => unknown, string]>([
        [
          'a query',
          () => ({
            n: untyped
              .from({ o: 'written' })
              .select((_: any, fn: any) => ({ n: fn.count() }))
              .asValue(),
          }),
          'A query in it would see the tables before the write',
        ],
        ['a query under exists()', () => ({ n: exists(untyped.from('written_nodes')) }), 'A query in it would see'],
        ['a query in SQL', () => ({ n: sql`${untyped.from('written_nodes')} is null` }), 'A query in it would see'],
        ['nothing', () => ({}), 'returning() takes at least one column'],
        ['the row itself', (t) => t, 'is a source'],
        ['a list', (t) => [t.id], 'returning() takes an object of the columns to read: the callback returned a list'],
        ['a column it has not', (t) => ({ x: t.nope }), 'no column "nope"'],
        ['a reserved name', (t) => ({ __marmeon_x: t.id }), 'the name is reserved'],
      ])('refuses %s', async (_, columns, message) => {
        await refuses(() => untyped.insertInto('written').values({ name: 'a' }).returning(columns).rows(), message);
      });
    }
  });

  describe('a call', () => {
    const chosen = () => untyped.deleteFrom('written').where((t: any) => t.id.eq(1));

    it.each<[string, () => unknown, string]>([
      [
        'where()',
        () =>
          untyped.deleteFrom('written').where(
            (t: any) => t.id.gt(0),
            (t: any) => t.id.eq(1),
          ),
        'where() takes one condition: call it again, or join them with and(). The query was not sent.',
      ],
      ['all()', () => untyped.deleteFrom('written').all(false), 'all() takes no argument: it is where() that takes a condition.'],
      [
        'values()',
        () => untyped.insertInto('written').values({ name: 'a' }, { name: 'b' }),
        'values() takes one row or one list of rows. The query was not sent.',
      ],
      [
        'set()',
        () => untyped.update('written').set({ name: 'a' }, { views: 1 }),
        'set() takes one object or one callback. The query was not sent.',
      ],
      [
        'returning() of an insert',
        () =>
          untyped
            .insertInto('written')
            .values({ name: 'a' })
            .returning((t: any) => ({ id: t.id }), 'name'),
        'returning() takes one callback. The query was not sent.',
      ],
      [
        'returning() of a delete',
        () =>
          chosen().returning(
            (t: any) => ({ id: t.id }),
            (t: any) => ({ name: t.name }),
          ),
        'returning() takes one callback. The query was not sent.',
      ],
    ])('takes one argument: %s', async (_, make, message) => {
      await refuses(async () => void make(), message);
    });
  });

  describe('on the connection', () => {
    it('is taken back with the transaction it runs in, together with a write of Kysely', async () => {
      const kysely = connections.get<any>();

      await expect(
        connections.transaction(async () => {
          await db
            .insertInto('written')
            .values([
              { id: 1, name: 'a' },
              { id: 2, name: 'b', views: 1 },
            ])
            .run();
          await kysely.insertInto('written').values({ id: 3, name: 'c' }).execute();
          await db
            .update('written')
            .set({ name: 'x' })
            .where((t) => t.id.eq(3))
            .run();
          expect(await names()).toEqual(['a', 'b', 'x']);
          throw new Error('back');
        }),
      ).rejects.toThrow('back');
      expect(await names()).toEqual([]);
    });

    it('runs on the handle of a transaction', async () => {
      await connections.transaction(async (trx) => {
        const inside = databaseOf<WrittenTables>(trx as any);

        expect(
          await inside
            .insertInto('written')
            .values([
              { id: 1, name: 'a' },
              { id: 2, name: 'b', views: 1 },
            ])
            .run(),
        ).toBe(2);
        expect(
          await inside
            .deleteFrom('written')
            .where((t) => t.id.eq(1))
            .run(),
        ).toBe(1);
      });
      expect(await names()).toEqual(['b']);
    });

    it('keeps the order of statements of a transaction that are not awaited', async () => {
      await connections.transaction(async () => {
        const rename = (from: string, to: string) =>
          db
            .update('written')
            .set({ name: to })
            .where((t) => t.name.eq(from))
            .run();

        expect(await Promise.all([people({}), rename('p1', 'x'), rename('x', 'y')])).toEqual([1, 1, 1]);
      });
      expect(await names()).toEqual(['y']);
    });

    it('sends no row before every row is checked, also while the schema is not known yet', async () => {
      const loaded = unfresh(connections);

      try {
        await expect(
          untyped
            .insertInto('written')
            .values([{ name: 'c' }, { name: 'd', nope: 1 }])
            .run(),
        ).rejects.toThrow('has no column "nope"');
      } finally {
        loaded();
      }

      expect(log.filter((event) => event.sql.startsWith('insert'))).toEqual([]);
    });

    it('checks as strictly while the schema is not known yet', async () => {
      await people({}, {}, {});
      log.length = 0;
      const fresh = unfresh(connections);

      try {
        const writes: [() => Promise<unknown>, string][] = [
          [
            () =>
              untyped
                .insertInto('written')
                .values([{ name: 'c' }, { name: 'd', nope: 1 }])
                .run(),
            'The table "written" has no column "nope"',
          ],
          [() => untyped.insertInto('nope').values({ a: 1 }).run(), 'There is no table "nope"'],
          [
            () =>
              untyped
                .update('written')
                .set((t: any) => ({ note: t.token.reveal() }))
                .all()
                .run(),
            '[marmeon:D9] written.token is asked for with reveal(), and this query writes it, or what it decides, into a column that is not secret',
          ],
          [
            () =>
              untyped
                .deleteFrom('written')
                .where((t: any) => t.id.isNotNull())
                .run(),
            'The condition of this delete may hold for every row of "written"',
          ],
        ];

        for (const [write, message] of writes) await expect(write()).rejects.toThrow(message);
        expect(log.filter((event) => /^(insert|update|delete)/.test(event.sql))).toEqual([]);
        expect(
          await db
            .insertInto('written')
            .values([
              { id: 7, name: 'c' },
              { id: 8, name: 'd', views: 1 },
            ])
            .run(),
        ).toBe(2);
        expect(
          await db
            .update('written')
            .set((t) => ({ views: sql<number>`${t.views} + 1`, prev: t.views }))
            .where((t) => t.id.eq(8))
            .run(),
        ).toBe(1);
        expect(
          await db
            .deleteFrom('written')
            .where((t) => t.id.lt(4))
            .run(),
        ).toBe(3);
      } finally {
        fresh();
      }

      expect(await numbers()).toEqual([
        { id: 7, views: 7, prev: null, last: null },
        { id: 8, views: 2, prev: 1, last: null },
      ]);
    });

    it('is never awaited, turned into JSON or run as a statement of its own', async () => {
      const start = db.insertInto('written');
      const writes: [object, string][] = [
        [start, 'values() first, then run()'],
        [db.update('written'), 'set() and where() first, then run()'],
        [start.values({ name: 'a' }), 'run()'],
        [db.deleteFrom('written').all(), 'run()'],
        [start.values({ name: 'a' }).returning((t) => ({ id: t.id })), 'rows(), first() or firstOrThrow()'],
      ];

      for (const [write, runs] of writes) {
        await refuses(async () => write, `An insert, update or delete does not run by itself: call ${runs}.`);
        expect(() => JSON.stringify({ write })).toThrow('cannot be turned into JSON: run it, and pass what it gave');
        await refuses(() => untyped.run(write), 'cannot be a part of another query');
        await refuses(
          () => connections.get<any>().updateTable('written').set({ name: write }).execute(),
          'the query from `@marmeon/database`',
        );
        await refuses(
          () =>
            untyped
              .from('written')
              .where(() => exists(write as any))
              .rows(),
          'cannot be a part of another query',
        );
        await refuses(() => untyped.from({ w: write }), 'An insert, update or delete cannot be a part of another query');
        expect(() => new (write.constructor as any)()).toThrow('The objects of a query are made by its methods');
      }

      expect(await names()).toEqual([]);
    });

    it.each(['insertInto', 'update', 'deleteFrom'])('%s() takes one name of a table', async (method) => {
      const start = (table: unknown) => {
        const begun = untyped[method](table);

        return method === 'insertInto' ? begun.values({ id: 1 }) : method === 'update' ? begun.set({ id: 1 }).all() : begun.all();
      };

      for (const table of [undefined, { w: 'written' }, ['written'], 5])
        await refuses(() => start(table).run(), `${method}() takes the name of one table`);
      await refuses(() => start(untyped.from('written')).run(), 'A query cannot be used as a value');
      await refuses(() => start('Written').run(), 'Did you mean "written"?');
      await refuses(() => start('written as w').run(), 'There is no table "written as w"');
      await refuses(() => start('written"; delete from "written').run(), 'There is no table');
    });
  });
});

describe.each(drivers)('a column of a type the builder does not know, on %s', (driver) => {
  interface Odd {
    odd: { id: number; a: string | null; also_a: string | null; b: string | null };
  }
  /** Two types of each database that the builder has no class for, and a value both take. */
  const [first, second, given] = {
    sqlite: ['money', 'interval', '1'],
    pgsql: ['inet', 'cidr', '10.0.0.1/32'],
    mysql: ['time', 'year', '2020'],
  }[driver] as [string, string, string];
  let connections: Connections;
  let close: () => Promise<void>;
  let db: ReturnType<typeof databaseOf<Odd>>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await kyselySql
      .raw(`create table odd (id integer primary key, a ${first}, also_a ${first}, b ${second})`)
      .execute(connections.get());
    db = databaseOf<Odd>(connections);
  });
  afterAll(() => close());

  // The builder compares no value of such a column, so a condition only asks for NULL.
  it('takes a value and a value of a query in set(), and gives it back', async () => {
    const untyped: any = db;
    const one = (t: any) => t.id.eq(2);

    await untyped.insertInto('odd').values({ id: 2 }).run();
    expect(await untyped.update('odd').set({ a: given }).where(one).run()).toBe(1);
    expect(
      await untyped
        .update('odd')
        .set({
          also_a: untyped
            .from({ o: 'odd' })
            .where(({ o }: any) => o.id.eq(2))
            .select(({ o }: any) => ({ x: o.a }))
            .limit(1)
            .asValue(),
        })
        .where((t: any) => and(one(t), t.a.isNotNull()))
        .run(),
    ).toBe(1);
    if (driver !== 'mysql') {
      const [row] = await untyped
        .update('odd')
        .set({ a: given })
        .where(one)
        .returning((t: any) => ({ a: t.a, also_a: t.also_a }))
        .rows();

      expect(row.also_a).toEqual(row.a);
      expect(
        await untyped
          .deleteFrom('odd')
          .where((t: any) => and(one(t), t.also_a.isNotNull()))
          .run(),
      ).toBe(1);
    } else {
      expect(
        await untyped
          .deleteFrom('odd')
          .where((t: any) => and(one(t), t.also_a.isNotNull()))
          .run(),
      ).toBe(1);
    }
  });

  it('takes a value and a column of the same type, and no column of another', async () => {
    const log: QueryEvent[] = [];

    await db.insertInto('odd').values({ id: 1, a: given }).run();
    expect(
      await db
        .update('odd')
        .set((t) => ({ also_a: t.a }))
        .where((t) => t.id.eq(1))
        .run(),
    ).toBe(1);
    expect(
      await db
        .from('odd')
        .select((t) => ({ same: sql<boolean>`${t.a} = ${t.also_a}` }))
        .rows(),
    ).toEqual([{ same: driver === 'pgsql' ? true : 1 }]);
    const stop = connections.onQuery((event) => void log.push(event));

    try {
      await expect(async () =>
        db
          .update('odd')
          .set((t) => ({ b: t.a }))
          .where((t) => t.id.eq(1))
          .run(),
      ).rejects.toThrow(
        'odd.b holds values of another type and cannot take odd.a, which gives values of another type, so the query was not sent.',
      );
    } finally {
      stop();
    }

    expect(log).toEqual([]);
  });
});
