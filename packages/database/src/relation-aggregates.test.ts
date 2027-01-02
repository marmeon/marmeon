import { CamelCasePlugin, sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections, unfresh } from './__fixtures__/databases.ts';
import type { Connections } from './index.ts';
import './index.ts';

// A relation whose callback aggregates gives each row its own value. MySQL can give every row the same empty one to such a subquery with a
// limit of one and a condition on a key, so Marmeon leaves that limit out there, and only where the aggregate is the relation's own.
// SECURITY: the wrong answer is a 0 or a null without an error; these cases hold the proof in relations.ts.
// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
type Shape = (query: any) => any;

describe.each(drivers)('aggregates of a relation on %s', (driver) => {
  let db: Kysely<any>;
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const opened = await freshConnections(driver, { managed: false });

    ({ close, connections } = opened);
    db = connections.get<any>();
    for (const statement of [
      'create table agg_owners (id bigint primary key, x bigint)',
      'create table agg_items (id bigint primary key, g bigint, n int)',
      'create index agg_items_g on agg_items (g)',
      'insert into agg_owners values (1, 1), (2, 2), (3, 3), (4, 3), (5, 5)',
      'insert into agg_items values (1, 2, 10), (2, 2, 20), (3, 4, 30), (4, 5, 40)',
      'alter table agg_items add column unit_cost int',
      'update agg_items set unit_cost = n',
      'create table agg_authors (id bigint primary key)',
      'create table agg_posts (id bigint primary key, author_id bigint, n int, foreign key (author_id) references agg_authors (id))',
      'insert into agg_authors values (1), (2), (3), (4)',
      'insert into agg_posts values (1, null, 1), (2, 2, 2), (3, null, 3), (4, 4, 4), (5, 4, 5)',
      'create table agg_tags (id bigint primary key, n int)',
      'create table agg_post_tags (post_id bigint, tag_id bigint, weight int, primary key (post_id, tag_id), foreign key (post_id) references agg_posts (id), foreign key (tag_id) references agg_tags (id))',
      'insert into agg_tags values (1, 1), (2, 2), (3, 3)',
      'insert into agg_post_tags values (2, 1, 10), (2, 2, 20), (4, 3, 30)',
      // For a common table expression with the name of a table: the tables have an `n`, the expression and `cte_tags` have none.
      'create table cte_owners (id bigint primary key, x bigint, n bigint)',
      'create table cte_posts (id bigint primary key, g bigint, n bigint)',
      'create table cte_tags (id bigint primary key, g bigint)',
      'create table cte_items (id bigint primary key, g bigint)',
      'insert into cte_owners values (1, 1, 100), (2, 2, 200)',
      'insert into cte_tags values (1, 2), (2, 2)',
      'insert into cte_items values (1, 2), (2, 2)',
    ])
      await sql.raw(statement).execute(db);
  });

  afterAll(() => close?.());

  const owners = () => db.selectFrom('agg_owners').select('agg_owners.id').orderBy('agg_owners.id') as any;
  const item = { table: 'agg_items', foreignKey: 'g' } as const;
  const one = (callback: Shape) => owners().withRelation('r', { ...item, one: true }, callback);
  const list = (callback: Shape) => owners().withRelation('r', item, callback);
  const byKey = (callback: Shape) =>
    owners().withRelation('r', { table: 'agg_items', foreignKey: 'id', localKey: 'x', one: true }, callback);
  /** A condition on a key that leaves every row. */
  const keyed = (query: any) => query.where('agg_items.id', '<>', 9);
  const max = (query: any) => keyed(query).select((eb: any) => eb.fn.max('agg_items.n').as('n'));
  const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  /** The value of `n` for each outer row: of the one related row, or of the only one of a list. */
  const values = (rows: any[]) =>
    rows.map(({ r }) => {
      const found = Array.isArray(r) ? r : [r];

      expect(found.length).toBeLessThanOrEqual(1);

      return found[0] ? number(found[0].n) : 'no row';
    });
  const read = async (query: any) => values(await query.execute());
  const statement = (query: any): string => query.compile().sql;
  /** How many related rows each outer row came with. */
  const counts = async (query: any) =>
    ((await query.execute()) as any[]).map(({ r }) => (Array.isArray(r) ? r.length : r === null ? 0 : 1));

  /** The outer query in groups of one owner: an aggregate over its columns alone belongs to it, and owner 2 has two related rows. */
  const grouped = (callback: Shape, isOne: boolean) =>
    owners()
      .groupBy('agg_owners.id')
      .withRelation('r', { ...item, one: isOne }, isOne ? callback : (q: any) => callback(q).limit(1));
  const outer: [string, Shape][] = [
    ['fn.max()', (q) => q.select((eb: any) => eb.fn.max('agg_owners.id').as('n'))],
    ['a column and fn.count()', (q) => q.select((eb: any) => ['agg_items.id', eb.fn.count('agg_owners.id').as('n')])],
    ['raw max()', (q) => q.select(sql`max(agg_owners.id)`.as('n'))],
  ];

  it.each(outer)("gives one related row where the aggregate is the grouped outer query's: %s", async (form, callback) => {
    const expected = form === 'a column and fn.count()' ? ['no row', 1, 'no row', 1, 1] : ['no row', 2, 'no row', 4, 5];

    for (const isOne of [true, false]) {
      expect(await read(grouped(callback, isOne))).toEqual(expected);
      expect(statement(grouped(callback, isOne))).toContain(' limit ');
    }
  });

  it.each<[string, Shape, (number | null)[]]>([
    ['max() of its own column', max, [null, 20, null, 30, 40]],
    [
      'max() of its own and an outer column',
      (q) => keyed(q).select((eb: any) => eb.fn.max(sql`agg_items.n + agg_owners.id`).as('n')),
      [null, 22, null, 34, 45],
    ],
    [
      'count(*) beside max() of an outer column',
      (q) => keyed(q).select((eb: any) => [eb.fn.countAll().as('n'), eb.fn.max('agg_owners.id').as('u')]),
      [0, 2, 0, 1, 1],
    ],
  ])('gives each row its own value below a grouped outer query with %s', async (_form, callback, expected) => {
    for (const isOne of [true, false]) {
      expect(statement(grouped(callback, isOne)).includes(' limit ')).toBe(driver !== 'mysql');
      expect(await read(grouped(callback, isOne))).toEqual(expected);
    }
  });

  it.each([
    [
      'count(*) of one related row',
      () => one((q) => q.where('agg_items.id', '=', 3).select((eb: any) => eb.fn.countAll().as('n'))),
      [0, 0, 0, 1, 0],
    ],
    ['max() of one related row', () => one(max), [null, 20, null, 30, 40]],
    [
      'max() of one row by its key',
      () => byKey((q) => q.where('agg_items.id', '=', 3).select((eb: any) => eb.fn.max('agg_items.n').as('n'))),
      [null, null, 30, 30, null],
    ],
    ['max() of a list with limit(1)', () => list((q) => max(q).limit(1)), [null, 20, null, 30, 40]],
  ])('gives each row its own aggregate beside a condition on a key: %s', async (_form, query, expected) => {
    expect(await read(query())).toEqual(expected);
  });

  it('gives each row its own maximum of a list by a foreign key with limit(1)', async () => {
    const rows = await (db.selectFrom('agg_authors').select('agg_authors.id').orderBy('agg_authors.id') as any)
      .with('agg_posts', { as: 'r' }, (q: any) =>
        q
          .where('agg_posts.id', '<>', 9)
          .select((eb: any) => eb.fn.max('agg_posts.n').as('n'))
          .limit(1),
      )
      .execute();

    expect(values(rows)).toEqual([null, 2, null, 5]);
  });

  const maximum = [null, 20, null, 30, 40];
  const select = (selection: (eb: any) => any) => (q: any) => keyed(q).select(selection);
  /** MySQL answers count(*) wrongly only beside a condition that leaves one row, so these cases filter on a single id. */
  const third = (selection: (eb: any) => any) => (q: any) => q.where('agg_items.id', '=', 3).select(selection);
  const smallest = (eb: any) => eb.selectFrom('agg_authors').select((f: any) => f.fn.min('agg_authors.id').as('m'));
  const author = (eb: any, by: string) =>
    eb.selectFrom('agg_authors').select('agg_authors.id').whereRef('agg_authors.id', '=', by);
  const forms: [string, Shape, (number | string | null)[]][] = [
    ['fn.countAll()', third((eb) => eb.fn.countAll().as('n')), [0, 0, 0, 1, 0]],
    ['fn.count()', select((eb) => eb.fn.count('agg_items.n').as('n')), [0, 2, 0, 1, 1]],
    ['fn.sum()', select((eb) => eb.fn.sum('agg_items.n').as('n')), [null, 30, null, 30, 40]],
    ['fn.avg()', select((eb) => eb.fn.avg('agg_items.n').as('n')), [null, 15, null, 30, 40]],
    ['fn.min()', select((eb) => eb.fn.min('agg_items.n').as('n')), [null, 10, null, 30, 40]],
    ["fn('max')", select((eb) => eb.fn('max', ['agg_items.n']).as('n')), maximum],
    ['coalesce(fn.max(), 0)', select((eb) => eb.fn.coalesce(eb.fn.max('agg_items.n'), sql`0`).as('n')), [0, 20, 0, 30, 40]],
    ['fn.max() + 1', select((eb) => eb(eb.fn.max('agg_items.n'), '+', 1).as('n')), [null, 21, null, 31, 41]],
    [
      'a case over fn.max()',
      select((eb) => eb.case().when(eb.fn.max('agg_items.n'), '>', 1).then(eb.fn.max('agg_items.n')).else(0).end().as('n')),
      [0, 20, 0, 30, 40],
    ],
    ['two aggregates', select((eb) => [eb.fn.max('agg_items.n').as('n'), eb.fn.countAll().as('u')]), maximum],
    [
      'an aggregate beside an outer column',
      select((eb) => [eb.fn.max('agg_items.n').as('n'), eb.ref('agg_owners.id').as('u')]),
      maximum,
    ],
    ['raw count(*)', third(() => sql`count(*)`.as('n')), [0, 0, 0, 1, 0]],
    ['raw count(1)', third(() => sql`count(1)`.as('n')), [0, 0, 0, 1, 0]],
    ['raw max()', select((eb) => sql`max(${eb.ref('agg_items.n')})`.as('n')), maximum],
    ['raw coalesce(max(), 0)', select((eb) => sql`coalesce(max(${eb.ref('agg_items.n')}), 0)`.as('n')), [0, 20, 0, 30, 40]],
    ['raw around fn.max()', select((eb) => sql`abs(${eb.fn.max('agg_items.n')})`.as('n')), maximum],
    ['limit(1n)', (q) => max(q).limit(1n), maximum],
    ['limit(1).offset(0)', (q) => max(q).limit(1).offset(0), maximum],
    ['distinct()', (q) => max(q).distinct(), maximum],
    ['having(count(*) > 0)', (q) => max(q).having((eb: any) => eb(eb.fn.countAll(), '>', 0)), ['no row', 20, 'no row', 30, 40]],
    [
      'coalesce(fn.max(), a query by an outer column)',
      select((eb) => eb.fn.coalesce(eb.fn.max('agg_items.n'), author(eb, 'agg_owners.id')).as('n')),
      [1, 20, 3, 30, 40],
    ],
    [
      'coalesce(fn.max(), a query by its own column)',
      select((eb) => eb.fn.coalesce(eb.fn.max('agg_items.n'), author(eb, 'agg_items.g')).as('n')),
      maximum,
    ],
    [
      'raw sum() minus a query',
      select((eb) => sql`${eb.fn.sum('agg_items.n')} - ${smallest(eb)}`.as('n')),
      [null, 29, null, 29, 39],
    ],
    ['sum(max()) over ()', select((eb) => eb.fn.sum(eb.fn.max('agg_items.n')).over().as('n')), maximum],
    [
      'row_number() over (order by max()) + max()',
      select((eb) => sql`row_number() over (order by max(agg_items.n)) + ${eb.fn.max('agg_items.n')}`.as('n')),
      [null, 21, null, 31, 41],
    ],
    ['fn.count() of a value', third((eb) => eb.fn.count(eb.val(1)).as('n')), [0, 0, 0, 1, 0]],
    ['raw max(n)', select(() => sql`max(n)`.as('n')), maximum],
    ['raw max() of quoted names', select(() => sql`max("agg_items"."n")`.as('n')), maximum],
    ['raw sum(abs())', select(() => sql`sum(abs(agg_items.n))`.as('n')), [null, 30, null, 30, 40]],
    ['raw COUNT(*)', third(() => sql`COUNT(*)`.as('n')), [0, 0, 0, 1, 0]],
    ["raw coalesce(max(n), '0')", select(() => sql`coalesce(max(n), '0')`.as('n')), [0, 20, 0, 30, 40]],
    ['a comment beside max(n)', select(() => sql`max(n) /* over */`.as('n')), maximum],
  ];

  // Postgres cannot tell the type of a bound value that is all count() gets, and reads no ungrouped column in a query of its own.
  const refused = ['fn.count() of a value', 'coalesce(fn.max(), a query by its own column)'];
  const typed = forms.filter(([form]) => driver !== 'pgsql' || !refused.includes(form));

  it.each(typed)('gives each row its own value as one related row with %s', async (_form, callback, expected) => {
    expect(await read(one(callback))).toEqual(expected);
  });

  it.each(typed.filter(([form]) => !form.startsWith('limit(')))(
    'gives each row its own value in a list with limit(1) with %s',
    async (_form, callback, expected) => {
      expect(await read(list((q) => callback(q).limit(1)))).toEqual(expected);
    },
  );

  it('gives each row its own maximum in a list ordered by the aggregate, without a position in its rows', async () => {
    const rows = await list((q) =>
      max(q)
        .orderBy((eb: any) => eb.fn.max('agg_items.n'))
        .limit(1),
    ).execute();

    expect(rows.map(({ r }: any) => r.map(({ n }: any) => number(n)))).toEqual(maximum.map((n) => [n]));
    expect(rows.flatMap(({ r }: any) => r.flatMap(Object.keys))).toEqual(Array(5).fill('n'));
  });

  it('gives each row its own maximum in a nested relation', async () => {
    const rows = await owners()
      .withRelation('r', { table: 'agg_owners', foreignKey: 'id', localKey: 'x' }, (q: any) =>
        q.select('agg_owners.id').withRelation('inner', { ...item, one: true }, max),
      )
      .execute();

    expect(rows.map(({ r }: any) => r.map((row: any) => number(row.inner.n)))).toEqual([[null], [20], [null], [null], [40]]);
  });

  const windows: [string, (eb: any) => any][] = [
    ['fn.sum().over()', (eb) => eb.fn.sum('agg_items.n').over().as('n')],
    [
      'row_number()',
      (eb) =>
        eb.fn
          .agg('row_number', [])
          .over((o: any) => o.orderBy('agg_items.id'))
          .as('n'),
    ],
    ['raw sum() over ()', (eb) => sql`sum(${eb.ref('agg_items.n')}) over ()`.as('n')],
    ['raw fn.max() over ()', (eb) => sql`${eb.fn.max('agg_items.n')} over ()`.as('n')],
  ];
  /** The outer row with two related rows. */
  const twice = (query: any) => query.where('agg_owners.id', '=', 2);

  it.each(windows)('gives one row of the window %s', async (_form, window) => {
    expect(await counts(twice(one((q) => q.select(window))))).toEqual([1]);
    expect(await counts(twice(list((q) => q.select(window).limit(1))))).toEqual([1]);
  });

  it('gives no row of an aggregate with limit(0) or an offset past it', async () => {
    for (const shape of [(q: any) => max(q).limit(0), (q: any) => max(q).limit(1).offset(1)]) {
      expect(await counts(one(shape))).toEqual([0, 0, 0, 0, 0]);
      expect(await counts(list(shape))).toEqual([0, 0, 0, 0, 0]);
    }
  });

  const inner = (eb: any) =>
    eb
      .selectFrom('agg_items as z')
      .select((f: any) => f.fn.max('z.n').as('m'))
      .whereRef('z.g', '=', 'agg_items.g')
      .as('n');

  it('gives one row where the aggregate is in a subquery of its own', async () => {
    expect(await counts(twice(one((q) => q.select(inner))))).toEqual([1]);
    expect(await counts(twice(list((q) => q.select(inner).limit(1))))).toEqual([1]);
  });

  it('reads an aggregate that only having() calls', async () => {
    const query = () =>
      one((q) =>
        q
          .where('agg_items.id', '=', 3)
          .select(sql`1`.as('n'))
          .having((eb: any) => eb(eb.fn.countAll(), '=', 0)),
      );

    expect(statement(query()).includes(' limit ')).toBe(driver !== 'mysql');
    if (driver === 'sqlite') await expect(query().execute()).rejects.toThrow('HAVING clause on a non-aggregate query');
    else expect(await counts(query())).toEqual([1, 1, 1, 0, 1]);
  });

  /** The owners whose `x` is the outer row: the relation's side has another name than its table. */
  const children = (callback: Shape) =>
    owners().withRelation('r', { table: 'agg_owners', foreignKey: 'x', localKey: 'id', one: true }, callback);

  it("tells the related side of a table's relation to itself from the outer row", async () => {
    // Named as a column of the table, or the relation loads every column beside it.
    const own = () => children((q) => q.select((eb: any) => eb.fn.max('agg_owners.id').as('x')));

    expect(statement(own()).includes(' limit ')).toBe(driver !== 'mysql');
    expect((await own().execute()).map(({ r }: any) => number(r.x))).toEqual([1, 2, 4, null, 5]);
    // In raw SQL the table's name is the outer row.
    expect(statement(children((q) => q.select(sql`max(agg_owners.id)`.as('x'))))).toContain(' limit ');
  });

  it("takes a column of a joined table for the relation's own", async () => {
    const query = () =>
      one((q) =>
        keyed(q)
          .innerJoin('agg_posts', 'agg_posts.id', 'agg_items.id')
          .select((eb: any) => eb.fn.max('agg_posts.n').as('n')),
      );

    expect(statement(query()).includes(' limit ')).toBe(driver !== 'mysql');
    expect(await read(query())).toEqual([null, 2, null, 3, 4]);
  });

  it.each(['warm', 'cold'])("takes a column a plugin renames later for the relation's own, %s", async (state) => {
    const query = () =>
      (
        db.withPlugin(new CamelCasePlugin()).selectFrom('agg_owners').select('agg_owners.id').orderBy('agg_owners.id') as any
      ).withRelation('r', { ...item, one: true }, (q: any) =>
        keyed(q).select((eb: any) => eb.fn.max('agg_items.unitCost').as('n')),
      );

    await query().execute();
    expect(statement(query()).includes(' limit ')).toBe(driver !== 'mysql');
    const refresh = state === 'cold' ? unfresh(connections) : undefined;

    try {
      expect(await read(query())).toEqual(maximum);
    } finally {
      refresh?.();
    }
  });

  // `unitCost` may be a renamed `unit_cost`, unless an outer query can have the name: here one two selects up.
  it('keeps the limit where an outer query has the name of the source of a renamed column', () => {
    const query = (db.selectFrom('agg_owners as agg_items').select('agg_items.id') as any).withRelation(
      'r',
      { table: 'agg_authors', foreignKey: 'id', localKey: 'x', one: true },
      (q: any) =>
        q
          .select('agg_authors.id')
          .withRelation('inner', { ...item, one: true }, (inner: any) =>
            inner.select((eb: any) => eb.fn.max('agg_items.unitCost').as('n')),
          ),
    );

    // The middle relation has its own limit; only the inner one calls an aggregate.
    expect(statement(query).split(' limit ')).toHaveLength(3);
  });

  /** `posts` of the statement: the columns of `cte_items`, not of the table with that name. */
  const shadowed = () => db.with('cte_posts', (q: any) => q.selectFrom('cte_items').select(['id', 'g', 'g as z'])) as any;
  const joined = (q: any) => q.innerJoin('cte_posts', 'cte_posts.id', 'cte_tags.id').select((eb: any) => eb.fn.max('n').as('n'));

  it.each<[string, string, Shape]>([
    ['joined in a relation', 'cte_tags', joined],
    ['that is the related table', 'cte_posts', (q) => q.select((eb: any) => eb.fn.max('n').as('n'))],
  ])('keeps the limit beside a common table expression with the name of a table, %s', async (_form, table, callback) => {
    for (const isOne of [true, false]) {
      const rows = await shadowed()
        .selectFrom('cte_owners')
        .select('cte_owners.id')
        .groupBy(['cte_owners.id', 'cte_owners.n', 'cte_owners.x'])
        .orderBy('cte_owners.id')
        .withRelation('r', { table, foreignKey: 'g', one: isOne }, isOne ? callback : (q: any) => callback(q).limit(1))
        .execute();

      expect(values(rows)).toEqual(['no row', 200]);
    }
  });

  it('keeps the limit beside a common table expression of a statement that writes', () => {
    const insert = shadowed()
      .insertInto('cte_tags')
      .columns(['id'])
      .expression((eb: any) =>
        eb
          .selectFrom('cte_owners')
          .select('cte_owners.id')
          .withRelation('r', { table: 'cte_tags', foreignKey: 'g', one: true }, joined),
      );

    expect(statement(insert)).toContain(' limit ');
  });

  // A subquery of the app's own is compiled by itself, so the selects around it are not known.
  it.runIf(driver === 'mysql')('keeps the limit of an unknown column in a subquery of its own', async () => {
    const rows = await (db.selectFrom('agg_owners as agg_items') as any)
      .groupBy(['agg_items.id', 'agg_items.x'])
      .orderBy('agg_items.id')
      .select(() => [
        (db.selectFrom('agg_owners as o').whereRef('o.id', '=', 'agg_items.id') as any)
          .withRelation('inner', { ...item, one: true }, (q: any) => q.select((eb: any) => eb.fn.max('agg_items.x').as('n')))
          .as('r'),
      ])
      .execute();
    const found = rows.map(({ r }: any) => (typeof r === 'string' ? JSON.parse(r) : r));

    expect(found.map((r: any) => number(r?.n))).toEqual([null, 2, null, 3, 5]);
  });

  // The second name may be a renamed `unit_cost`, so only the source without a name says that an outer query can have it.
  it.runIf(driver === 'mysql').each(['x', 'unitCost'])(
    'keeps the limit where a source without a name can answer %s',
    async (column) => {
      const rows = await (db.selectFrom('agg_owners').select('agg_owners.id') as any)
        .innerJoin(sql`(select 5 as ${sql.id(column)}) as agg_items`, (join: any) => join.onTrue())
        .groupBy(['agg_owners.id', sql.ref(`agg_items.${column}`)])
        .orderBy('agg_owners.id')
        .withRelation('r', { ...item, one: true }, (q: any) => q.select((eb: any) => eb.fn.max(`agg_items.${column}`).as('n')))
        .execute();

      expect(rows.map(({ r }: any) => number(r?.n))).toEqual([null, 5, null, 5, 5]);
    },
  );

  it('reads a relation with a literal of 12 MB, with and without an aggregate', () => {
    const literal = sql.lit('x'.repeat(12_000_000));

    expect(statement(one((q) => q.select(sql`${literal}`.as('n'))))).toContain(' limit ');
    const both = statement(one((q) => q.select(sql`concat(max(agg_items.n), ${literal})`.as('n'))));

    expect(both.includes(' limit ')).toBe(driver !== 'mysql');
  });

  // Each backslash is a pair of the escaped literal: past what the pattern can hold, the limit stays.
  it('keeps the limit of a literal that the pattern cannot read', () => {
    const literal = sql.lit(String.fromCharCode(92).repeat(6_000_000));

    expect(statement(one((q) => q.select(sql`concat(max(agg_items.n), ${literal})`.as('n'))))).toContain(' limit ');
  });

  it.each([
    ['a sum over the pivot', 'agg_post_tags.weight', [null, 30, null, 30]],
    ['a sum over the related table', 'agg_tags.n', [null, 3, null, 3]],
  ])('gives each row its own value of a belongsToMany with %s', async (_form, column, expected) => {
    const rows = await (
      db.selectFrom('agg_posts').select('agg_posts.id').where('agg_posts.id', '<', 5).orderBy('agg_posts.id') as any
    )
      .with('agg_tags', { as: 'r' }, (q: any) =>
        q
          .where('agg_tags.id', '<>', 9)
          .select((eb: any) => eb.fn.sum(column).as('n'))
          .limit(1),
      )
      .execute();

    expect(values(rows)).toEqual(expected);
  });

  // The related table has no `x`, so MySQL looks for `agg_items.x` two selects up, where an alias has the table's name.
  it.runIf(driver === 'mysql')('keeps the limit where an outer query can answer the name', async () => {
    const rows = await (
      db
        .selectFrom('agg_owners as agg_items')
        .select('agg_items.id')
        .groupBy(['agg_items.id', 'agg_items.x'])
        .orderBy('agg_items.id') as any
    )
      .withRelation('r', { table: 'agg_authors', foreignKey: 'id', localKey: 'x', one: true }, (q: any) =>
        q
          .select('agg_authors.id')
          .withRelation('inner', { ...item, one: true }, (inner: any) =>
            inner.select((eb: any) => eb.fn.max('agg_items.x').as('n')),
          ),
      )
      .execute();

    expect(rows.map(({ r }: any) => number(r?.inner?.n))).toEqual([null, 2, null, null, null]);
  });

  it.each<[string, () => any, (number | null)[]]>([
    [
      'a query of its own',
      () => sql`coalesce(max(agg_items.n), (select min(agg_authors.id) from agg_authors))`,
      [1, 20, 1, 30, 40],
    ],
    ['a column without its table', () => sql`max(n + 1)`, [null, 21, null, 31, 41]],
  ])('gives each row its own value of raw SQL with %s beside fn.countAll()', async (_form, raw, expected) => {
    expect(await read(one((q) => keyed(q).select((eb: any) => [raw().as('n'), eb.fn.countAll().as('u')])))).toEqual(expected);
  });

  it.each([
    'count',
    'sum',
    'avg',
    'min',
    'max',
    'group_concat',
    'json_arrayagg',
    'json_objectagg',
    'bit_and',
    'bit_or',
    'bit_xor',
    'std',
    'stddev',
    'stddev_pop',
    'stddev_samp',
    'var_pop',
    'var_samp',
    'variance',
    'st_collect',
  ])('knows %s() as an aggregate', (name) => {
    const args = name === 'json_objectagg' ? 'agg_items.id, agg_items.n' : 'agg_items.n';
    const query = one((q) => q.select(sql.raw(`${name}(${args})`).as('n')));

    expect(statement(query).includes(' limit ')).toBe(driver !== 'mysql');
  });

  it.each([
    'concat(max(agg_items.n), "x")',
    'max(agg_items.n) # over',
    // No space after the dashes: no comment.
    'sum(agg_items.n) over () --max(agg_items.n)',
    // Nor after a no-break space, which is part of a name to MySQL.
    `sum(agg_items.n) over () --${String.fromCharCode(160)} + max(agg_items.n)`,
    "group_concat(agg_items.n separator ') over (')",
    'max(`n`)',
    'max(N)',
    `concat(max(agg_items.n), "x${String.fromCharCode(92)}")`,
    'max( `agg_items` . `n` )',
  ])('reads the aggregate in %s', (text) => {
    expect(statement(one((q) => q.select(sql.raw(text).as('n')))).includes(' limit ')).toBe(driver !== 'mysql');
  });

  it('sends an aggregate without groups without the limit on MySQL only', () => {
    for (const query of [one(max), byKey(max), list((q) => max(q).limit(1)), list((q) => max(q).limit(1).offset(0))]) {
      const text = statement(query);

      expect(text).toContain('max(');
      expect(text.includes(' limit ')).toBe(driver !== 'mysql');
      if (driver === 'mysql') expect(text).not.toContain(' offset ');
    }
  });

  const kept: [string, Shape][] = [
    ...windows.map(([form, window]): [string, Shape] => [form, (q) => q.select(window)]),
    ['an aggregate in a subquery', (q) => q.select(inner)],
    ['groupBy()', (q) => max(q).groupBy('agg_items.g')],
    ['except()', (q) => max(q).except(db.selectFrom('agg_items').select('agg_items.n') as any)],
    ['limit(2)', (q) => max(q).limit(2)],
    ['limit(0)', (q) => max(q).limit(0)],
    ['offset(1)', (q) => max(q).limit(1).offset(1)],
    ['a limit written in sql', (q) => max(q).limit(sql`1`)],
    ['a string that spells a call', select((eb) => sql`concat('max(', ${eb.ref('agg_items.n')})`.as('n'))],
    ['a string with an escaped quote', select(() => sql`concat('a\' max(', 'b')`.as('n'))],
    ['a column named max(', select(() => sql`${sql.id('max(')}`.as('n'))],
    ['a comment', select((eb) => sql`${eb.ref('agg_items.n')} /* max( */`.as('n'))],
    ['a line comment', select((eb) => sql`${eb.ref('agg_items.n')} -- max(`.as('n'))],
    ['a comment MySQL runs', select(() => sql`max(agg_items.n) /*! over () */`.as('n'))],
    ['a hint', select(() => sql`/*+ hint */ max(agg_items.n)`.as('n'))],
    ['an open comment', select(() => sql`max(agg_items.n) /*`.as('n'))],
    ['an open quote', select(() => sql`max(agg_items.n) '`.as('n'))],
    ['a function whose name ends in max', select((eb) => eb.fn('my_max', ['agg_items.n']).as('n'))],
    ['a function of a schema', select(() => sql`other.max(agg_items.n)`.as('n'))],
    ['a column', select((eb) => eb.ref('agg_items.n').as('n'))],
    ['a query as the argument', select((eb) => eb.fn.max(author(eb, 'agg_owners.id')).as('n'))],
    ...[
      'sum(agg_items.n) OVER ()',
      'sum(agg_items.n) /* x */ over ()',
      'agg_items.n -- max(agg_items.n)',
      'agg_items.n # max(agg_items.n)',
      'sum(abs(agg_items.n)) over ()',
      // A named window; the callback has no place to define it beside the limit.
      'sum(agg_items.n) over w',
      // A control character after the dashes makes a comment too.
      `sum(agg_items.n) over () --${String.fromCharCode(1)} + max(agg_items.n)`,
      'max(agg_items.n) + (table t)',
      'max(agg_items.n) + (TABLE t)',
      'max(agg_items.n) + (values row(1))',
      'max(agg_items.n) + (with t as (x) y)',
      'max(agg_owners.n)',
      'other . max(agg_items.n)',
      '@max(agg_items.n)',
      'max (agg_items.n)',
      '"max"(agg_items.n)',
      'max(other.agg_items.n)',
      'max(@agg_items.n)',
      "max(concat('agg_items.n', agg_owners.id))",
      'max(agg_owners.id) + agg_items.n',
      'max((select min(agg_authors.id) from agg_authors where agg_authors.id = agg_owners.id))',
      // A backslash escapes nothing in a quoted name.
      `"a${String.fromCharCode(92)}" || sum(agg_items.n) over () || "b"`,
      'coalesce(max(agg_items.n), (select 1))',
      'max(n + 1)',
    ].map((text): [string, Shape] => [text, select(() => sql.raw(text).as('n'))]),
  ];

  it.each(kept)('keeps the limit of %s', (_form, callback) => {
    expect(statement(one(callback))).toContain(' limit ');
  });
});
