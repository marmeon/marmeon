/** The same write through the builder and through today's `Database`, and what each leaves in the row, read by neither. */
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { databaseOf } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

type Driver = (typeof drivers)[number];
/** What the column holds, as the database writes it as text: one for all, or one for each driver. */
type Stored = string | Readonly<Record<Driver, string>>;
type Both<T> = readonly [inserted: T, updated: T];

interface Twin {
  readonly given: Both<unknown>;
  readonly stored: Both<Stored>;
  /** What `Database` leaves instead on this driver, on purpose: it stores the text as it is given. */
  readonly differs?: Partial<Record<Driver, Both<string>>>;
}

const REF = '019a0000-0000-7000-8000-0000000000cd';
const NEXT_REF = '019a0000-0000-7000-8000-0000000000ef';
const HASH = 'h'.repeat(40);
const AT = '2026-10-01T14:00:00.250+02:00';
const NEXT_AT = new Date('2026-10-02T00:00:00Z');
const each = (sqlite: string, pgsql: string, mysql: string): Stored => ({ sqlite, pgsql, mysql });
/** SQLite and MySQL keep a UUID as text. */
const UPPER: Both<string> = [REF.toUpperCase(), NEXT_REF.toUpperCase()];

const TWINS: Readonly<Record<string, Twin>> = {
  views: { given: [5, -6], stored: ['5', '-6'] },
  note: { given: ['Grün 🌱', ''], stored: ['Grün 🌱', ''] },
  active: { given: [false, true], stored: [each('0', 'false', '0'), each('1', 'true', '1')] },
  price: { given: ['12.5', 7], stored: [each('12.5', '12.50', '12.50'), each('7', '7.00', '7.00')] },
  whole: { given: [900_719_925_474_099n, '1'], stored: ['900719925474099', '1'] },
  big: { given: [2n ** 53n + 1n, -5], stored: ['9007199254740993', '-5'] },
  ratio: { given: [0.1, 2], stored: ['0.1', each('2.0', '2', '2')] },
  seen_at: {
    given: [AT, NEXT_AT],
    stored: [
      each('2026-10-01T12:00:00.250Z', '2026-10-01 12:00:00.25+00', '2026-10-01 12:00:00.250'),
      each('2026-10-02T00:00:00.000Z', '2026-10-02 00:00:00+00', '2026-10-02 00:00:00.000'),
    ],
    differs: { sqlite: [AT, '2026-10-02T00:00:00.000Z'] },
  },
  born_on: { given: ['1815-12-10', '2026-02-28'], stored: ['1815-12-10', '2026-02-28'] },
  ref: {
    given: [REF.toUpperCase(), NEXT_REF.toUpperCase()],
    stored: [REF, NEXT_REF],
    differs: { sqlite: UPPER, mysql: UPPER },
  },
  raw: { given: [Buffer.from([0, 1, 255]), Buffer.from([])], stored: [each('0001FF', '0001ff', '0001FF'), ''] },
  data: {
    given: ['{"b":1,"a":"ä"}', '[1, 2]'],
    stored: [each('{"b":1,"a":"ä"}', '{"a": "ä", "b": 1}', '{"a": "ä", "b": 1}'), '[1, 2]'],
  },
  token: { given: [HASH, 'kept'], stored: [HASH, 'kept'] },
};

describe.each(drivers)('a write of the builder beside one of `Database`, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let kysely: Kysely<any>;

  beforeAll(async () => {
    ({ connections, close } = await written(driver, 'twins'));
    kysely = connections.get();
  });
  afterAll(() => close());
  beforeEach(async () => {
    await kysely.deleteFrom('written').execute();
  });

  /** The text the database makes of the column, so that no driver converts it. */
  async function read(id: number, column: string): Promise<unknown> {
    const of = sql.ref(column);
    const text =
      column === 'raw'
        ? driver === 'pgsql'
          ? sql`encode(${of}, 'hex')`
          : sql`hex(${of})`
        : driver === 'sqlite'
          ? // The connection parses a text that looks like JSON, so it is read behind a sign.
            sql`'=' || ${of}`
          : sql`cast(${of} as ${sql.raw(driver === 'mysql' ? 'char' : 'text')})`;
    const { rows } = await sql<{ x: unknown }>`select ${text} as x from written where id = ${id}`.execute(kysely);

    return driver === 'sqlite' && column !== 'raw' ? String(rows[0]?.x).slice(1) : rows[0]?.x;
  }

  const expected = (stored: Stored): string => (typeof stored === 'string' ? stored : stored[driver]);

  it.each(Object.entries(TWINS))('%s', async (column, { given, stored, differs }) => {
    const db: any = databaseOf<WrittenTables>(connections);
    const ours: Both<string> = [expected(stored[0]), expected(stored[1])];
    const theirs = differs?.[driver] ?? ours;

    // Keeps the list of differences honest.
    if (differs?.[driver]) expect(theirs).not.toEqual(ours);

    await db
      .insertInto('written')
      .values({ id: 1, name: 'a', [column]: given[0] })
      .run();
    await kysely
      .insertInto('written')
      .values({ id: 2, name: 'a', [column]: given[0] })
      .execute();
    expect([await read(1, column), await read(2, column)]).toEqual([ours[0], theirs[0]]);

    expect(
      await db
        .update('written')
        .set({ [column]: given[1] })
        .where((t: any) => t.id.eq(1))
        .run(),
    ).toBe(1);
    await kysely
      .updateTable('written')
      .set({ [column]: given[1] })
      .where('id', '=', 2)
      .execute();
    expect([await read(1, column), await read(2, column)]).toEqual([ours[1], theirs[1]]);

    expect(
      await db
        .deleteFrom('written')
        .where((t: any) => t.id.eq(1))
        .run(),
    ).toBe(1);
    await kysely.deleteFrom('written').where('id', '=', 2).execute();
    expect(await kysely.selectFrom('written').select('id').execute()).toEqual([]);
  });
});
