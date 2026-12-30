import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { coalesce, readsOn, sql } from './builder.ts';
import { meet, typeOfConstant, type Part } from './columns.ts';
import { databaseOf } from './database.ts';
import { constant } from './constant.ts';
import { many } from './relations.ts';
import { DIALECTS } from './dialects.ts';
import { NOT_SENT } from './guard.ts';
import { Repository } from './repository.ts';
import { merged, summedType, type ColumnClass, type ColumnType } from './operands.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

type Driver = (typeof drivers)[number];
/** The same names on each, in the types a tool other than the migrations gives them. */
const TABLE: Record<Driver, string> = {
  sqlite:
    'id integer primary key, txt text collate nocase, other text, big bigint, small int, part real, fine numeric(20,6), rough numeric(10,2), at timestamp, stamp datetime, ref uuid, flag boolean, doc json, odd any, odder point, bytes blob, exact text',
  pgsql:
    'id integer primary key, txt varchar(20), other text, big bigint, small smallint, part double precision, fine numeric(20,6), rough numeric(10,2), at timestamptz, stamp timestamp, ref uuid, flag boolean, doc jsonb, plain json, odd inet, odder time, wide numeric(65,30), bytes bytea, exact varchar(20)',
  mysql:
    'id integer primary key, txt varchar(20) collate utf8mb4_0900_ai_ci, other varchar(20) character set latin1, third varchar(20) collate utf8mb4_general_ci, big bigint, small bigint unsigned, part double, fine decimal(20,6), rough decimal(10,2), at datetime(6), stamp timestamp(3) null, flag tinyint(1), doc json, odd time, odder year, wide decimal(65,30), whole decimal(60,0), bytes varbinary(10), exact varchar(20) collate utf8mb4_bin',
};

describe.each(drivers)('one column of tables that another tool made, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const db = readsOn<any>(() => connections.get()) as any;
  const run = (text: string) => kyselySql.raw(text).execute(connections.get() as any);

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await run(`create table cells (${TABLE[driver]})`);
    await run('create table money (id integer primary key, price decimal(10,2), fine decimal(30,20), mid decimal(20,14))');
    await run('insert into money values (1, 1.50, 2.5, 3.5), (2, 2.25, 4.5, 5.5)');
    await run(
      'create table sizes (id integer primary key, coarse decimal(20,2), four decimal(10,4), ten decimal(20,10), fine decimal(30,20))',
    );
    await run(
      'insert into sizes values (1, 1.1, 1.0001, 7, 0.0000001), (2, -19.99, 2.0002, 8, -0.00000015), (3, 200000.5, 3, 9, 3)',
    );
    await run('create table heavy (id integer primary key, amount decimal(20,2), fine decimal(30,20))');
    await run('insert into heavy values (1, 9999999999999.99, 1), (2, 9999999999999.99, 1)');
    await run(
      'create table wider (id integer primary key, four decimal(30,4), none decimal(20,2), two decimal(20,2), big decimal(30,2))',
    );
    await run(
      'insert into wider values (1, 500000000000.0001, null, 9999999999999.99, 100000000000000000000), (2, 0.0002, null, 9999999999999.99, 18446744073709551616)',
    );
  });
  afterAll(() => close());

  /** What a query gives for the column `x` over the two rows, sorted by its text. */
  async function put(rows: readonly Record<string, string>[], build: (row: (id: number, of: (c: any) => unknown) => any) => any) {
    await run('delete from cells');
    for (const [index, row] of rows.entries())
      await run(`insert into cells (id, ${Object.keys(row).join(', ')}) values (${index + 1}, ${Object.values(row).join(', ')})`);
    const query = build((id, of) =>
      db
        .from('cells')
        .where((c: any) => c.id.eq(id))
        .select((c: any) => ({ x: of(c) })),
    );

    return ((await query.rows()) as { x: unknown }[]).map(({ x }) => x).toSorted((a, b) => (String(a) < String(b) ? -1 : 1));
  }

  it('gives a number beyond 2^53 beside a fraction as one of JavaScript', async () => {
    const rows = [{ big: '9007199254740993', part: '1.5' }];

    expect(await put(rows, (row) => row(1, (c) => c.big).unionAll(() => row(1, (c) => c.part)))).toEqual([1.5, 9007199254740992]);
    // Alone, and beside a whole number, it is refused as in any other query.
    await expect(put(rows, (row) => row(1, (c) => c.big).unionAll(() => row(1, (c) => c.id)))).rejects.toThrow(RangeError);
  });

  const total = () => db.from('money').select((m: any, fn: any) => ({ x: fn.sum(m.price) }));
  const fine = () => db.from('money').select((m: any) => ({ x: m.fine }));
  const mid = () => db.from('money').select((m: any) => ({ x: m.mid }));
  const values = async (query: { rows(): Promise<unknown> }) =>
    ((await query.rows()) as { x: unknown }[]).map(({ x }) => Number(x)).toSorted((a, b) => a - b);

  it('gives two sums and a finer decimal in every order, and nested in every way', async () => {
    for (const query of [
      total().unionAll(total).unionAll(fine),
      total().unionAll(fine).unionAll(total),
      fine().unionAll(total).unionAll(total),
      total().unionAll(() => total().unionAll(fine)),
      db
        .from({ q: total().unionAll(total) })
        .select(({ q }: any) => ({ x: q.x }))
        .unionAll(fine),
    ])
      expect(await values(query)).toEqual([2.5, 3.75, 3.75, 4.5]);
  });

  const of = (table: string, name: string) => () => db.from(table).select((t: any) => ({ x: t[name] }));
  const sum = (table: string, name: string) => () => db.from(table).select((t: any, fn: any) => ({ x: fn.sum(t[name]) }));
  const texts = async (query: { rows(): Promise<unknown> }) =>
    ((await query.rows()) as { x: string }[]).map(({ x }) => x).toSorted();
  /** As a decimal of so many digits after the point is read. */
  const padded = (scale: number, values: readonly string[]) =>
    values
      .map((value) => {
        const [whole, fraction = ''] = value.split('.') as [string, string?];

        return `${whole}.${fraction.padEnd(scale, '0')}`;
      })
      .toSorted();

  it.runIf(driver === 'sqlite')('counts the digits of two sums at the finer of their scales', async () => {
    const query = sum('money', 'price')().unionAll(sum('wider', 'four'));

    await expect(texts(query)).rejects.toThrow('more than the 15 digits');
  });

  it.runIf(driver === 'sqlite')('counts the digits of a sum in coalesce() beside a value that is none', async () => {
    const query = db.from('wider').select((t: any, fn: any) => ({ x: coalesce(fn.max(t.none), fn.sum(t.two)) }));

    await expect(query.rows()).rejects.toThrow('more than the 15 digits');
  });

  it.runIf(driver === 'sqlite')('reads a whole number beyond 2^53 with every digit of the double', async () => {
    expect(await texts(of('wider', 'big')())).toEqual(['100000000000000000000.00', '18446744073709551616.00']);
  });

  const sevens = (count: number) => '7'.repeat(count);
  const fine20 = () => of('money', 'fine')();
  const price = () => of('money', 'price')();
  const given = (value: string) => () => db.from('money').select(() => ({ x: constant(value) }));
  const orElse = (value: string) => () => db.from('money').select((m: any) => ({ x: coalesce(m.price, value) }));

  it.runIf(driver !== 'sqlite').each<[string, () => any, string, number]>([
    ['a constant() beside 20 digits', () => fine20().unionAll(given(sevens(46))), `${sevens(46)}.${'0'.repeat(20)}`, 66],
    [
      'a constant() before 20 digits',
      () =>
        price()
          .unionAll(given(sevens(50)))
          .unionAll(fine20),
      `${sevens(50)}.${'0'.repeat(20)}`,
      70,
    ],
    [
      'a constant() of a query in from()',
      () =>
        db
          .from({ q: price().unionAll(given(sevens(50))) })
          .select(({ q }: any) => ({ x: q.x }))
          .unionAll(fine20),
      `${sevens(50)}.${'0'.repeat(20)}`,
      70,
    ],
    [
      'a constant() under max()',
      () =>
        db
          .from({ q: price().unionAll(given(sevens(50))) })
          .select(({ q }: any, fn: any) => ({ x: fn.max(q.x) }))
          .unionAll(fine20),
      `${sevens(50)}.${'0'.repeat(20)}`,
      70,
    ],
    ['a value of coalesce() beside 20 digits', () => orElse(sevens(50))().unionAll(fine20), `1.50${'0'.repeat(18)}`, 70],
  ])('keeps every digit of %s, or refuses it on MySQL', async (_, build, read, digits) => {
    if (driver === 'pgsql') return expect(await texts(build())).toContain(read);
    const error = await texts(build()).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain(`"x" would need ${digits} digits`);
    expect((error as Error).message).not.toContain('777');
  });

  it.runIf(driver !== 'sqlite')('keeps every digit of a value of coalesce() alone, or refuses it on MySQL', async () => {
    const query = db.from('wider').select((t: any) => ({ x: coalesce(t.none, sevens(64)) }));

    if (driver === 'pgsql') return expect(await texts(query)).toEqual([`${sevens(64)}.00`, `${sevens(64)}.00`]);
    const error = await texts(query).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('more than the 63 digits before the point');
    expect((error as Error).message).not.toContain('777');
  });

  it.runIf(driver !== 'sqlite')('reads the largest value that fits beside a decimal unchanged', async () => {
    const nines = `${'9'.repeat(45)}.${'9'.repeat(20)}`;
    const beside = fine20()
      .unionAll(given(`-000${nines}`))
      .unionAll(given('000'));
    const alone = db.from('wider').select((t: any) => ({ x: coalesce(t.none, `-000${'9'.repeat(63)}`) }));

    expect(await texts(beside)).toEqual(expect.arrayContaining([`-${nines}`, `0.${'0'.repeat(20)}`]));
    expect(await texts(alone)).toEqual([`-${'9'.repeat(63)}.00`, `-${'9'.repeat(63)}.00`]);
  });

  it.each([
    ['coarse', 'fine'],
    ['fine', 'coarse'],
  ])('reads %s before %s with the digits of each value, not those of a double', async (first, second) => {
    const query = of('sizes', first)().unionAll(of('sizes', second));

    expect(await texts(query)).toEqual(padded(20, ['1.1', '-19.99', '200000.5', '0.0000001', '-0.00000015', '3']));
  });

  it.each<[string, () => any, number, string[]]>([
    ['a small sum beside 20 digits', () => sum('money', 'price')().unionAll(of('money', 'fine')), 20, ['3.75', '2.5', '4.5']],
    [
      'a large sum beside 10 digits',
      () => sum('sizes', 'coarse')().unionAll(of('sizes', 'ten')),
      10,
      ['199981.61', '7', '8', '9'],
    ],
    [
      'a sum of 2 digits, one of 4 and 20 digits',
      () => sum('sizes', 'coarse')().unionAll(sum('sizes', 'four')).unionAll(of('money', 'fine')),
      20,
      ['199981.61', '6.0003', '2.5', '4.5'],
    ],
    [
      'a sum of 4 digits, one of 2 and 20 digits',
      () => sum('sizes', 'four')().unionAll(sum('sizes', 'coarse')).unionAll(of('money', 'fine')),
      20,
      ['199981.61', '6.0003', '2.5', '4.5'],
    ],
  ])('reads %s', async (_, query, scale, values) => {
    expect(await texts(query())).toEqual(padded(scale, values));
  });

  it('reads a sum beside a finer decimal inside a relation too', async () => {
    const rows = await db
      .from({ m: 'money' })
      .where(({ m }: any) => m.id.eq(1))
      .select(() => ({
        all: many(
          sum('money', 'price')()
            .unionAll(of('money', 'fine'))
            .orderBy((r: any) => r.x),
        ),
      }))
      .rows();

    expect(rows[0].all.map(({ x }: any) => x)).toEqual(padded(20, ['2.5', '3.75', '4.5']));
  });

  it('still refuses a sum beyond the 15 digits of SQLite at its own scale, inside a whole too', async () => {
    const query = sum('heavy', 'amount')().unionAll(of('heavy', 'fine'));

    if (driver === 'sqlite') await expect(query.rows()).rejects.toThrow('more than the 15 digits');
    else expect(await texts(query)).toEqual(padded(20, ['19999999999999.98', '1', '1']));
  });

  it('counts the digits of a sum again for a sum over it', async () => {
    const grouped = () => db.from({ q: total() }).select(({ q }: any, fn: any) => ({ x: fn.sum(q.x) }));
    const whole = () => db.from({ q: total().unionAll(total) }).select(({ q }: any, fn: any) => ({ x: fn.sum(q.x) }));

    // 52 digits before the point and 14 after it: 8 and 22 and 22.
    for (const [sums, found] of [
      [grouped, [3.5, 3.75, 5.5]],
      [whole, [3.5, 5.5, 7.5]],
    ] as const) {
      const query = sums().unionAll(mid);

      if (driver === 'mysql')
        await expect(query.rows()).rejects.toThrow('"x" would need 66 digits to hold the decimals of every query of unionAll()');
      else expect(await values(query)).toEqual(found);
    }
  });

  it('writes decimals with the digits of the finer one, whichever comes first, and finds equal ones', async () => {
    const rows = [{ fine: '1.500000', rough: '1.50' }];

    expect(await put(rows, (row) => row(1, (c) => c.rough).unionAll(() => row(1, (c) => c.fine)))).toEqual([
      '1.500000',
      '1.500000',
    ]);
    expect(await put(rows, (row) => row(1, (c) => c.fine).union(() => row(1, (c) => c.rough)))).toEqual(['1.500000']);
    expect(await put(rows, (row) => row(1, (c) => c.rough).union(() => row(1, (c) => c.fine)))).toEqual(['1.500000']);
    expect(await put(rows, (row) => row(1, (c) => c.rough).intersect(() => row(1, () => constant('1.5'))))).toEqual(['1.50']);
    // Each value in the digits of the finer column, whichever of them comes first.
    const finer = [{ fine: '1.2345', rough: '1.50' }];

    expect(await put(finer, (row) => row(1, (c) => c.fine).union(() => row(1, (c) => c.rough)))).toEqual([
      '1.234500',
      '1.500000',
    ]);
    expect(await put(finer, (row) => row(1, (c) => c.rough).union(() => row(1, (c) => c.fine)))).toEqual([
      '1.234500',
      '1.500000',
    ]);
  });

  it('takes two whole numbers of different size for one', async () => {
    const small = driver === 'mysql' ? '7' : '-7';

    expect(await put([{ big: '-7', small }], (row) => row(1, (c) => c.big).unionAll(() => row(1, (c) => c.small)))).toEqual([
      Number('-7'),
      Number(small),
    ]);
    // A value goes in as what holds both.
    expect(
      await put([{ big: '1', small: '2' }], (row) =>
        row(1, (c) => c.small)
          .unionAll(() => row(1, () => constant(-40_000)))
          .unionAll(() => row(1, (c) => c.big)),
      ),
    ).toEqual([-40_000, 1, 2]);
  });

  it('gives what a query groups by another form, computed as it is', async () => {
    await run('delete from cells');
    await run(
      `insert into cells (id, txt, other, small, part) values (1, 'a', 'b', 3, 1.5), (2, null, 'b', 3, null), (3, 'a', 'c', null, null)`,
    );
    const values = async (query: any) => (await query.rows()).map(({ x, n }: any) => `${x} ${n}`).toSorted();

    expect(
      await values(
        db
          .from({ c: 'cells' })
          .groupBy(({ c }: any) => coalesce(c.small, c.id))
          .select(({ c }: any, fn: any) => ({ x: coalesce(c.small, c.id), n: fn.count() }))
          .unionAll(() =>
            db
              .from('cells')
              .where((c: any) => c.id.eq(1))
              .select((c: any) => ({ x: c.part, n: constant(0) })),
          ),
      ),
    ).toEqual(['1.5 0', '3 3']);
    expect(
      await values(
        db
          .from({ c: 'cells' })
          .groupBy(({ c }: any) => coalesce(c.txt, c.other))
          .select(({ c }: any, fn: any) => ({ x: coalesce(c.txt, c.other), n: fn.count() }))
          .union(() =>
            db
              .from({ c: 'cells' })
              .groupBy(({ c }: any) => c.other)
              .select(({ c }: any, fn: any) => ({ x: c.other, n: fn.count() })),
          ),
      ),
    ).toEqual(['a 2', 'b 1', 'b 2', 'c 1']);
    expect(
      await values(
        db
          .from({ c: 'cells' })
          .groupBy(({ c }: any) => coalesce(c.small, c.id))
          .select(({ c }: any) => ({ x: coalesce(c.small, c.id) }))
          .unionAll(() =>
            db
              .from('cells')
              .where((c: any) => c.id.eq(1))
              .select((c: any) => ({ x: c.part })),
          ),
      ),
    ).toEqual(['1.5 undefined', '3 undefined']);
  });

  it('compares times by the instant, and keeps what is stored where nothing is compared', async () => {
    const same = driver === 'mysql' ? "'2026-01-01 00:00:00.123'" : "'2026-01-01T00:00:00.123Z'";
    const later = driver === 'mysql' ? "'2026-01-01 00:00:00.123456'" : "'2026-01-01T00:00:00.123456Z'";
    const text = '2026-01-01T00:00:00.123Z';

    expect(await put([{ at: same, stamp: same }], (row) => row(1, (c) => c.at).union(() => row(1, (c) => c.stamp)))).toEqual([
      text,
    ]);
    // What is finer than a row shows is compared by the servers, as eq() does.
    expect(await put([{ at: later, stamp: same }], (row) => row(1, (c) => c.at).union(() => row(1, (c) => c.stamp)))).toEqual(
      driver === 'sqlite' ? [text] : [text, text],
    );
    expect(await put([{ at: later, stamp: same }], (row) => row(1, (c) => c.at).unionAll(() => row(1, (c) => c.stamp)))).toEqual([
      text,
      text,
    ]);
  });

  it('compares text letter for letter', async () => {
    const rows = [{ txt: "'Bob'", other: "'bob'" }];
    const third = driver === 'mysql' ? 'third' : 'other';

    if (driver === 'mysql') rows[0] = { ...rows[0]!, third: "'BOB'" } as never;
    // SQLite compares by the collation of the first query's column, as eq() does.
    expect(await put(rows, (row) => row(1, (c) => c.txt).union(() => row(1, (c) => c.other)))).toHaveLength(
      driver === 'sqlite' ? 1 : 2,
    );
    expect(await put(rows, (row) => row(1, (c) => c.other).union(() => row(1, (c) => c.txt)))).toEqual(['Bob', 'bob']);
    // Three collations that MySQL puts together in no way of its own.
    expect(
      await put(rows, (row) =>
        row(1, (c) => c.other)
          .unionAll(() => row(1, (c) => c.txt))
          .unionAll(() => row(1, (c) => c[third])),
      ),
    ).toHaveLength(3);
    expect(await put(rows, (row) => row(1, (c) => c[third]).union(() => row(1, () => constant('bob'))))).toHaveLength(
      driver === 'mysql' ? 2 : 1,
    );
  });

  it('keeps a long value beside a column in coalesce(), whatever the column', async () => {
    const long = '\u00e9'.repeat(80_000);
    const bytes = new Uint8Array(80_000).fill(1);
    const cells = () => db.from('cells');
    const lengths = async (query: any) =>
      ((await query.rows()) as { x: { length: number } | null }[]).map(({ x }) => x?.length ?? 0).toSorted((a, b) => a - b);

    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    // MySQL takes the length of such a column for that of what stands beside it, and cuts there.
    for (const [column, value] of [...['txt', 'other', 'exact'].map((name) => [name, long] as const), ['bytes', bytes] as const])
      for (const beside of column === 'bytes' ? [value] : [value, constant(long)]) {
        const filled = () => cells().select((c: any) => ({ x: coalesce(c[column], beside) }));
        const empty = () => cells().select((c: any) => ({ x: c[column] }));

        expect(await lengths(filled().unionAll(empty)), column).toEqual([0, 80_000]);
        expect(await lengths(empty().union(filled)), column).toEqual([0, 80_000]);
        expect(
          await lengths(
            db
              .from({ q: filled().limit(1) })
              .select(({ q }: any) => ({ x: q.x }))
              .unionAll(empty),
          ),
          column,
        ).toEqual([0, 80_000]);
      }

    // In a condition of such a query the column is compared as it is anywhere else.
    const found = cells()
      .where((c: any) => coalesce(c.exact, long).eq(long))
      .select((c: any) => ({ x: c.id }))
      .unionAll(() =>
        cells()
          .where((c: any) => c.id.ne(1))
          .select((c: any) => ({ x: c.id })),
      );

    expect(await found.rows()).toEqual([{ x: 1 }]);
  });

  it.runIf(driver === 'mysql')('refuses a long value of sql that queries put together would cut', async () => {
    const long = 'x'.repeat(20_000);
    const cells = () => db.from('cells');
    const why = 'here: it is longer than MySQL keeps in a query that is read again';

    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    for (const of of [
      (c: any) => sql`coalesce(${c.txt}, ${long})`,
      (c: any) => sql`${coalesce(c.txt, long)}`,
      () => sql`${sql`${long}`}`,
      () => sql`${new Uint8Array(70_000)}`,
    ]) {
      const query = cells().select((c: any) => ({ x: of(c) }));

      await expect(query.unionAll(() => cells().select((c: any) => ({ x: c.txt }))).rows()).rejects.toThrow(why);
    }

    // Counted by its characters, of four bytes each at most: two units of JavaScript make one of these.
    const wide = '\u{1F600}'.repeat(16_383);
    const given = (await cells()
      .select(() => ({ x: sql`${wide}` }))
      .unionAll(() => cells().select((c: any) => ({ x: c.txt })))
      .rows()) as { x: string | null }[];

    expect(given.map(({ x }) => x).filter((x) => x !== null)).toEqual([wide]);

    // Short, or in a condition, or on its own, it goes as it is.
    expect(
      await cells()
        .select(() => ({ x: sql`${'short'}` }))
        .unionAll(() =>
          cells()
            .where(() => sql`${long} = ${long}`)
            .select(() => ({ x: sql`${'also'}` })),
        )
        .rows(),
    ).toHaveLength(2);
    expect(
      await cells()
        .select(() => ({ x: sql`length(${long})` }))
        .rows(),
    ).toHaveLength(1);
  });

  it.runIf(driver === 'mysql')('compares a long coalesce() as the column does, in what queries put together judge', async () => {
    const long = '\u00e9'.repeat(20_000);
    const cells = () => db.from('cells');

    await run('delete from cells');
    await run(`insert into cells (id, txt) values (1, 'a')`);
    // A comparison in what is selected: whatever the collation of the column says of the letter case.
    const compared = await cells()
      .select((c: any) => ({ x: coalesce(c.txt, long).eq('A') }))
      .unionAll(() => cells().select((c: any) => ({ x: c.id.eq(0) })))
      .rows();

    expect(compared.map(({ x }: any) => x).toSorted()).toEqual([false, true]);
    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    const filled = () => cells().select((c: any) => ({ x: coalesce(c.exact, long) }));

    expect(
      await db
        .from({ o: 'cells' })
        .where(() => (filled().unionAll(filled).limit(1).asValue() as any).eq(long))
        .select(({ o }: any) => ({ id: o.id }))
        .rows(),
    ).toEqual([{ id: 1 }]);
    // The rows of a whole are values again, also where it stands in a condition: beyond 65535 bytes too.
    const huge = 'x'.repeat(70_000);
    const whole = () => cells().select((c: any) => ({ x: coalesce(c.exact, huge) }));

    expect(
      await db
        .from({ o: 'cells' })
        .where(() => (whole().union(whole).limit(1).asValue() as any).eq(huge))
        .select(({ o }: any) => ({ id: o.id }))
        .rows(),
    ).toEqual([{ id: 1 }]);
  });

  // A long bound text stays whole in every select that keeps its rows, not only in queries put together.
  const LONG = 'é'.repeat(70_000);
  const long: Record<string, () => any> = {
    'from() with a limit': () => db.from({ q: beside().limit(1) }).select(({ q }: any) => ({ x: q.x })),
    'distinct()': () => beside().distinct(),
    'a group': () =>
      db
        .from({ c: 'cells' })
        .groupBy(({ c }: any) => c.id)
        .select(({ c }: any, fn: any) => ({ x: fn.max(coalesce(c.exact, LONG)) })),
    'a join and an order': () =>
      db
        .from({ c: 'cells' })
        .innerJoin({ d: 'cells' }, ({ c, d }: any) => d.id.eq(c.id))
        .orderBy(({ d }: any) => d.id)
        .select(({ c }: any) => ({ x: coalesce(c.exact, LONG) })),
    'asValue()': () =>
      db.from('cells').select(() => ({
        x: db
          .from({ b: 'cells' })
          .orderBy(({ b }: any) => b.id)
          .select(({ b }: any) => ({ x: coalesce(b.exact, LONG) }))
          .limit(1)
          .asValue(),
      })),
    'many() with a limit': () => db.from('cells').select(() => ({ x: many(beside().limit(1)) })),
  };
  const beside = () => db.from({ b: 'cells' }).select(({ b }: any) => ({ x: coalesce(b.exact, LONG) }));

  it.each(Object.keys(long))('gives a long value beside a column whole through %s', async (name) => {
    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    const [row] = (await long[name]!().rows()) as { x: string | readonly { x: string }[] }[];

    expect(typeof row!.x === 'string' ? row!.x : row!.x[0]!.x).toBe(LONG);
  });

  it('finds a long value in the rows of a query that gives it beside a column', async () => {
    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    const read = () => db.from({ q: beside().limit(1) });
    const found = await read()
      .where(({ q }: any) => q.x.eq(LONG))
      .select(({ q }: any) => ({ x: q.x }))
      .rows();
    const ids = await db
      .from({ o: 'cells' })
      .where(() =>
        (
          read()
            .orderBy(({ q }: any) => q.x)
            .select(({ q }: any) => ({ x: q.x }))
            .limit(1)
            .asValue() as any
        ).eq(LONG),
      )
      .select(({ o }: any) => ({ id: o.id }))
      .rows();

    expect(found).toEqual([{ x: LONG }]);
    expect(ids).toEqual([{ id: 1 }]);
  });

  it.runIf(driver === 'mysql')(
    'refuses a long value of sql in what a nested query selects, unless it says its length',
    async () => {
      const why = 'here: it is longer than MySQL keeps in a query that is read again';
      const of = (value: (c: any) => unknown) =>
        db
          .from({
            q: db
              .from('cells')
              .select((c: any) => ({ x: value(c) }))
              .limit(1),
          })
          .select(({ q }: any) => ({ x: q.x }));

      await run('delete from cells');
      await run('insert into cells (id) values (1)');
      for (const value of [
        () => sql`${LONG}`,
        () => sql`${new Uint8Array(70_000)}`,
        () => sql`cast(${LONG} as char)`,
        () => sql`convert(${LONG} using utf8mb4)`,
      ])
        await expect(of(value).rows()).rejects.toThrow(why);
      await expect(
        db
          .from('cells')
          .select(() => ({ x: sql`${LONG}` }))
          .distinct()
          .rows(),
      ).rejects.toThrow(why);
      expect(await of(() => sql`cast(${LONG} as char(70000))`).rows()).toEqual([{ x: LONG }]);
      expect(await of(() => sql`cast(${LONG} as binary(140000))`).rows()).toHaveLength(1);
      expect(await of(() => sql`cast(${JSON.stringify({ a: LONG })} as json)`).rows()).toHaveLength(1);
    },
  );

  it.runIf(driver === 'mysql')('keeps a long value whole with another collation of the connection', async () => {
    await run('delete from cells');
    await run('insert into cells (id) values (1)');
    await (connections.get() as any).transaction().execute(async (trx: any) => {
      await kyselySql.raw("set collation_connection = 'utf8mb4_unicode_ci'").execute(trx);
      const rows = await (readsOn<any>(() => trx) as any)
        .from({
          q: db
            .from('cells')
            .select((c: any) => ({ x: coalesce(c.txt, LONG) }))
            .limit(1),
        })
        .select(({ q }: any) => ({ x: q.x }))
        .rows();

      expect(rows).toEqual([{ x: LONG }]);
      await kyselySql.raw("set collation_connection = 'utf8mb4_0900_ai_ci'").execute(trx);
    });
  });

  it.runIf(driver === 'sqlite')('reads a document that is a whole number beyond 2^53 as Postgres does', async () => {
    class Cells extends Repository<'cells', any> {
      static table = 'cells' as const;
    }
    const root = databaseOf(connections) as any;
    const read = () => db.from('cells').select((c: any) => ({ doc: c.doc }));
    const found = JSON.parse('9007199254740993') as number;

    await run('delete from cells');
    await run('insert into cells (id, doc) values (1, 9007199254740993)');
    expect(
      await db
        .from('cells')
        .select((c: any) => ({ doc: c.doc }))
        .rows(),
    ).toEqual([{ doc: found }]);
    expect((await db.from('cells').rows())[0].doc).toBe(found);
    expect(
      await db
        .from({ s: read() })
        .select(({ s }: any) => ({ doc: s.doc }))
        .rows(),
    ).toEqual([{ doc: found }]);
    expect(await read().unionAll(read).rows()).toEqual([{ doc: found }, { doc: found }]);
    expect(
      await db
        .from('cells')
        .select(() => ({ all: many(db.from({ b: 'cells' }).select(({ b }: any) => ({ doc: b.doc }))) }))
        .rows(),
    ).toEqual([{ all: [{ doc: found }] }]);
    expect(
      await root
        .update('cells')
        .set({ txt: 'x' })
        .where((c: any) => c.id.eq(1))
        .returning((c: any) => ({ doc: c.doc }))
        .rows(),
    ).toEqual([{ doc: found }]);
    expect((await (new Cells(connections) as any).find(1)).doc).toBe(found);
  });

  it.runIf(driver === 'mysql')('gives bit columns as bytes in many()', async () => {
    await run('create table bits (id integer primary key, mask bit(16))');
    await run("insert into bits values (1, b'0000000100000010')");

    expect(
      await db
        .from('bits')
        .select(() => ({ all: many(db.from({ b: 'bits' }).select(({ b }: any) => ({ mask: b.mask }))) }))
        .rows(),
    ).toEqual([{ all: [{ mask: Buffer.from([1, 2]) }] }]);
  });

  // A cast would give the value a collation of its own, which the column's then has to give way to, or the statement fails.
  it.runIf(driver === 'mysql')('binds a constant() in sql of the app as a plain value', async () => {
    await run('delete from cells');
    await run(`insert into cells (id, txt, other, third) values (1, 'a', 'a', 'a'), (2, 'b', 'b', 'b')`);
    const ids = async (condition: (c: any) => unknown) =>
      (
        (await db
          .from('cells')
          .where(condition)
          .select((c: any) => ({ id: c.id }))
          .rows()) as { id: number }[]
      ).map(({ id }) => id);

    for (const name of ['txt', 'other', 'third'])
      expect(await ids((c) => sql<boolean>`${c[name]} = ${constant('A')}`), name).toEqual([1]);
    // As a value of its own it stays what the other databases need it to be.
    expect(await ids((c) => sql<boolean>`${c.third} = ${constant(true)} or ${c.id} = ${constant(2)}`)).toEqual([2]);
  });

  it('compares a constant() beside a column as the value it is', async () => {
    await run('delete from cells');
    await run(`insert into cells (id, txt, exact) values (1, 'a', 'a'), (2, null, null)`);
    const ids = async (condition: (c: any) => unknown) =>
      (
        (await db
          .from('cells')
          .where(condition)
          .select((c: any) => ({ id: c.id }))
          .orderBy((c: any) => c.id)
          .rows()) as { id: number }[]
      ).map(({ id }) => id);
    // As the column compares: whatever its collation says of the letter case.
    const plain = await ids((c) => c.txt.eq('A'));

    expect(plain).toEqual(driver === 'pgsql' ? [] : [1]);
    expect(await ids((c) => c.txt.eq(constant('A')))).toEqual(plain);
    expect(await ids((c) => (constant('A') as any).eq(c.txt))).toEqual(plain);
    expect(await ids((c) => coalesce(c.txt, constant('x')).eq('A'))).toEqual(await ids((c) => coalesce(c.txt, 'x').eq('A')));
    expect(await ids((c) => coalesce(c.exact, constant('x')).eq('x'))).toEqual([2]);
    expect(await ids((c) => (constant(2) as any).gt(c.id))).toEqual([1]);
    expect(await ids((c) => (constant(2) as any).lte(c.id))).toEqual([2]);
  });

  it('puts what is of a type nobody compares only beside itself, and only with unionAll()', async () => {
    const odd = { sqlite: "'a'", pgsql: "'10.0.0.1'", mysql: "'12:00:00'" }[driver];
    const type = { sqlite: 'any', pgsql: 'inet', mysql: 'time' }[driver];
    const other = { sqlite: 'point', pgsql: 'time', mysql: 'year' }[driver];
    const rows = [{ odd }];

    expect(await put(rows, (row) => row(1, (c) => c.odd).unionAll(() => row(1, (c) => c.odd)))).toEqual([
      odd.slice(1, -1),
      odd.slice(1, -1),
    ]);
    expect(await put(rows, (row) => row(1, () => constant(null)).unionAll(() => row(1, (c) => c.odd)))).toHaveLength(2);
    await expect(put(rows, (row) => row(1, (c) => c.odd).union(() => row(1, (c) => c.odd)))).rejects.toThrow(
      `union() compares every column of its queries, and cells.odd holds the type "${type}", which the builder does not compare`,
    );
    await expect(put(rows, (row) => row(1, (c) => c.odd).unionAll(() => row(1, (c) => c.odder)))).rejects.toThrow(
      `"x" holds the type "${type}" in one query of unionAll() (cells.odd) and the type "${other}" in another (cells.odder)`,
    );
    await expect(
      put(rows, (row) =>
        row(1, () => constant(null))
          .unionAll(() => row(1, () => constant(null)))
          .unionAll(() => row(1, (c) => c.odd)),
      ),
    ).rejects.toThrow('"x" is constant(null) in the first two queries of unionAll()');
  });

  it('parses JSON once, whatever stands beside it', async () => {
    const rows = [{ doc: `'"[1]"'`, ...(driver === 'pgsql' && { plain: `'{"a": 1}'` }) }];

    expect(
      await put(rows, (row) =>
        row(1, (c) => c.doc)
          .unionAll(() => row(1, () => constant(null)))
          .unionAll(() => row(1, (c) => c.doc)),
      ),
    ).toEqual(['[1]', '[1]', null]);
    if (driver === 'pgsql')
      expect(await put(rows, (row) => row(1, (c) => c.doc).unionAll(() => row(1, (c) => c.plain)))).toEqual(['[1]', { a: 1 }]);
  });

  it.runIf(driver === 'mysql')('refuses decimals that together have more digits than MySQL keeps', async () => {
    const wide = '1.000000000000000000000000000001';

    await expect(
      put([{ wide, whole: '1' }], (row) => row(1, (c) => c.wide).unionAll(() => row(1, (c) => c.whole))),
    ).rejects.toThrow(`"x" would need 90 digits to hold the decimals of every query of unionAll(), and MySQL keeps 65`);
    expect(await put([{ wide, rough: '1.5' }], (row) => row(1, (c) => c.wide).unionAll(() => row(1, (c) => c.rough)))).toEqual([
      wide,
      `1.5${'0'.repeat(29)}`,
    ]);
  });

  it.runIf(driver === 'sqlite')('leaves a cell of another storage class than its column as it is', async () => {
    const rows = [{ big: "'abc'", part: '1.5', at: "'soon'", stamp: '1700000000', ref: "x'0102'" }];

    expect(await put(rows, (row) => row(1, (c) => c.big).union(() => row(1, (c) => c.part)))).toEqual([1.5, 'abc']);
    expect(await put(rows, (row) => row(1, (c) => c.at).union(() => row(1, (c) => c.stamp)))).toEqual([1700000000, 'soon']);
    expect(await put(rows, (row) => row(1, (c) => c.ref).union(() => row(1, (c) => c.ref)))).toEqual([new Uint8Array([1, 2])]);
  });
});

describe('the class of one column', () => {
  const TYPES: Record<ColumnClass, ColumnType> = {
    integer: { class: 'integer', min: -9n, max: 9n },
    float: { class: 'float' },
    decimal: { class: 'decimal', digits: 10, scale: 2 },
    text: { class: 'text' },
    boolean: { class: 'boolean' },
    time: { class: 'time' },
    date: { class: 'date' },
    bytes: { class: 'bytes' },
    uuid: { class: 'uuid' },
    json: { class: 'json', declared: 'jsonb' },
    rows: { class: 'rows' },
    sql: { class: 'sql' },
    null: { class: 'null' },
    other: { class: 'other', declared: 'inet' },
  };
  const classes = Object.keys(TYPES) as ColumnClass[];
  /** What two different ones become; every other pair is refused. */
  const MIXED: Partial<Record<string, ColumnClass>> = { 'float,integer': 'float', 'sql,text': 'text' };

  it('is told for every ordered pair, on every database', () => {
    for (const driver of ['sqlite', 'pgsql', 'mysql'] as const)
      for (const a of classes)
        for (const b of classes)
          for (const compared of [false, true]) {
            const part = (of: ColumnClass): Part => ({ type: TYPES[of], label: of, constant: undefined, compared });
            const met = () =>
              meet([part(a), part(b)], {
                name: 'x',
                operators: [compared ? 'union' : 'unionAll'],
                dialect: DIALECTS[driver],
                managed: true,
              });
            const expected = a === b || b === 'null' ? a : a === 'null' ? b : MIXED[[a, b].toSorted().join()];
            const unequal = compared && [a, b].some((of) => of === 'json' || of === 'other');

            if (expected === undefined || unequal || [a, b].includes('rows'))
              expect(met, `${a}, ${b} on ${driver}`).toThrow(NOT_SENT);
            else expect(met().type.class, `${a}, ${b} on ${driver}`).toBe(expected);
          }
  });

  const meeting = (driver: 'mysql' | 'pgsql' | 'sqlite') => ({
    name: 'x',
    operators: ['unionAll'] as const,
    dialect: DIALECTS[driver],
    managed: true,
  });
  const part = (type: ColumnType): Part => ({ type, label: 'd', constant: undefined, compared: false });
  const decimal = (digits: number, scale: number) => part({ class: 'decimal', digits, scale });
  /** Columns, sums of them and sums of those, of many digits and scales. */
  const decimals = [
    [10, 2],
    [30, 20],
    [40, 0],
    [20, 14],
    [65, 30],
  ].flatMap(([digits, scale]) => {
    const column = decimal(digits!, scale!).type;

    return [column, summedType(column), summedType(summedType(column))].map(part);
  });
  /** The type on MySQL, or the refusal. */
  const met = (parts: readonly Part[]): ColumnType | string => {
    try {
      return meet(parts, meeting('mysql')).type;
    } catch (error) {
      return (error as Error).message;
    }
  };

  it('never lets the order of the decimals, or how they are nested, decide between a type and a refusal', () => {
    for (const a of decimals)
      for (const b of decimals)
        for (const c of decimals) {
          const whole = met([a, b, c]);

          for (const order of [
            [a, c, b],
            [b, a, c],
            [b, c, a],
            [c, a, b],
            [c, b, a],
          ])
            expect(met(order)).toEqual(whole);
          // Put together first, as a query inside another one, and combined again.
          const first = met([a, b]);

          if (typeof first !== 'string') expect(met([part(first), c])).toEqual(whole);
          if (typeof first !== 'string') expect(met([c, part(first)])).toEqual(whole);
        }
  });

  it('keeps the digits of both values of a coalesce(), whichever comes first', () => {
    const [column, sum] = [decimal(10, 2).type, summedType(decimal(10, 2).type)];

    for (const sides of [
      [column, sum],
      [sum, column],
      [column, decimal(32, 2).type],
    ] as const)
      expect(merged(sides[0], sides[1], ['a', 'b']).digits).toBe(32);
  });

  it('keeps the range of whole numbers in every order', () => {
    const whole = (max: bigint, summed?: true) => part({ class: 'integer', min: 0n, max, ...(summed && { summed }) });
    const [a, b, c] = [whole(9n), whole(99n), whole(9n, true)];

    expect(met([part(met([a, b]) as ColumnType), c])).toEqual(met([c, b, a]));
    expect(met([a, b, c])).toEqual({ class: 'integer', min: 0n, max: 99n, summed: true });
  });

  it('is that of text for SQL of your own beside a text of yours', () => {
    const parts: Part[] = [
      { type: { class: 'sql' }, label: 'sql', constant: undefined, compared: false },
      { type: { class: 'text' }, label: 'constant()', constant: { value: 'a' }, compared: false },
    ];

    expect(meet(parts, meeting('sqlite')).type.class).toBe('text');
  });

  it('counts the digits a sum of MySQL has beyond its column', () => {
    const sum = (digits: number, scale: number): Part => ({
      ...decimal(digits, scale),
      type: summedType(decimal(digits, scale).type),
    });

    expect(() => meet([sum(40, 0), decimal(10, 10)], meeting('mysql'))).toThrow(
      '"x" would need 72 digits to hold the decimals of every query of unionAll(), and MySQL keeps 65',
    );
    expect(meet([decimal(40, 0), decimal(10, 10)], meeting('mysql')).type.digits).toBe(50);
  });

  it('is that of the value for a constant() alone', () => {
    expect(['a', 1, 1.5, 2 ** 60, true, new Date(), null].map((value) => typeOfConstant(value).class)).toEqual([
      'text',
      'integer',
      'float',
      'float',
      'boolean',
      'time',
      'null',
    ]);
  });
});
