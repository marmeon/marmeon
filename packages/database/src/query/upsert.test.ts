import { inspect } from 'node:util';
import { sql as kyselySql, type CompiledQuery } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import { catalogRunnerOn } from '../catalog-path.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { isUniqueViolation, uniqueViolationColumns } from '../errors.ts';
import { introspect } from '../introspection.ts';
import { migrated, type UpsertedTables } from './__fixtures__/written.ts';
import { coalesce, databaseOf, sql } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const REF = '019a0000-0000-7000-8000-0000000000cd';
const BEYOND = 2n ** 53n + 1n;
/** NULL as a computed value, which is not refused before it is sent. */
const kyselyNull = sql`null`;

/** The same numbers in every run (mulberry32). */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed;

  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

describe.each(drivers)('insert or update on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: ReturnType<typeof databaseOf<UpsertedTables>>;
  /** What a caller without types can write. */
  let untyped: any;
  let log: QueryEvent[];
  let stop: () => void;
  const mysql = driver === 'mysql';
  const sqlite = driver === 'sqlite';

  beforeAll(async () => {
    ({ connections, close } = await migrated(driver, 'upserted', 'upsert'));
    db = databaseOf<UpsertedTables>(connections);
    untyped = db;
  });
  afterAll(() => close());
  beforeEach(async () => {
    stop?.();
    for (const table of ['upserted', 'upserted_pairs', 'upserted_keys', 'upserted_kept'] as const)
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

  const seed = (...rows: object[]) => untyped.insertInto('upserted').values(rows).run() as Promise<number>;
  const byEmail = (rows: object | object[], set: (t: any, x: any) => object = (_, x) => ({ visits: x.visits })) =>
    untyped
      .insertInto('upserted')
      .values(rows)
      .onConflict((t: any) => t.email)
      .doUpdate(set);
  const people = () =>
    untyped
      .from('upserted')
      .orderBy((t: any) => t.email)
      .select((t: any) => ({ email: t.email, code: t.code, name: t.name, visits: t.visits, last: t.last }))
      .rows() as Promise<{ email: string; code: number | null; name: string | null; visits: number; last: number | null }[]>;
  const who = async (...columns: ('email' | 'code' | 'name' | 'visits' | 'last')[]) =>
    (await people()).map((row) => columns.map((column) => row[column]));

  describe('the row that is there', () => {
    // SQLite keeps all digits of a double, where the others round to those of the column. MySQL takes no query of this table here.
    it.runIf(driver !== 'mysql')('gets a whole number where sql of a query gives a fraction', async () => {
      await seed({ email: 'a', visits: 1 });
      await byEmail({ email: 'a', visits: 0 }, () => ({
        visits: untyped
          .from({
            q: untyped
              .from({ u: 'upserted' })
              .select(() => ({ x: sql`2.6` }))
              .limit(1),
          })
          .orderBy(({ q }: any) => q.x)
          .select(({ q }: any) => ({ x: q.x }))
          .limit(1)
          .asValue(),
      })).run();

      expect(await who('visits')).toEqual([[3]]);
    });

    it('is changed, a new one is inserted, and both are counted', async () => {
      await seed({ email: 'a', visits: 1, name: 'A' });
      const written = await db
        .insertInto('upserted')
        .values([
          { email: 'b', visits: 5, name: 'B', code: null },
          { email: 'a', visits: 4, name: 'AA', code: null },
        ])
        .onConflict((t) => t.email)
        .doUpdate((_, excluded) => ({ visits: excluded.visits }))
        .run();

      expect(written).toBe(2);
      expect(await who('email', 'visits', 'name')).toEqual([
        ['a', 4, 'A'],
        ['b', 5, 'B'],
      ]);
      // A row that keeps its values counts too, also where MySQL counts what changed.
      expect(await byEmail([{ email: 'a', visits: 4 }]).run()).toBe(1);
      expect(await byEmail([]).run()).toBe(0);
    });

    it('is found by its primary key and by a key of two columns, in any order', async () => {
      await db.insertInto('upserted_pairs').values({ id: 7, team: 'x', member: 1, n: 1 }).run();
      const pair = (id: number | undefined, member: number, n: number) => ({ id, team: 'x', member, n });

      await db
        .insertInto('upserted_pairs')
        .values([pair(undefined, 1, 2), pair(undefined, 2, 3)])
        .onConflict((t) => [t.member, t.team])
        .doUpdate((_, x) => ({ n: x.n }))
        .run();
      await db
        .insertInto('upserted_pairs')
        .values(pair(7, 9, 4))
        .onConflict((t) => t.id)
        .doUpdate((_, x) => ({ member: x.member }))
        .run();

      expect(
        await db
          .from('upserted_pairs')
          .orderBy((t) => t.member)
          .select((t) => ({ member: t.member, n: t.n }))
          .rows(),
      ).toEqual([
        { member: 2, n: 3 },
        { member: 9, n: 2 },
      ]);
    });

    it('is read as it was, in whatever order the columns are named', async () => {
      await seed({ email: 'a', visits: 3, last: 1, code: 5 });
      await byEmail({ email: 'a', visits: 10, last: 20 }, (t, x) => ({
        visits: sql`${t.visits} + ${x.visits}`,
        last: t.visits,
      })).run();
      expect(await who('visits', 'last')).toEqual([[13, 3]]);
      await byEmail({ email: 'a', visits: 10, last: 20 }, (t) => ({ last: sql`${t.visits} + 1`, visits: 2 })).run();
      expect(await who('visits', 'last')).toEqual([[2, 14]]);
      // The row that was to be inserted never changes: it is no reason to order anything.
      await byEmail({ email: 'a', visits: 10, last: 20 }, (_, x) => ({ last: x.visits, visits: x.last })).run();
      expect(await who('visits', 'last')).toEqual([[20, 10]]);

      const swap = () => byEmail({ email: 'a', visits: 1 }, (t) => ({ last: t.visits, visits: coalesce(t.last, 0) })).run();

      if (mysql) await refuses(swap, 'MySQL carries out the assignments of doUpdate() one after the other');
      else {
        await swap();
        expect(await who('visits', 'last')).toEqual([[10, 20]]);
      }
    });

    it('takes a value, null, an expression over both rows and a query on another table', async () => {
      await seed({ email: 'a', visits: 3, name: 'A', last: 1 });
      await db.insertInto('upserted_pairs').values({ team: 'a', member: 1, n: 42 }).run();
      await byEmail({ email: 'a', visits: 5 }, (t) => ({ name: null, last: 9, visits: coalesce(t.last, 7) })).run();
      expect(await who('name', 'last', 'visits')).toEqual([[null, 9, 1]]);

      await byEmail({ email: 'a', name: 'N' }, (t, x) => ({
        name: sql`case when ${t.name} is null then ${x.name} else 'kept' end`,
        last: untyped
          .from('upserted_pairs')
          .where((p: any) => p.team.eq(x.email))
          .orderBy((p: any) => p.id)
          .select((p: any) => ({ n: p.n }))
          .limit(1)
          .asValue(),
      })).run();
      expect(await who('name', 'last')).toEqual([['N', 42]]);
    });

    it('takes a value of a row computed by an expression', async () => {
      await seed({ email: 'a', visits: 1 });
      const row = { email: sql`${'a'} || ''`, visits: 6 };

      expect(await byEmail(row).run()).toBe(1);
      expect(await who('email', 'visits')).toEqual([['a', 6]]);
      // Whether two rows have one key cannot be told of what is computed.
      await refuses(() => byEmail([row, { email: 'b', visits: 1 }]).run(), 'one of them computes it');
    });
  });

  describe('every kind of column', () => {
    const AT = '2026-10-01T12:00:00.250Z';
    /** Given twice in two forms of the same value, and what is read. */
    const KEYS: [column: string, first: unknown, again: unknown, read: unknown][] = [
      ['big', 12, 12n, 12],
      ['price', '12.5', '12.50', '12.50'],
      ['price', 0, '-0.00', '0.00'],
      ['seen_at', new Date(AT), '2026-10-01T14:00:00.250+02:00', AT],
      ['born_on', '1815-12-10', '1815-12-10', '1815-12-10'],
      ['ref', REF, REF.toUpperCase(), REF],
      ['active', false, false, false],
      ['word', 'Grün 🌱', 'Grün 🌱', 'Grün 🌱'],
      ['word', '', '', ''],
    ];
    const upsert = (column: string, rows: object | object[], set: (t: any, x: any) => object = (_, x) => ({ n: x.n })) =>
      untyped
        .insertInto('upserted_keys')
        .values(rows)
        .onConflict((t: any) => t[column])
        .doUpdate(set);

    it.each(KEYS)('a row is found by its %s: %s, then %s', async (column, first, again, read) => {
      await upsert(column, { [column]: first, n: 1 }).run();
      await upsert(column, { [column]: again, n: 2 }).run();
      expect(
        await untyped
          .from('upserted_keys')
          .select((t: any) => ({ x: t[column], n: t.n }))
          .rows(),
      ).toEqual([{ x: read, n: 2 }]);

      await refuses(
        () =>
          upsert(column, [
            { [column]: first, n: 3 },
            { [column]: again, n: 4 },
          ]).run(),
        `Two rows of this insert have the same value for ("${column}")`,
      );
    });

    it.runIf(!mysql).each(KEYS)('doNothing() keeps the first of two rows of one %s: %s, %s', async (column, first, again) => {
      for (const [rows, kept] of [
        [[first, again], 1],
        [[again, first], 2],
      ] as const) {
        await untyped.deleteFrom('upserted_keys').all().run();
        await untyped
          .insertInto('upserted_keys')
          .values(rows.map((value) => ({ [column]: value, n: value === first ? 1 : 2 })))
          .onConflict((t: any) => t[column])
          .doNothing()
          .run();
        // Where both are the same value, the first row is the one that is kept.
        const expected = first === again ? (rows[0] === first ? 1 : 2) : kept;

        expect(
          await untyped
            .from('upserted_keys')
            .select((t: any) => ({ n: t.n }))
            .rows(),
        ).toEqual([{ n: expected }]);
      }
    });

    it.each(KEYS)('%s goes from the new row into the old one: %s', async (column, first, _, read) => {
      await untyped.insertInto('upserted_keys').values({ id: 1, n: 1 }).run();
      await upsert('id', { id: 1, [column]: first }, (_, x) => ({ [column]: x[column] })).run();
      await upsert('id', { id: 2, [column]: null }, (_, x) => ({ [column]: x[column] })).run();
      expect(
        await untyped
          .from('upserted_keys')
          .orderBy((t: any) => t.id)
          .select((t: any) => ({ x: t[column] }))
          .rows(),
      ).toEqual([{ x: read }, { x: null }]);
      // As a value of its own it is stored in the same form.
      await upsert('id', { id: 1 }, () => ({ [column]: first })).run();
      expect(
        await untyped
          .from('upserted_keys')
          .where((t: any) => t[column].eq(first))
          .rows(),
      ).toHaveLength(1);
    });

    it('a key beyond 2^53 is written, found, changed and deleted', async () => {
      const text = async () =>
        (
          await kyselySql<{ x: string; n: number }>`select ${kyselySql.raw(
            `'=' || cast(id as ${mysql ? 'char' : 'text'})`,
          )} as x, n from upserted_keys order by id`.execute(connections.get())
        ).rows.map(({ x, n }) => [x, Number(n)]);

      await untyped
        .insertInto('upserted_keys')
        .values([
          { id: BEYOND, n: 1 },
          { id: BEYOND - 1n, n: 1 },
        ])
        .run();
      await upsert('id', [
        { id: BEYOND, n: 5 },
        { id: BEYOND + 1n, n: 6 },
      ]).run();
      expect(await text()).toEqual([
        ['=9007199254740992', 1],
        ['=9007199254740993', 5],
        ['=9007199254740994', 6],
      ]);
      expect(
        await untyped
          .update('upserted_keys')
          .set({ n: 7 })
          .where((t: any) => t.id.eq(BEYOND))
          .run(),
      ).toBe(1);
      expect(
        await untyped
          .deleteFrom('upserted_keys')
          .where((t: any) => t.id.eq(BEYOND - 1n))
          .run(),
      ).toBe(1);
      expect(await text()).toEqual([
        ['=9007199254740993', 7],
        ['=9007199254740994', 6],
      ]);
    });

    it('a key that is a secret is compared, and no message holds it', async () => {
      const token = ['h'.repeat(20), 'kept'].join('-');

      await upsert('secret', { secret: token, n: 1 }).run();
      await upsert('secret', { secret: token, n: 2 }).run();
      expect(
        await untyped
          .from('upserted_keys')
          .select((t: any) => ({ n: t.n }))
          .rows(),
      ).toEqual([{ n: 2 }]);
      const error = await upsert('secret', [
        { secret: token, n: 1 },
        { secret: token, n: 2 },
      ])
        .run()
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(TypeError);
      expect(String(error)).toContain('Two rows of this insert have the same value for ("secret")');
      expect(String(error)).not.toContain(token);
    });
  });

  describe('another unique index', () => {
    it('never lets the insert change its row', async () => {
      await seed({ email: 'victim', code: 1, name: 'V', visits: 9 }, { email: 'other', code: 2, name: 'O', visits: 9 });
      const before = await people();
      const attempts: [string, () => Promise<number>][] = [
        ['a second unique column', () => byEmail({ email: 'attacker', code: 1, visits: 0 }).run()],
        ['the primary key', async () => byEmail({ id: await idOf('victim'), email: 'attacker', visits: 0 }).run()],
        ['a unique column beside the primary key', () => byId({ id: 999, email: 'victim', visits: 0 }).run()],
        [
          'behind a row that is all right',
          () => byEmail([{ email: 'aa' }, { email: 'zz', code: 1, visits: 0 }], (t) => ({ visits: sql`${t.visits} + 1` })).run(),
        ],
        ['what doUpdate() puts there', () => byEmail({ email: 'other', code: 1 }, (_, x) => ({ code: x.code })).run()],
      ];

      for (const [what, attempt] of attempts) {
        const error = await attempt().catch((caught: unknown) => caught);

        expect(isUniqueViolation(error), what).toBe(true);
        expect(await people(), what).toEqual(before);
      }
    });

    const idOf = async (email: string) =>
      (
        await untyped
          .from('upserted')
          .where((t: any) => t.email.eq(email))
          .select((t: any) => ({ id: t.id }))
          .firstOrThrow()
      ).id;
    const byId = (row: object) =>
      untyped
        .insertInto('upserted')
        .values(row)
        .onConflict((t: any) => t.id)
        .doUpdate((_: any, x: any) => ({ visits: x.visits }));

    it('goes by every column of a key', async () => {
      await db.insertInto('upserted_pairs').values({ id: 7, team: 'x', member: 1, n: 9 }).run();
      const byTeam = (t: any) => [t.team, t.member];
      const byMember = (t: any) => [t.member, t.team];

      for (const [row, columns] of [
        [{ team: 'x', member: 2 }, byTeam],
        [{ team: 'y', member: 1 }, byTeam],
        [{ team: 'x', member: 2 }, byMember],
        [{ team: 'y', member: 1 }, byMember],
      ] as const) {
        const error = await untyped
          .insertInto('upserted_pairs')
          .values({ id: 7, ...row, n: 0 })
          .onConflict(columns)
          .doUpdate((_: any, x: any) => ({ n: x.n }))
          .run()
          .catch((caught: unknown) => caught);

        expect(isUniqueViolation(error), JSON.stringify(row)).toBe(true);
      }

      expect(
        await db
          .from('upserted_pairs')
          .select((t) => ({ member: t.member, n: t.n }))
          .rows(),
      ).toEqual([{ member: 1, n: 9 }]);
    });

    it('is told apart from a value that reads like what the statement says itself', async () => {
      const value = 'marmeon:one-key-twice';

      await seed({ email: value, code: 1 }, { email: 'b', code: 2 });
      const error = await untyped
        .insertInto('upserted')
        .values({ email: 'new', code: 2 })
        .onConflict((t: any) => t.code)
        .doUpdate(() => ({ email: value }))
        .run()
        .catch((caught: unknown) => caught);

      expect(error).not.toBeInstanceOf(TypeError);
      expect(isUniqueViolation(error)).toBe(true);
    });

    it('says so on MySQL without a value, with the error of the database as its cause', async () => {
      await seed({ email: 'victim', code: 1234, visits: 9 });
      const error: any = await byEmail({ email: 'attacker', code: 1234, visits: 0 })
        .run()
        .catch((caught: unknown) => caught);

      if (mysql) {
        // MySQL does not say which index it was.
        expect(uniqueViolationColumns(error)).toEqual([]);
        expect(error.message).toBe(
          'Another unique index of "upserted" than the one of onConflict() ("email") holds a value of this insert already, in a row of another key. That row was not changed, and nothing was written.',
        );
        expect(error.cause.errno).toBe(1411);
      }

      expect(isUniqueViolation(error)).toBe(true);
      expect(await who('email', 'visits')).toEqual([['victim', 9]]);
    });

    it('is found also when both rows are there: only the row of the key is ever changed', async () => {
      await seed({ email: 'a', code: 1, visits: 1 }, { email: 'b', code: 2, visits: 2 });
      // MySQL looks at the indexes one after the other: with `email` before `code`, it finds the row of the key first.
      await byEmail({ email: 'a', code: 2, visits: 7 }).run();
      expect(await who('email', 'visits')).toEqual([
        ['a', 7],
        ['b', 2],
      ]);
      const byCode = untyped
        .insertInto('upserted')
        .values({ email: 'a', code: 2, visits: 8 })
        .onConflict((t: any) => t.code)
        .doUpdate((_: any, x: any) => ({ visits: x.visits }))
        .run();

      if (mysql) expect(isUniqueViolation(await byCode.catch((error: unknown) => error))).toBe(true);
      else await byCode;
      expect(await who('email', 'visits')).toEqual([
        ['a', 7],
        ['b', mysql ? 2 : 8],
      ]);
    });
  });

  describe('a secret key that an index of another collation finds', () => {
    afterAll(async () => {
      await kyselySql.raw(`drop index keys_secret_folded${mysql ? ' on upserted_keys' : ''}`).execute(connections.get());
    });

    it('fails the statement without a value in the error', async () => {
      if (driver === 'pgsql')
        await kyselySql
          .raw("create collation anycase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)")
          .execute(connections.get());
      const folded = mysql ? '((lower(secret)))' : `(secret collate ${sqlite ? 'nocase' : 'anycase'})`;

      await kyselySql.raw(`create unique index keys_secret_folded on upserted_keys ${folded}`).execute(connections.get());
      const token = ['k'.repeat(20), 'kept'].join('-');
      const upsert = (secret: string) =>
        db
          .insertInto('upserted_keys')
          .values({ secret, n: 1 })
          .onConflict((t) => t.secret)
          .doUpdate((_, x) => ({ n: x.n }))
          .run();

      await upsert(token);
      const error = await upsert(token.toUpperCase()).catch((caught: unknown) => caught);

      expect(isUniqueViolation(error)).toBe(true);
      expect(inspect(error, { depth: 8 }).toLowerCase()).not.toContain(token);
    });
  });

  it('finds a soft-deleted row, which stays deleted and keeps its time', async () => {
    const at = '2026-01-01T00:00:00.000Z';

    await untyped.insertInto('upserted_kept').values({ email: 'a', n: 1, updated_at: at, deleted_at: at }).run();
    await untyped
      .insertInto('upserted_kept')
      .values({ email: 'a', n: 2 })
      .onConflict((t: any) => t.email)
      .doUpdate((_: any, x: any) => ({ n: x.n }))
      .run();

    expect(
      await untyped
        .from('upserted_kept')
        .select((t: any) => ({ n: t.n, updated: t.updated_at, deleted: t.deleted_at }))
        .rows(),
    ).toEqual([{ n: 2, updated: at, deleted: at }]);
  });

  it('takes two times apart that a column of a migration keeps apart', async () => {
    await untyped
      .insertInto('upserted_keys')
      .values([
        { seen_at: '2026-10-01T12:00:00.100Z', n: 1 },
        { seen_at: '2026-10-01T12:00:00.200Z', n: 2 },
      ])
      .onConflict((t: any) => t.seen_at)
      .doUpdate((_: any, x: any) => ({ n: x.n }))
      .run();
    expect(
      await untyped
        .from('upserted_keys')
        .select((t: any) => ({ n: t.n }))
        .rows(),
    ).toHaveLength(2);
  });

  describe.runIf(mysql)('a key MySQL replaces by a new id', () => {
    it.each([0, 0n])('is refused: %s', async (id) => {
      await refuses(
        () =>
          byEmailId([
            { id: 5, email: 'a', visits: 1 },
            { id, email: 'b', visits: 1 },
          ]).run(),
        'onConflict() matches on id, an auto-increment column on MySQL, but row 1 has a value for it that is not a positive whole number',
      );
    });
  });

  it.runIf(!mysql)('takes the id 0 as any other where the database does', async () => {
    for (const visits of [1, 2]) await byEmailId({ id: 0, email: 'z', visits }).run();
    expect(await who('email', 'visits')).toEqual([['z', 2]]);
  });

  const byEmailId = (rows: object | object[]) =>
    untyped
      .insertInto('upserted')
      .values(rows)
      .onConflict((t: any) => t.id)
      .doUpdate((_: any, x: any) => ({ visits: x.visits }));

  describe('an error of the app that reads like one of the statement', () => {
    it.each(['nope', 'marmeon:another-index', 'marmeon:one-key-twice', 'marmeon:another-index:0123456789abcdef'])(
      'stays the error of the database: %s',
      async (value) => {
        await seed({ email: 'a', visits: 1 });
        // A failure of the app's own that looks like the builder's check, of the same kind on each database.
        const own = sqlite
          ? { name: sql`json_extract('{}', ${value})` }
          : mysql
            ? { name: sql`uuid_to_bin(${value})` }
            : { last: sql`case when cast(${value} as boolean) then 1 else 0 end` };
        const error: any = await byEmail({ email: 'a' }, () => own)
          .run()
          .catch((caught: unknown) => caught);

        expect(error).not.toBeInstanceOf(TypeError);
        expect(isUniqueViolation(error)).toBe(false);
        if (sqlite) expect(error.message).toBe(`bad JSON path: '${value}'`);
        else if (mysql) expect(error.errno).toBe(1411);
        else expect(error.code).toBe('22P02');
      },
    );
  });

  describe('two rows of one key', () => {
    it('are refused before anything is sent, wherever they stand', async () => {
      await refuses(
        () => byEmail([{ email: 'a', visits: 1 }, { email: 'b' }, { email: 'a', name: 'x' }], () => ({ last: 1 })).run(),
        new RegExp(/^Two rows of this insert have the same value for \("email"\), and doUpdate\(\) would change one row twice/),
      );
      const pair = (team: string, member: number) => ({ team, member });
      const pairs = (rows: object[]) =>
        untyped
          .insertInto('upserted_pairs')
          .values(rows)
          .onConflict((t: any) => [t.team, t.member])
          .doUpdate((_: any, x: any) => ({ n: x.member }));

      await refuses(() => pairs([pair('a', 1), pair('b', 1), pair('a', 1)]).run(), 'have the same value for ("team", "member")');
      expect(await pairs([pair('a', 1), pair('b', 1), pair('a', 2), pair('a,', 1)]).run()).toBe(4);
    });

    it.runIf(sqlite)('are looked for once, also where the rows become several statements', async () => {
      await byEmail([{ email: 'a' }, { email: 'b', name: 'x' }, { email: 'c' }], () => ({ last: 1 })).run();
      const inserts = log.filter(({ sql: text }) => text.startsWith('insert'));

      expect(inserts).toHaveLength(3);
      expect(inserts.filter(({ sql: text }) => text.includes('one-key-twice'))).toEqual([inserts[0]]);
    });

    it('are kept apart where only their other columns are the same', async () => {
      expect(await byEmail([{ email: 'a' }, { email: 'A' }, { email: 'a ' }, { email: 'á' }], () => ({ last: 1 })).run()).toBe(4);
      expect(await who('email', 'last')).toHaveLength(4);
    });
  });

  describe('is refused before it is sent', () => {
    it('for columns that are no key', async () => {
      const on = (columns: (t: any) => unknown) => () =>
        untyped
          .insertInto('upserted')
          .values({ email: 'a', name: 'n', code: 1 })
          .onConflict(columns)
          .doUpdate(() => ({ visits: 1 }))
          .run();
      const none = /has no primary key and no unique index of exactly these columns/;

      await refuses(
        on((t) => t.name),
        none,
      );
      await refuses(
        on((t) => [t.email, t.name]),
        none,
      );
      await refuses(
        on((t) => [t.email, t.code]),
        none,
      );
      await refuses(
        () =>
          untyped
            .insertInto('upserted_pairs')
            .values({ team: 'x', member: 1 })
            .onConflict((t: any) => t.team)
            .doUpdate(() => ({ n: 1 }))
            .run(),
        none,
      );
      await refuses(
        on(() => []),
        'onConflict() takes at least one column',
      );
      await refuses(
        on((t) => [t.email, t.email]),
        'onConflict() names "email" twice.',
      );
      await refuses(
        on((t) => sql`${t.email}`),
        'not another expression',
      );
      await refuses(
        on((t) => t.email.eq('a')),
        'not another expression',
      );
      await refuses(
        on(() => 'email'),
        'onConflict() takes a column its callback got',
      );
      await refuses(
        on((t) => t.missing),
        /missing/,
      );
    });

    it('for a column of another query', async () => {
      let captured: unknown;

      untyped.from('upserted').where((t: any) => ((captured = t.email), t.id.eq(1)));
      await refuses(
        () =>
          untyped
            .insertInto('upserted')
            .values({ email: 'a' })
            .onConflict(() => captured)
            .doNothing()
            .run(),
        'onConflict() takes a column its callback got',
      );
    });

    it('for a column the table does not have, also without a value', async () => {
      await refuses(() => byEmail({ email: 'a' }, () => ({ visits: 1, nope: undefined })).run(), 'has no column "nope"');
    });

    it('for a row without a key', async () => {
      await refuses(() => byEmail([{ email: 'a' }, { name: 'x' }]).run(), 'a row of this insert leaves that column out');
      await refuses(() => byEmail([{ email: 'a' }, { email: undefined }]).run(), 'a row of this insert leaves that column out');
      await refuses(
        () =>
          untyped
            .insertInto('upserted')
            .values({ email: 'a', code: null })
            .onConflict((t: any) => t.code)
            .doUpdate(() => ({ visits: 1 }))
            .run(),
        'a row of this insert gives null for it',
      );
    });

    it('for a key that doUpdate() changes', async () => {
      await refuses(() => byEmail({ email: 'a' }, (_, x) => ({ email: x.email })).run(), 'doUpdate() changes "email"');
    });

    it('for a column of the new row that a row leaves out', async () => {
      const message = '"excluded.visits" is read by doUpdate(), and a row of this insert leaves that column out';

      await refuses(() => byEmail({ email: 'a' }).run(), message);
      await refuses(() => byEmail([{ email: 'a', visits: 1 }, { email: 'b' }]).run(), message);
      await refuses(() => byEmail({ email: 'a' }, (t, x) => ({ last: coalesce(t.last, x.visits) })).run(), message);
      await refuses(
        () =>
          byEmail({ email: 'a' }, (_, x) => ({
            last: untyped
              .from('upserted_pairs')
              .where((p: any) => p.member.eq(x.visits))
              .orderBy((p: any) => p.id)
              .select((p: any) => ({ n: p.n }))
              .limit(1)
              .asValue(),
          })).run(),
        message,
      );
      // `null` is a value.
      await byEmail({ email: 'a', last: null }, (_, x) => ({ last: x.last })).run();
    });

    it('for what is no set of columns', async () => {
      await refuses(() => byEmail({ email: 'a' }, () => ({})).run(), 'doUpdate() takes at least one column');
      await refuses(() => byEmail({ email: 'a' }, () => ({ visits: undefined })).run(), 'doUpdate() takes at least one column');
      await refuses(() => byEmail({ email: 'a' }, { visits: 1 } as never).run(), 'doUpdate() takes a callback');
      await refuses(() => byEmail({ email: 'a' }, () => ({ missing: 1 })).run(), /missing/);
      await refuses(() => byEmail({ email: 'a' }, () => ({ visits: 'many' })).run(), /visits/);
    });

    it.runIf(driver !== 'pgsql')('for a query on the table it writes to', async () => {
      await seed({ email: 'a', visits: 3 });
      const most = () =>
        untyped
          .from({ u: 'upserted' })
          .orderBy(({ u }: any) => u.visits, 'desc')
          .select(({ u }: any) => ({ v: u.visits }))
          .limit(1)
          .asValue();
      const rows = [{ email: 'a' }, { email: 'b' }];

      await refuses(() => byEmail(rows, () => ({ last: most() })).run(), 'A value of doUpdate() reads "upserted"');
      // On SQLite these two are two statements, and the second would see what the first wrote.
      await refuses(
        () => byEmail([{ email: 'a' }, { email: 'b', name: 'x' }], () => ({ last: most() })).run(),
        'A value of doUpdate() reads "upserted"',
      );
      if (mysql) await refuses(() => byEmail(rows[0]!, () => ({ last: most() })).run(), 'MySQL takes no such query');
      else {
        await byEmail(rows[0]!, () => ({ last: most() })).run();
        expect(await who('email', 'last')).toEqual([['a', 3]]);
      }
    });

    it('while the schema is not known yet, too', async () => {
      const again = unfresh(connections);

      try {
        await expect(
          byEmail([
            { email: 'a', visits: 1 },
            { email: 'a', visits: 2 },
          ]).run(),
        ).rejects.toThrow('Two rows of this insert');
        await expect(byEmail({ email: 'a' }).run()).rejects.toThrow('"excluded.visits" is read');
        expect(log.filter(({ sql: text }) => /insert/i.test(text))).toEqual([]);
        await byEmail({ email: 'a', visits: 5 }).run();
      } finally {
        again();
      }

      expect(await who('email', 'visits')).toEqual([['a', 5]]);
    });
  });

  it.runIf(driver === 'pgsql')('a query on its own table sees it as it was before the statement', async () => {
    await seed({ email: 'a', visits: 3 }, { email: 'b', visits: 4 });
    await byEmail([{ email: 'a' }, { email: 'b' }], () => ({
      visits: 100,
      last: untyped
        .from({ u: 'upserted' })
        .orderBy(({ u }: any) => u.visits, 'desc')
        .select(({ u }: any) => ({ v: u.visits }))
        .limit(1)
        .asValue(),
    })).run();
    expect(await who('email', 'visits', 'last')).toEqual([
      ['a', 100, 4],
      ['b', 100, 4],
    ]);
  });

  describe('a secret', () => {
    const NOT_SENT = 'The query was not sent.';

    it('goes from the new row into a secret column when it is asked for', async () => {
      await seed({ email: 'a', token: 'old' });
      await byEmail({ email: 'a', token: 'new' }, (_, x) => ({ token: x.token.reveal() })).run();
      await byEmail({ email: 'a', token: 'none' }, (t) => ({ spare: t.token.reveal() })).run();
      const [row] = await untyped
        .from('upserted')
        .select((t: any) => ({ token: t.token.reveal(), spare: t.spare.reveal() }))
        .rows();

      expect(row).toEqual({ token: 'new', spare: 'new' });
    });

    it.each<[string, (t: any, x: any) => object]>([
      ['not asked for', (_, x) => ({ token: x.token })],
      ['into a plain column', (_, x) => ({ name: x.token.reveal() })],
      ['through SQL into a plain column', (_, x) => ({ name: sql`lower(${x.token.reveal()})` })],
      ['through coalesce() into a plain column', (t, x) => ({ name: coalesce(x.token.reveal(), t.name) })],
      ['deciding about a plain column', (_, x) => ({ last: sql`case when ${x.token.reveal()} = 'a' then 1 else 2 end` })],
      [
        'in a query for a plain column',
        (_, x) => ({
          last: untyped
            .from('upserted_pairs')
            .where((p: any) => p.team.eq(x.token.reveal()))
            .orderBy((p: any) => p.id)
            .select((p: any) => ({ n: p.n }))
            .limit(1)
            .asValue(),
        }),
      ],
    ])('is refused: %s', async (_, set) => {
      await refuses(() => byEmail({ email: 'a', token: 'hidden-value' }, set).run(), '[marmeon:D9] upserted.token');
      await refuses(() => byEmail({ email: 'a', token: 'hidden-value' }, set).run(), NOT_SENT);
    });

    it('may be compared by its hash', async () => {
      await seed({ email: 'a', token: 'h'.repeat(40) });
      await byEmail({ email: 'a' }, (t) => ({
        last: sql`case when ${t.token.equalsHash('h'.repeat(40))} then 1 else 2 end`,
      })).run();
      expect(await who('last')).toEqual([[1]]);
    });
  });

  describe('doNothing()', () => {
    const nothing = (rows: object | object[]) =>
      untyped
        .insertInto('upserted')
        .values(rows)
        .onConflict((t: any) => t.email)
        .doNothing();

    it.runIf(mysql)('is refused on MySQL', async () => {
      await refuses(() => nothing({ email: 'a' }).run(), 'use insertMissing() of a repository. The query was not sent.');
    });

    it.runIf(!mysql)('leaves the row and counts and gives the new ones alone', async () => {
      await seed({ email: 'a', visits: 1 });
      expect(
        await nothing([
          { email: 'a', visits: 2 },
          { email: 'b', visits: 3 },
        ]).run(),
      ).toBe(1);
      expect(await nothing({ email: 'a', visits: 2 }).run()).toBe(0);
      const gives = (rows: object | object[]) => nothing(rows).returning((t: any) => ({ email: t.email }));

      expect(await gives([{ email: 'a' }, { email: 'c' }]).rows()).toEqual([{ email: 'c' }]);
      expect(await gives({ email: 'a' }).first()).toBeUndefined();
      await expect(gives({ email: 'a' }).firstOrThrow()).rejects.toThrow('firstOrThrow() found no row');
      expect(await who('email', 'visits')).toEqual([
        ['a', 1],
        ['b', 3],
        ['c', 0],
      ]);
    });

    it.runIf(!mysql)('takes two rows of one key and keeps the first, and refuses what another index holds', async () => {
      await seed({ email: 'a', code: 1 });
      expect(
        await nothing([
          { email: 'b', visits: 1 },
          { email: 'b', visits: 2 },
        ]).run(),
      ).toBe(1);
      expect(await who('email', 'visits')).toEqual([
        ['a', 0],
        ['b', 1],
      ]);
      expect(
        isUniqueViolation(
          await nothing({ email: 'z', code: 1 })
            .run()
            .catch((error: unknown) => error),
        ),
      ).toBe(true);
    });
  });

  it('gives every written row, the new ones and the changed, or is refused on MySQL', async () => {
    await seed({ email: 'b', visits: 1 });
    const query = byEmail([
      { email: 'b', visits: 2 },
      { email: 'a', visits: 3 },
    ]).returning((t: any) => ({ email: t.email, visits: t.visits }));

    if (mysql) return refuses(() => query.rows(), 'MySQL has no returning');
    // In the order of the keys, as they are written.
    expect(await query.rows()).toEqual([
      { email: 'a', visits: 3 },
      { email: 'b', visits: 2 },
    ]);
  });

  it('knows the same keys from the migrations as from the database', async () => {
    const { uniques } = await connections
      .get()
      .connection()
      .execute((one) =>
        introspect(catalogRunnerOn({ executeQuery: (query: CompiledQuery) => one.executeQuery(query) } as never, driver), driver),
      );
    const sorted = (sets: readonly (readonly string[])[] = []) => sets.map((set) => set.join()).sort();

    for (const table of ['upserted', 'upserted_pairs', 'upserted_keys']) {
      expect(sorted(uniques.get(table)), table).toEqual(sorted(connections.metadata().uniques.get(table)));
      expect(sorted(uniques.get(table)), table).toContain('id');
    }
  });

  it('is never awaited and leaves the insert it was made from as it is', async () => {
    const insert = untyped.insertInto('upserted').values({ email: 'a', visits: 1 });
    const conflict = insert.onConflict((t: any) => t.email);

    expect(() => conflict.then()).toThrow('doUpdate() or doNothing()');
    expect(() => conflict.doUpdate(() => ({ visits: 2 })).then()).toThrow();
    expect(() => insert.onConflict((t: any) => t.email, 1)).toThrow('onConflict() takes one callback');
    expect(() => conflict.doNothing({})).toThrow('doNothing() takes no argument');
    expect('run' in conflict).toBe(false);
    await insert.run();
    await conflict.doUpdate(() => ({ visits: 2 })).run();
    expect(isUniqueViolation(await insert.run().catch((error: unknown) => error))).toBe(true);
    expect(await who('visits')).toEqual([[2]]);
  });

  it('runs in a transaction, and is taken back with it', async () => {
    await seed({ email: 'a', visits: 1 });
    await expect(
      connections.transaction(async () => {
        await byEmail([
          { email: 'a', visits: 2 },
          { email: 'b', visits: 2 },
        ]).run();
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await who('email', 'visits')).toEqual([['a', 1]]);
  });

  it('writes the rows in the order of their keys, so that two inserts do not wait for each other', async () => {
    const order = async (rows: object[], column: string) => {
      log.length = 0;
      await untyped
        .insertInto('upserted_keys')
        .values(rows)
        .onConflict((t: any) => t[column])
        .doUpdate((_: any, x: any) => ({ n: x.n }))
        .run();
      const written = log.find(({ sql: text }) => text.startsWith('insert'))!;

      return written.parameters.filter((value) => typeof value === 'number' && value > 100);
    };

    expect(
      await order(
        [10, 9, 2].map((id) => ({ id, n: 100 + id })),
        'id',
      ),
    ).toEqual([102, 109, 110]);
    expect(
      await order(
        ['c', 'a', 'b'].map((word, at) => ({ word, n: 101 + at })),
        'word',
      ),
    ).toEqual([102, 103, 101]);
  });

  it('orders by the stored form, as text and as number, and column by column', async () => {
    /** The `n` of every row in the order the rows are written in. */
    const order = async (table: string, rows: object[], columns: (t: any) => unknown) => {
      log.length = 0;
      await untyped
        .insertInto(table)
        .values(rows)
        .onConflict(columns)
        .doUpdate((_: any, x: any) => ({ n: x.n }))
        .run();

      return log
        .filter(({ sql: text }) => text.startsWith('insert'))
        .flatMap(({ parameters }) => parameters)
        .filter((value) => typeof value === 'number' && value > 100);
    };
    const keys = (column: string, values: unknown[]) =>
      order(
        'upserted_keys',
        values.map((value, at) => ({ [column]: value, n: 101 + at })),
        (t) => t[column],
      );

    // 9 before 10 before 11, however they are given.
    expect(await keys('price', ['11', 9, '10.00'])).toEqual([102, 103, 101]);
    expect(await keys('price', [-2, '-10', 0])).toEqual([102, 101, 103]);
    // Digits after the point count by their place.
    expect(await keys('price', ['1.5', '1.25'])).toEqual([102, 101]);
    expect(await keys('big', [11n, 9, 10])).toEqual([102, 103, 101]);
    // Lower case before it is compared.
    expect(await keys('ref', [REF.replace('019a', 'B19A').toUpperCase(), REF.replace('019a', 'a19a')])).toEqual([102, 101]);
    expect(
      await keys('seen_at', ['2026-01-01T13:00:00+02:00', new Date('2026-01-01T12:00:00Z'), '2025-12-31T00:00:00Z']),
    ).toEqual([103, 101, 102]);
    const pairs = [
      ['b', 1],
      ['a', 10],
      ['a', 9],
      ['a', 2],
    ] as const;

    expect(
      await order(
        'upserted_pairs',
        pairs.map(([team, member], at) => ({ team, member, n: 101 + at })),
        (t) => [t.team, t.member],
      ),
    ).toEqual([104, 103, 102, 101]);
  });

  it.runIf(!mysql)('leaves the order of rows alone where a key is computed', async () => {
    log.length = 0;
    await untyped
      .insertInto('upserted')
      .values([
        { email: 'b', visits: 101 },
        { email: sql`${'a'} || ''`, visits: 102 },
      ])
      .onConflict((t: any) => t.email)
      .doNothing()
      .run();

    expect(
      log
        .filter(({ sql: text }) => text.startsWith('insert'))
        .flatMap(({ parameters }) => parameters)
        .filter((value) => typeof value === 'number' && value > 100),
    ).toEqual([101, 102]);
  });

  it.runIf(!mysql)('gives the rows in the order of their keys, also from several statements and with doNothing()', async () => {
    const emails = (query: any) =>
      query
        .returning((t: any) => ({ email: t.email }))
        .rows()
        .then((rows: { email: string }[]) => rows.map((row) => row.email));

    expect(
      await emails(byEmail([{ email: 'c', name: 'C' }, { email: 'a' }, { email: 'b', name: 'B' }], () => ({ last: 1 }))),
    ).toEqual(['a', 'b', 'c']);
    const nothing = untyped
      .insertInto('upserted')
      .values([{ email: 'e' }, { email: 'd' }])
      .onConflict((t: any) => t.email)
      .doNothing();

    expect(await emails(nothing)).toEqual(['d', 'e']);
  });

  it.runIf(!sqlite)('adds up what many write at once to rows that are there', async () => {
    await seed(...['a', 'b', 'c'].map((email) => ({ email, visits: 0 })));
    const emails = [
      ['a', 'b', 'c'],
      ['c', 'b', 'a'],
      ['b', 'c', 'a'],
    ];

    await Promise.all(
      Array.from({ length: 24 }, (_, at) =>
        byEmail(
          emails[at % 3]!.map((email) => ({ email, visits: 1 })),
          (t, x) => ({ visits: sql`${t.visits} + ${x.visits}` }),
        ).run(),
      ),
    );
    expect(await who('visits')).toEqual([[24], [24], [24]]);
  });

  it('leaves the same rows as a model of it, for random rows, keys and changes', async () => {
    const below = numbersFrom(447);

    interface Row {
      id: number;
      email: string;
      code: number | null;
      name: string | null;
      visits: number;
      last: number | null;
    }
    type Key = 'id' | 'email' | 'code';
    const pick = <T>(...from: T[]): T => from[below(from.length)]!;
    const CHANGES: [set: (t: any, x: any) => object, model: (t: Row, x: Row) => Partial<Row>, not?: Key][] = [
      [(_, x) => ({ visits: x.visits, name: x.name }), (_, x) => ({ visits: x.visits, name: x.name })],
      [
        (t, x) => ({ last: t.visits, visits: sql`${t.visits} + ${x.visits}` }),
        (t, x) => ({ last: t.visits, visits: t.visits + x.visits }),
      ],
      [(t, x) => ({ name: coalesce(x.name, t.name), last: x.visits }), (t, x) => ({ name: x.name ?? t.name, last: x.visits })],
      [(_, x) => ({ code: x.code }), (_, x) => ({ code: x.code }), 'code'],
      [(_, x) => ({ email: x.email, last: null }), (_, x) => ({ email: x.email, last: null }), 'email'],
      [
        (t) => ({ visits: sql`case when ${t.visits} > 5 then 0 else ${t.visits} end` }),
        (t) => ({ visits: t.visits > 5 ? 0 : t.visits }),
      ],
    ];
    /** What becomes of the rows, or `undefined` for a violation. MySQL looks at one index after the other and takes the first row it finds. */
    const model = (before: readonly Row[], rows: readonly Row[], key: Key, change: (t: Row, x: Row) => Partial<Row>) => {
      const after = before.map((row) => ({ ...row }));
      const hit = (column: Key, row: Row) => after.find((there) => row[column] !== null && there[column] === row[column]);

      for (const row of rows) {
        const found = mysql ? (hit('id', row) ?? hit('email', row) ?? hit('code', row)) : hit(key, row);

        if (found && found[key] !== row[key]) return undefined;
        if (!found && (hit('id', row) ?? hit('email', row) ?? hit('code', row))) return undefined;
        if (!found) after.push({ ...row });
        else {
          const next = { ...found, ...change(found, row) };

          for (const column of ['email', 'code'] as const)
            if (after.some((there) => there !== found && next[column] !== null && there[column] === next[column]))
              return undefined;
          Object.assign(found, next);
        }
      }

      return after.sort((a, b) => a.id - b.id);
    };
    const outcomes = { changed: 0, refused: 0, twice: 0 };
    let state: Row[] = [];

    for (let round = 0; round < 400; round++) {
      if (round % 20 === 0) {
        await untyped.deleteFrom('upserted').all().run();
        state = [];
      }

      const key = pick<Key>('id', 'email', 'code');
      const [set, change] = pick(...CHANGES.filter(([, , not]) => not !== key));
      const rows: Row[] = Array.from({ length: 1 + below(3) }, () => ({
        id: 1 + below(9),
        email: `e${below(9)}`,
        code: key !== 'code' && below(3) === 0 ? null : below(9),
        name: pick('x', 'y', null),
        visits: below(9),
        last: null,
      }));
      const ran = await untyped
        .insertInto('upserted')
        .values(rows)
        .onConflict((t: any) => t[key])
        .doUpdate(set)
        .run()
        .catch((error: unknown) => error);
      const what = `round ${round}: ${key} ${set} ${JSON.stringify(rows)}`;

      if (new Set(rows.map((row) => row[key])).size < rows.length) {
        expect(ran, what).toBeInstanceOf(TypeError);
        outcomes.twice++;
      } else {
        const sorted = rows.toSorted((a, b) => (a[key]! < b[key]! ? -1 : 1));
        const next = model(state, sorted, key, change);

        if (next) {
          expect(ran, what).toBe(rows.length);
          state = next;
          outcomes.changed++;
        } else {
          expect(isUniqueViolation(ran), `${what}: ${String(ran)}`).toBe(true);
          outcomes.refused++;
        }
      }

      expect(
        await untyped
          .from('upserted')
          .orderBy((t: any) => t.id)
          .select((t: any) => ({ id: t.id, email: t.email, code: t.code, name: t.name, visits: t.visits, last: t.last }))
          .rows(),
        what,
      ).toEqual(state);
    }

    // Every way out was taken, or the comparison says nothing.
    for (const count of Object.values(outcomes)) expect(count).toBeGreaterThan(40);
  });
});

describe.each(drivers)('insert or update on %s, by a key whose index is missing in the database', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await migrated(driver, 'upserted', 'upsert-unindexed'));
  });
  afterAll(() => close());

  it(`${driver === 'mysql' ? 'inserts a second row' : 'is an error'}, and no row that is there is changed`, async () => {
    const db: any = databaseOf<UpsertedTables>(connections);
    const rows = () =>
      db
        .from('upserted')
        .orderBy((t: any) => t.id)
        .select((t: any) => ({ email: t.email, visits: t.visits }))
        .rows();

    await db.insertInto('upserted').values({ email: 'a', visits: 1 }).run();
    // What `schema.raw()` can do behind the back of the migrations.
    await kyselySql.raw(`drop index upserted_email_unique${driver === 'mysql' ? ' on upserted' : ''}`).execute(connections.get());
    const upsert = db
      .insertInto('upserted')
      .values({ email: 'a', visits: 5 })
      .onConflict((t: any) => t.email)
      .doUpdate((_: any, x: any) => ({ visits: x.visits }));

    if (driver === 'mysql') await upsert.run();
    else await expect(upsert.run()).rejects.toThrow(/constraint|ON CONFLICT/);

    expect(await rows()).toEqual([{ email: 'a', visits: 1 }, ...(driver === 'mysql' ? [{ email: 'a', visits: 5 }] : [])]);

    // The index again makes the upsert change the row again, and MySQL takes it only without the second one.
    const index = () => kyselySql.raw('create unique index upserted_email_unique on upserted (email)').execute(connections.get());

    if (driver === 'mysql') {
      await expect(index()).rejects.toThrow('Duplicate entry');
      await db
        .deleteFrom('upserted')
        .where((t: any) => t.visits.eq(5))
        .run();
    }

    await index();
    await upsert.run();
    expect(await rows()).toEqual([{ email: 'a', visits: 5 }]);
  });
});

/** Tables no migration made: collations, and indexes the schema knows nothing about. */
describe.each(drivers)('insert or update on %s, into a table that is not of a migration', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let db: any;
  const mysql = driver === 'mysql';
  const run = (text: string) => kyselySql.raw(text).execute(connections.get());
  const rowsOf = async (table: string, columns = 'n') =>
    ((await run(`select ${columns} from ${table} order by n`)).rows as object[]).map((row) => Object.values(row));

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const id = { sqlite: 'integer primary key', pgsql: 'serial primary key', mysql: 'bigint primary key auto_increment' }[driver];

    // One table for each index: it is there before the schema is read.
    for (const [name, columns] of Object.entries({
      folded: {
        sqlite: 'k text collate nocase unique',
        pgsql: 'k text',
        mysql: 'k varchar(50) collate utf8mb4_0900_ai_ci unique',
      }[driver],
      hidden: 'k varchar(50) unique, other varchar(50)',
      late: 'k varchar(50) unique, other varchar(50)',
      made: `k varchar(50) unique, other varchar(50), low varchar(50) ${driver === 'pgsql' ? 'generated always as (lower(other)) stored unique' : 'generated always as (lower(other)) unique'}`,
      fired: 'k varchar(50) unique, other varchar(50) unique',
      parted: 'k varchar(50), other varchar(50)',
      excluded: 'k varchar(50) unique',
      cased: 'k varchar(50) unique, other varchar(50)',
      cased_pair: 'a varchar(50), b varchar(50)',
      beside: 'k varchar(50) unique, other varchar(50)',
      kept_nulls: 'k varchar(50) unique, other varchar(50) unique',
      shortened: `k char(5) unique`,
      moments: `k ${mysql ? 'datetime(3)' : driver === 'sqlite' ? 'datetime' : 'timestamp'} unique`,
      blobs: `k ${mysql ? 'varbinary(16)' : driver === 'sqlite' ? 'blob' : 'bytea'} unique`,
      docs: `k ${driver === 'pgsql' ? 'jsonb' : mysql ? 'int' : 'point'} unique`,
      lenient: `k varchar(50)${mysql ? ' collate utf8mb4_0900_ai_ci' : ''} unique, other varchar(50) unique`,
      floats: `k ${mysql ? 'double' : 'double precision'} unique`,
    }))
      await run(`create table ${name} (id ${id}, ${columns}, n integer)`);
    if (driver === 'pgsql') await run('create unique index on folded (lower(k))');
    await run('create unique index cased_pair_key on cased_pair (a, b)');
    // An index of the same columns whose collation takes more for equal than the columns do.
    if (driver === 'pgsql') {
      await run("create collation anycase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)");
      await run('create unique index cased_any on cased (k collate anycase)');
      await run('create unique index cased_pair_any on cased_pair (a collate anycase, b collate anycase)');
      await run('create unique index on kept_nulls (k) nulls not distinct');
      await run('create unique index beside_included on beside (k collate anycase) include (other)');
      await run('create unique index beside_pattern on beside (k text_pattern_ops)');
    } else {
      const folded = (column: string) => (mysql ? `(lower(${column}))` : `${column} collate nocase`);

      await run(`create unique index cased_any on cased (${folded('k')})`);
      await run(`create unique index cased_pair_any on cased_pair (${folded('a')}, ${folded('b')})`);
    }

    await run(
      mysql
        ? 'create unique index hidden_other on hidden (other(3))'
        : 'create unique index hidden_other on hidden (lower(other)) where other is not null',
    );
    await run(
      mysql ? 'create unique index parted_k on parted (k(3))' : "create unique index parted_k on parted (k) where other = 'x'",
    );
    if (mysql) {
      await run(
        'create table padded (id bigint primary key auto_increment, k varchar(50) collate utf8mb4_general_ci unique, n int)',
      );
      await run('create table fixed (id bigint primary key auto_increment, k char(5) unique, n int)');
      await run('create table filled (id bigint primary key auto_increment, k binary(4) unique, n int)');
      await run(
        "create table legacy (id bigint primary key auto_increment, k varchar(50) unique, d datetime null, e enum('a', 'b'))",
      );
      await run('create table legacy_folded (k varchar(768) collate utf8mb4_unicode_ci primary key, n int)');
      await run('create table legacy_heavy (k varchar(768) collate utf8mb4_unicode_520_ci primary key, n int)');
      await run('create table latin_long (k varchar(2000) character set latin1 primary key, n int)');
      await run('create table by_uuid (k char(36) primary key, n int)');
      await run('create table by_text (k varchar(50) primary key, n int)');
      await run('create table by_bytes (k binary(16) primary key, n int)');
      await run('create table counted (id bigint unsigned primary key auto_increment, n int)');
      await run('create table counted_flag (id tinyint(1) primary key auto_increment, n int)');
      await run('create table counted_aside (k varchar(5) primary key, num int auto_increment unique, n int)');
      await run('create table tenanted (tenant int, slug varchar(50), n int, primary key (tenant, slug))');
      await run('create table coarse (id bigint primary key auto_increment, k datetime unique, n int)');
      await run(
        'create table unseen (id bigint primary key auto_increment, k varchar(50) unique, other int, unique index (other) invisible, n int)',
      );
      await run("create trigger fired_first before insert on fired for each row set new.other = 'taken'");
      for (const [name, set] of Object.entries({ latin: 'latin1', latin_bytewise: 'latin1 collate latin1_bin', plain: 'ascii' }))
        await run(
          `create table ${name} (id bigint primary key auto_increment, k varchar(50) character set ${set} unique, n int)`,
        );
      await run(
        'create table latin_pair (a varchar(50) character set latin1, b varchar(50) character set ascii, n int, primary key (a, b))',
      );
    }

    if (driver === 'sqlite') await run('create table cells (id integer primary key, k varchar(50) unique, n integer)');
    if (driver === 'pgsql') {
      await run('create extension if not exists citext');
      await run('create table loose (id serial primary key, k citext unique, n int)');
      await run(
        'create table nulls (id serial primary key, k text unique, other text, n int, unique nulls not distinct (other))',
      );
    }

    db = databaseOf<any>(connections);
    connections.onQuery((event) => void log.push(event));
  });
  beforeEach(() => {
    log = [];
  });
  afterAll(() => close());

  const upsert = (table: string, rows: object | object[], key = 'k') =>
    db
      .insertInto(table)
      .values(rows)
      .onConflict((t: any) => t[key])
      .doUpdate((_: any, x: any) => ({ n: x.n }))
      .run() as Promise<number>;
  const failed = (made: Promise<unknown>) =>
    made.then(
      () => undefined,
      (error: unknown) => error,
    );

  describe('a second index of the same columns that compares otherwise', () => {
    const rows = () => rowsOf('cased', 'k, n');
    const seeded = async () => {
      await run('delete from cased');
      await run(`insert into cased (k, other, n) values ('victim', 'v', 9)`);
    };

    it('never lets the insert change the row it finds', async () => {
      await seeded();
      const error = await failed(upsert('cased', { k: 'VICTIM', n: 0 }));

      expect(isUniqueViolation(error)).toBe(true);
      expect(String(error)).toContain('Another unique index of "cased"');
      expect(await rows()).toEqual([['victim', 9]]);
      expect(await upsert('cased', { k: 'victim', n: 1 })).toBe(1);
      expect(await rows()).toEqual([['victim', 1]]);
    });

    it('goes by every column of the key', async () => {
      await run(`insert into cased_pair (a, b, n) values ('a', 'b', 9)`);
      const pair = (a: string, b: string) =>
        db
          .insertInto('cased_pair')
          .values({ a, b, n: 0 })
          .onConflict((t: any) => [t.a, t.b])
          .doUpdate((_: any, x: any) => ({ n: x.n }))
          .run();

      for (const [a, b] of [
        ['A', 'b'],
        ['a', 'B'],
      ] as const)
        expect(isUniqueViolation(await failed(pair(a, b))), a + b).toBe(true);
      expect(await rowsOf('cased_pair', 'a, b, n')).toEqual([['a', 'b', 9]]);
    });

    it.runIf(driver !== 'mysql')('leaves the row it finds as it is with doNothing()', async () => {
      await seeded();
      const ran = await db
        .insertInto('cased')
        .values({ k: 'VICTIM', n: 0 })
        .onConflict((t: any) => t.k)
        .doNothing()
        .run()
        .catch((caught: unknown) => caught);

      // SQLite reports the violation where it looks at the other index first.
      if (driver === 'sqlite' && ran !== 0) expect(isUniqueViolation(ran)).toBe(true);
      else expect(ran).toBe(0);
      expect(await rows()).toEqual([['victim', 9]]);
    });

    it('takes back every statement of an insert that became several', async () => {
      await seeded();
      const error = await failed(
        upsert('cased', [
          { k: 'a', n: 1 },
          { k: 'b', other: 'x', n: 2 },
          { k: 'Victim', n: 0 },
        ]),
      );

      expect(isUniqueViolation(error)).toBe(true);
      expect(await rows()).toEqual([['victim', 9]]);
    });

    it('takes back what a transaction of the app did with it', async () => {
      await seeded();
      const error = await failed(
        connections.transaction(async () => {
          await upsert('cased', { k: 'new', n: 1 });
          await upsert('cased', { k: 'VICTIM', n: 0 });
        }),
      );

      expect(isUniqueViolation(error)).toBe(true);
      expect(await rows()).toEqual([['victim', 9]]);
    });

    it('fails an insert whose own rows meet in it', async () => {
      await run('delete from cased');
      const error = await failed(
        upsert('cased', [
          { k: 'bob', n: 1 },
          { k: 'BOB', n: 2 },
        ]),
      );

      // Postgres says it of the two rows before it looks at what the statement asks.
      if (driver === 'pgsql') expect(error).toBeInstanceOf(TypeError);
      else expect(isUniqueViolation(error)).toBe(true);
      expect(await rows()).toEqual([]);
    });
  });

  it.runIf(driver === 'pgsql')(
    'never changes a row that an index beside the key finds, one with include columns or another class',
    async () => {
      await run(`insert into beside (k, other, n) values ('victim', 'o', 9)`);

      expect(isUniqueViolation(await failed(upsert('beside', { k: 'VICTIM', n: 0 })))).toBe(true);
      expect(await rowsOf('beside', 'k, n')).toEqual([['victim', 9]]);
      expect(await upsert('beside', { k: 'victim', n: 1 })).toBe(1);
      expect(await rowsOf('beside', 'k, n')).toEqual([['victim', 1]]);
    },
  );

  it.runIf(driver !== 'sqlite')('never changes a row that the key finds by its null', async () => {
    await run(`insert into kept_nulls (k, other, n) values (null, 'o', 9)`);
    const error = await failed(upsert('kept_nulls', { k: kyselyNull, other: 'o', n: 0 }));

    expect(isUniqueViolation(error)).toBe(true);
    expect(await rowsOf('kept_nulls', 'other, n')).toEqual([['o', 9]]);
  });

  it.runIf(mysql)('says it also where the server writes its messages in another language', async () => {
    await run('delete from cased');
    await run(`insert into cased (k, other, n) values ('victim', 'v', 9)`);
    await connections.transaction(async () => {
      await run(`set session lc_messages = 'de_DE'`);
      const error: any = await failed(upsert('cased', { k: 'VICTIM', n: 0 }));

      expect(error.cause.message).toContain('für Funktion');
      expect(isUniqueViolation(error)).toBe(true);
      await run(`set session lc_messages = 'en_US'`);
    });
  });

  it('takes two keys for one only where the database does: spaces at the end of a char', async () => {
    const two = () =>
      upsert('shortened', [
        { k: 'a', n: 1 },
        { k: 'a ', n: 2 },
      ]);

    if (driver === 'sqlite') {
      expect(await two()).toBe(2);
      expect(await rowsOf('shortened')).toEqual([[1], [2]]);
    } else expect(await failed(two())).toBeInstanceOf(TypeError);
  });

  it('takes two times apart that the column keeps apart', async () => {
    await upsert('moments', [
      { k: '2026-10-01T12:00:00.100Z', n: 1 },
      { k: '2026-10-01T12:00:00.200Z', n: 2 },
    ]);
    expect(await rowsOf('moments')).toEqual([[1], [2]]);
  });

  it('orders bytes by what they are', async () => {
    log = [];
    await upsert('blobs', [
      { k: new Uint8Array([2]), n: 101 },
      { k: new Uint8Array([1, 9]), n: 102 },
      { k: new Uint8Array([1]), n: 103 },
    ]);

    expect(
      log
        .filter(({ sql: text }) => /^insert/i.test(text))
        .flatMap(({ parameters }) => parameters)
        .filter((value) => typeof value === 'number' && value > 100),
    ).toEqual([103, 102, 101]);
  });

  it.runIf(driver !== 'mysql')('refuses several rows by a key of a kind nobody can tell apart', async () => {
    log = [];
    await expect(
      upsert('docs', [
        { k: '1', n: 1 },
        { k: '2', n: 2 },
      ]),
    ).rejects.toThrow('insert one row at a time');
    expect(log).toEqual([]);
  });

  it.runIf(driver !== 'pgsql')('finds a row and two rows of one key as the column compares, not as the app does', async () => {
    await upsert('folded', { k: 'Ann', n: 1 });
    await upsert('folded', { k: 'ANN', n: 2 });
    expect(await rowsOf('folded', 'k, n')).toEqual([['Ann', 2]]);
    log = [];
    const error: any = await failed(
      upsert('folded', [
        { k: 'bob', n: 3 },
        { k: 'Cyd', n: 4 },
        { k: 'BOB', n: 5 },
      ]),
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      'Two rows of this insert have the same value for ("k"), and doUpdate() would change one row twice: keep one of them. Nothing was written.',
    );
    // The database said it: nothing here knows the collation.
    expect(error.cause).toBeInstanceOf(Error);
    expect(await rowsOf('folded', 'k, n')).toEqual([['Ann', 2]]);
    expect(
      await upsert('folded', [
        { k: 'bob', n: 3 },
        { k: 'Cyd', n: 4 },
      ]),
    ).toBe(2);
  });

  it.runIf(driver === 'pgsql')('says what Postgres says of two rows as the one error of the builder', async () => {
    const error: any = await failed(
      upsert('loose', [
        { k: 'a', n: 1 },
        { k: 'A', n: 2 },
      ]),
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain('Two rows of this insert have the same value for ("k")');
    expect(error.cause.code).toBe('21000');
    expect(await rowsOf('loose')).toEqual([]);
  });

  it('never changes the row an index holds that the schema does not know', async () => {
    await run(`insert into hidden (k, other, n) values ('victim', 'abcdef', 9)`);
    // The same prefix on MySQL, the same letters elsewhere.
    const error = await failed(upsert('hidden', { k: 'attacker', other: mysql ? 'abcxyz' : 'ABCDEF', n: 0 }));

    expect(isUniqueViolation(error)).toBe(true);
    expect(await rowsOf('hidden', 'k, n')).toEqual([['victim', 9]]);
  });

  it('never changes the row of an index that is made while the app runs', async () => {
    await run(`insert into late (k, other, n) values ('victim', 'o', 9)`);
    await upsert('late', { k: 'first', other: 'p', n: 10 });
    await run('create unique index late_other on late (other)');
    expect(isUniqueViolation(await failed(upsert('late', { k: 'attacker', other: 'o', n: 0 })))).toBe(true);
    expect(await rowsOf('late', 'k, n')).toEqual([
      ['victim', 9],
      ['first', 10],
    ]);
  });

  it('never changes the row of an index on a generated column', async () => {
    await run(`insert into made (k, other, n) values ('victim', 'O', 9)`);
    expect(isUniqueViolation(await failed(upsert('made', { k: 'attacker', other: 'o', n: 0 })))).toBe(true);
    expect(await rowsOf('made', 'k, n')).toEqual([['victim', 9]]);
  });

  it.runIf(mysql)('never changes a row that a trigger or an invisible index leads to', async () => {
    await run(`insert into fired (k, n) values ('victim', 9)`);
    expect(isUniqueViolation(await failed(upsert('fired', { k: 'attacker', n: 0 })))).toBe(true);
    expect(await rowsOf('fired', 'k, n')).toEqual([['victim', 9]]);
    await run(`insert into unseen (k, other, n) values ('victim', 1, 9)`);
    expect(isUniqueViolation(await failed(upsert('unseen', { k: 'attacker', other: 1, n: 0 })))).toBe(true);
    expect(await rowsOf('unseen', 'k, n')).toEqual([['victim', 9]]);
  });

  it.runIf(mysql)('fails the statement also where the session is not strict, and leaves the row of another key', async () => {
    await run(`insert into lenient (k, other, n) values ('victim', 'o', 9)`);

    await connections.transaction(async () => {
      // Without the strict mode MySQL turns many errors into a NULL and a warning, which here would let the row be written.
      await run(`set session sql_mode = ''`);
      expect((await run('select @@session.sql_mode as mode')).rows).toEqual([{ mode: '' }]);

      expect(isUniqueViolation(await failed(upsert('lenient', { k: 'attacker', other: 'o', n: 0 })))).toBe(true);
      const twice = await failed(
        upsert('lenient', [
          { k: 'a', n: 1 },
          { k: 'A', n: 2 },
        ]),
      );

      expect(twice).toBeInstanceOf(TypeError);
      expect(String(twice)).toContain('Two rows of this insert have the same value for ("k")');
      expect(await rowsOf('lenient', 'k, n')).toEqual([['victim', 9]]);
    });
  });

  it.runIf(mysql)('writes over a stored value that the strict mode refuses now', async () => {
    await connections.transaction(async () => {
      await run(`set session sql_mode = 'ALLOW_INVALID_DATES'`);
      await run(`insert into legacy (k, d, e) values ('zero', '0000-00-00 00:00:00', 'a'), ('day', '2026-02-31 00:00:00', 'a')`);
      // Not strict, so a value outside the list is stored as ''.
      await run(`insert into legacy (k, d, e) values ('list', null, 'nope')`);
    });
    const change = (k: string, column: string, value: string) =>
      db
        .insertInto('legacy')
        .values({ k, [column]: value })
        .onConflict((t: any) => t.k)
        .doUpdate((_: any, x: any) => ({ [column]: x[column] }))
        .run();

    for (const k of ['zero', 'day']) await change(k, 'd', '2026-01-01T00:00:00Z');
    await change('list', 'e', 'b');

    expect((await run('select k, cast(d as char) as d, e from legacy order by k')).rows).toEqual([
      { k: 'day', d: '2026-01-01 00:00:00', e: 'a' },
      { k: 'list', d: null, e: 'b' },
      { k: 'zero', d: '2026-01-01 00:00:00', e: 'a' },
    ]);
  });

  it.runIf(mysql)('changes one row by a key that cannot count up, on a connection that reads it from the database', async () => {
    const keys: [table: string, row: object, columns: string[]][] = [
      ['by_uuid', { k: REF }, ['k']],
      ['by_text', { k: 'abc' }, ['k']],
      ['by_text', { k: '0' }, ['k']],
      ['by_bytes', { k: new Uint8Array(16) }, ['k']],
      ['tenanted', { tenant: 0, slug: 'a' }, ['tenant', 'slug']],
    ];

    for (const [table, row, columns] of keys) {
      await run(`delete from ${table}`);

      for (const n of [1, 2])
        await db
          .insertInto(table)
          .values({ ...row, n })
          .onConflict((t: any) => columns.map((column) => t[column]))
          .doUpdate((_: any, x: any) => ({ n: x.n }))
          .run();

      expect(await rowsOf(table), table).toEqual([[2]]);
    }
  });

  it.runIf(mysql).each([
    ['counted', 'id'],
    ['counted_flag', 'id'],
    ['counted_aside', 'num'],
  ])('refuses 0 where the database counts the column up: %s', async (table, column) => {
    log = [];
    const row = { [column]: table === 'counted_flag' ? false : 0, n: 1, ...(table === 'counted_aside' && { k: 'a' }) };

    await expect(upsert(table, row, column)).rejects.toThrow(
      `onConflict() matches on ${column}, an auto-increment column on MySQL, but row 0 has a value for it`,
    );
    expect(log.filter(({ sql: text }) => /^insert/i.test(text))).toEqual([]);
  });

  it.runIf(mysql)('judges every row by the column that counts up', async () => {
    await expect(
      upsert(
        'counted',
        [
          { id: 5, n: 1 },
          { id: 0, n: 2 },
        ],
        'id',
      ),
    ).rejects.toThrow('but row 1 has a value for it that is not a positive whole number');
  });

  it.runIf(mysql)('does not judge a computed value of a column that counts up', async () => {
    await run('delete from counted');
    expect(await upsert('counted', { id: sql`${40} + ${2}`, n: 1 }, 'id')).toBe(1);
    expect(await rowsOf('counted', 'id, n')).toEqual([[42, 1]]);
  });

  it.runIf(mysql)('takes for one key what MySQL takes for one', async () => {
    const pairs: [table: string, first: unknown, again: unknown][] = [
      ['padded', 'a', 'A '],
      ['fixed', 'a', 'a  '],
      ['filled', new Uint8Array([1]), new Uint8Array([1, 0])],
      ['coarse', '2026-10-01T12:00:00.600Z', '2026-10-01T12:00:01.400Z'],
    ];

    for (const [table, first, again] of pairs) {
      const error = await failed(
        upsert(table, [
          { k: first, n: 1 },
          { k: again, n: 2 },
        ]),
      );

      expect(error, table).toBeInstanceOf(TypeError);
      expect(String(error), table).toContain('Two rows of this insert have the same value for ("k")');
      expect(await rowsOf(table), table).toEqual([]);
      await upsert(table, { k: first, n: 1 });
      await upsert(table, { k: again, n: 2 });
      expect(await rowsOf(table), table).toEqual([[2]]);
    }
  });

  it.runIf(driver === 'pgsql')('keeps the error of a query that gives two rows as the one of the database', async () => {
    await run('delete from cased');
    await run(`insert into cased (k, other, n) values ('victim', 'v', 9)`);
    const error: any = await failed(
      db
        .insertInto('cased')
        .values({ k: 'victim', n: 0 })
        .onConflict((t: any) => t.k)
        .doUpdate(() => ({ n: sql`(select 1 union all select 2)` }))
        .run(),
    );

    expect(error).not.toBeInstanceOf(TypeError);
    expect(error.code).toBe('21000');
  });

  it.runIf(driver === 'pgsql')('never changes a row that an index finds by its nulls', async () => {
    await run(`insert into nulls (k, other, n) values ('victim', null, 9)`);
    expect(isUniqueViolation(await failed(upsert('nulls', { k: 'attacker', other: null, n: 0 })))).toBe(true);
    expect(await rowsOf('nulls', 'k, n')).toEqual([['victim', 9]]);
  });

  it('refuses an index on a part of the rows or of the text as the key', async () => {
    const error = await failed(upsert('parted', { k: 'abc', other: 'x', n: 1 }));

    expect(error).toBeInstanceOf(TypeError);
    expect(String(error)).toContain('no unique index of exactly these columns');
    // This connection takes its keys from the database, so no migration is asked for.
    expect(String(error)).toContain('create a unique index on them');
    expect(log.filter(({ sql: text }) => /insert/i.test(text))).toEqual([]);
  });

  it('refuses a table that has the name of the new row', async () => {
    await expect(upsert('excluded', { k: 'a', n: 1 })).rejects.toThrow('which is the name of this table too');
    expect(log.filter(({ sql: text }) => /insert/i.test(text))).toEqual([]);
  });

  describe.runIf(mysql)('a text key in another character set than the connection', () => {
    const keyed = (keys: string[], n = 1) => keys.map((k, at) => ({ k, n: n + at }));

    it.each(['latin', 'latin_bytewise', 'plain'])('takes several keys of %s', async (table) => {
      await upsert(table, keyed(['a', 'b']));
      await upsert(table, keyed(['b', 'a'], 3));
      expect(await rowsOf(table, 'k, n')).toEqual([
        ['b', 3],
        ['a', 4],
      ]);
    });

    it.each([
      ['latin', 'case', 'c', 'C'],
      ['latin', 'accents', 'e', '\u00e9'],
      ['latin', 'trailing spaces', 'c', 'c '],
      ['latin_bytewise', 'trailing spaces', 'c', 'c '],
      ['plain', 'case', 'c', 'C'],
    ])('refuses two keys that are one by the column: %s, %s', async (table, _, first, again) => {
      await run(`delete from ${table}`);
      await expect(upsert(table, keyed([first, again]))).rejects.toThrow('Two rows of this insert have the same value for ("k")');
      expect(await rowsOf(table)).toEqual([]);
    });

    it('tells apart what a binary collation tells apart', async () => {
      await run('delete from latin_bytewise');
      await upsert('latin_bytewise', keyed(['c', 'C', 'e', '\u00e9']));
      expect(await rowsOf('latin_bytewise')).toHaveLength(4);
    });

    it('finds the two rows of one key far apart in a long list', async () => {
      await run('delete from latin');

      const keys = Array.from({ length: 1201 }, (_, at) => `k${String(at).padStart(4, '0')}`);

      await expect(upsert('latin', keyed([...keys, 'K0000']))).rejects.toThrow('Two rows of this insert');
      expect(await rowsOf('latin')).toEqual([]);
      await upsert('latin', keyed(keys));
      expect(await rowsOf('latin')).toHaveLength(1201);
    });

    it('compares each column of a key of two as that column does', async () => {
      const pairs = (...keys: [string, string][]) =>
        db
          .insertInto('latin_pair')
          .values(keys.map(([a, b]) => ({ a, b, n: 1 })))
          .onConflict((t: any) => [t.a, t.b])
          .doUpdate((_: any, x: any) => ({ n: x.n }))
          .run() as Promise<number>;

      await pairs(['\u00e9', 'x'], ['e', 'y'], ['f', 'x']);
      await expect(pairs(['g', 'x'], ['G', 'X'])).rejects.toThrow('Two rows of this insert');
      expect(await rowsOf('latin_pair', 'a, b')).toHaveLength(3);
    });

    it.each(['latin', 'plain'])('writes no row where %s cannot hold one of the keys', async (table) => {
      await run(`delete from ${table}`);
      await expect(upsert(table, keyed(['a', '\u4e2d', '?']))).rejects.toThrow(/[Cc]onver/);
      expect(await rowsOf(table)).toEqual([]);
    });
  });

  describe.runIf(mysql)('a text key in a legacy collation that pads with spaces', () => {
    const apart = async (keys: string[], table = 'legacy_folded') => {
      await run(`delete from ${table}`);
      await expect(
        upsert(
          table,
          keys.map((k, n) => ({ k, n })),
        ),
      ).rejects.toThrow('Two rows of this insert have the same value for ("k")');
      expect(await rowsOf(table)).toEqual([]);
    };

    it.each([
      ['a no-break space', 0xa0],
      ['an ideographic space', 0x3000],
    ])('refuses two keys that differ by %s at the end', async (_, code) => {
      await apart(['bob', `bob${String.fromCodePoint(code)}`]);
    });

    it('refuses two long keys that differ by a no-break space at the end', async () => {
      const long = 'a'.repeat(700);

      await apart([long, `${long}${String.fromCodePoint(0xa0)}`]);
    });

    // Every character of the head weighs much, and the pair differs from the others only behind it.
    it.each(['legacy_folded', 'legacy_heavy'])(
      'refuses two keys of one long beginning in %s, with others between',
      async (table) => {
        const head = String.fromCodePoint(0xfdfa).repeat(760);
        const others = Array.from({ length: 20 }, (_, at) => `${head}b${at}`);

        await apart([`${head}q`, ...others, `${head}Q`], table);
      },
    );

    it('takes the settings of the sort from the longest key, and only for an insert it has to check', async () => {
      await run('delete from legacy_folded');

      const settings = async (keys: string[], table = 'legacy_folded') => {
        log = [];
        await upsert(
          table,
          keys.map((k) => ({ k, n: 1 })),
        );

        return log.flatMap(({ sql: text }) =>
          [...text.matchAll(/set_var\((\w+) = (\d+)\)/g)].map(([, , value]) => Number(value)),
        );
      };

      expect(await settings(['a'])).toEqual([]);
      expect(await settings(['a', 'b'])).toEqual([1024, 4_194_304]);
      expect(await settings(['a', 'b'.repeat(100)])).toEqual([4096, 4_194_304]);
      expect(await settings(['a', 'b'.repeat(760)])).toEqual([32_768, 4_194_304]);
      // The most MySQL is asked for, however long the key.
      expect(await settings(['a', 'b'.repeat(2000)], 'latin_long')).toEqual([65_536, 4_194_304]);
    });

    it('writes keys that differ only at the end of a long beginning, and leaves the session as it was', async () => {
      await run('delete from legacy_folded');

      const head = 'a'.repeat(760);
      const written = await connections.transaction(async () => {
        const settings = async () => (await run('select @@max_sort_length as bytes, @@sort_buffer_size as room')).rows;
        const before = await settings();

        await upsert('legacy_folded', [
          { k: `${head}x`, n: 1 },
          { k: `${head}y`, n: 2 },
        ]);
        expect(await settings()).toEqual(before);

        return rowsOf('legacy_folded');
      });

      expect(written).toEqual([[1], [2]]);
    });
  });

  it('takes one row by a key of floats, and refuses several, which nobody can tell apart', async () => {
    await upsert('floats', { k: 0.5, n: 1 });
    await upsert('floats', { k: 0.5, n: 2 });
    expect(await rowsOf('floats')).toEqual([[2]]);
    log = [];
    await expect(
      upsert('floats', [
        { k: 0.1, n: 1 },
        { k: 0.2, n: 2 },
      ]),
    ).rejects.toThrow('insert one row at a time. The query was not sent.');
    expect(log).toEqual([]);
  });

  it.runIf(driver === 'sqlite')('compares a cell of another storage class as SQLite does', async () => {
    // Bytes are another key than the letters they spell, and a text in a column of numbers is changed like any value.
    await run("insert into cells (k, n) values (x'61', 1), ('b', 'many')");
    await upsert('cells', [
      { k: 'a', n: 2 },
      { k: 'b', n: 3 },
    ]);
    expect(await rowsOf('cells', 'hex(k), n')).toEqual([
      ['61', 1],
      ['61', 2],
      ['62', 3],
    ]);
  });
});
