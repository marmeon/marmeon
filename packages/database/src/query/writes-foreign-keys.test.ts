/** A delete whose foreign keys change what its condition reads: the rows it takes are those of a select just before. */
import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { migrated } from './__fixtures__/written.ts';
import * as query from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

// The tables are made by hand and have no types here.
const { and, coalesce, countOf, databaseOf, exists, has, not, or, sql }: any = query;

/** Neither a circle of two tables nor a foreign key of two columns can be written in a migration of every database. */
const TABLES = (sqlite: boolean): readonly string[] => [
  `create table items (id bigint not null primary key, parent_id bigint, label varchar(20) not null,
    foreign key (parent_id) references items (id) on delete set null)`,
  'create table tags (id bigint not null primary key, height integer not null)',
  `create table item_tags (item_id bigint not null, tag_id bigint not null, primary key (item_id, tag_id),
    foreign key (item_id) references items (id) on delete cascade, foreign key (tag_id) references tags (id) on delete cascade)`,
  `create table lefts (id bigint not null primary key, right_id bigint${sqlite ? ' references rights (id) on delete set null' : ''})`,
  `create table rights (id bigint not null primary key, left_id bigint,
    foreign key (left_id) references lefts (id) on delete cascade)`,
  ...(sqlite ? [] : ['alter table lefts add foreign key (right_id) references rights (id) on delete set null']),
  `create table places (region varchar(5) not null, id bigint not null, near_region varchar(5), near_id bigint,
    primary key (region, id), foreign key (near_region, near_id) references places (region, id) on delete set null)`,
  `create table loose (code bigint not null unique, parent_code bigint,
    foreign key (parent_code) references loose (code) on delete set null)`,
  `create table trees (id bigint not null primary key, parent_id bigint, label varchar(20) not null,
    foreign key (parent_id) references trees (id) on delete cascade)`,
  // Two keys to one table give no relation back.
  `create table ties (id bigint not null primary key, from_id bigint, to_id bigint,
    foreign key (from_id) references tags (id) on delete cascade, foreign key (to_id) references tags (id) on delete cascade)`,
  'create table notes (id bigint not null primary key, label varchar(20) not null)',
  // Without a primary key: one that another table refers to, and one that only refers to others.
  'create table bare (code bigint not null unique, label varchar(20))',
  'create table bare_kids (id bigint not null primary key, bare_code bigint, foreign key (bare_code) references bare (code))',
  'create table strays (label varchar(20), tag_id bigint, foreign key (tag_id) references tags (id) on delete cascade)',
  // Referred to by one row only, and by itself through two keys.
  'create table sole (code bigint not null unique, label varchar(20))',
  'create table sole_kids (id bigint not null primary key, sole_code bigint unique, foreign key (sole_code) references sole (code))',
  `create table twin (code bigint not null unique, label varchar(20), a_id bigint, b_id bigint,
    foreign key (a_id) references twin (code), foreign key (b_id) references twin (code))`,
];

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

describe.each(drivers)('a delete and its foreign keys, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;
  let log: QueryEvent[];
  let stop: () => void;
  const mysql = driver === 'mysql';
  const quote = mysql ? '`' : '"';
  /** A text as this database writes it: names stand in double quotes, and `?` for a value. */
  const text = (expected: string) => {
    let index = 0;
    const named = expected.replaceAll('"', quote);

    return driver === 'pgsql' ? named.replaceAll('?', () => `$${++index}`) : named;
  };
  const CHOSEN = `${quote}__marmeon_c${quote}`;
  const COPY = `${quote}__marmeon_w${quote}`;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    for (const table of TABLES(driver === 'sqlite')) await kyselySql.raw(table).execute(connections.get());
    db = databaseOf(connections);
    // Loads the schema, so that a refusal comes before anything is sent.
    await db.from('notes').rows();
  });
  afterAll(() => close());
  beforeEach(async () => {
    stop?.();
    for (const table of ['item_tags', 'items', 'tags', 'rights', 'lefts', 'places', 'loose', 'notes', 'trees'])
      await db.deleteFrom(table).all().run();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  const left = async (table: string, key = 'id'): Promise<number[]> =>
    (await db.from(table).rows()).map((row: any) => row[key]).toSorted((a: number, b: number) => a - b);
  /** 1 <- 2 <- 3 <- 4: what hangs on a row is visited after it. */
  const chain = () =>
    db
      .insertInto('items')
      .values([1, 2, 3, 4].map((id) => ({ id, parent_id: id > 1 ? id - 1 : null, label: `i${id}` })))
      .run();
  const tagged = async () => {
    await chain();
    await db
      .insertInto('tags')
      .values([1, 2, 3].map((id) => ({ id, height: 4 - id })))
      .run();
    await db
      .insertInto('item_tags')
      .values([1, 2, 3].map((id) => ({ item_id: 1, tag_id: id })))
      .run();
  };

  it('takes the root of a chain alone, whose child becomes one meanwhile', async () => {
    await chain();
    expect(
      await db
        .deleteFrom('items')
        .where((i: any) => i.parent_id.isNull())
        .run(),
    ).toBe(1);
    expect(await left('items')).toEqual([2, 3, 4]);
  });

  it('chooses first, also where only a query with a name reads the table', async () => {
    await chain();
    log.length = 0;
    const roots = () =>
      db
        .cte('roots', (d: any) => d.from('items').where((i: any) => i.parent_id.isNull()))
        .from('roots')
        .select((_: unknown, fn: any) => ({ n: fn.count() }))
        .asValue();

    expect(
      await db
        .deleteFrom('items')
        .where((i: any) => roots().gte(i.id))
        .run(),
    ).toBe(1);
    expect(log.at(-1)!.sql.includes(CHOSEN)).toBe(mysql);
    expect(await left('items')).toEqual([2, 3, 4]);
  });

  it('takes the row without a parent alone, asked for by the relation', async () => {
    await chain();
    expect(
      await db
        .deleteFrom('items')
        .where((i: any) => not(has(i, 'parent')))
        .run(),
    ).toBe(1);
    expect(await left('items')).toEqual([2, 3, 4]);
  });

  it('takes the highest tag of an item alone, asked for through the pivot', async () => {
    await tagged();
    expect(
      await db
        .deleteFrom('tags')
        .where((t: any) =>
          not(
            has(t, 'items', (of: any) =>
              of.where((i: any) => has(i, 'tags', (others: any) => others.where((o: any) => o.height.gt(t.height)))),
            ),
          ),
        )
        .run(),
    ).toBe(1);
    expect(await left('tags')).toEqual([2, 3]);
  });

  it('follows a circle of two tables', async () => {
    await db.insertInto('lefts').values({ id: 1, right_id: null }).run();
    await db.insertInto('rights').values({ id: 1, left_id: 1 }).run();
    await db.insertInto('lefts').values({ id: 2, right_id: 1 }).run();
    expect(
      await db
        .deleteFrom('lefts')
        .where((l: any) => l.right_id.isNull())
        .run(),
    ).toBe(1);
    expect(await left('lefts')).toEqual([2]);
    expect(await left('rights')).toEqual([]);
  });

  it('takes a primary key of two columns, tied to itself by a foreign key of two', async () => {
    await db.insertInto('places').values({ region: 'a', id: 1 }).run();
    await db.insertInto('places').values({ region: 'a', id: 2, near_region: 'a', near_id: 1 }).run();
    await db.insertInto('places').values({ region: 'b', id: 3, near_region: 'a', near_id: 2 }).run();
    log.length = 0;
    expect(
      await db
        .deleteFrom('places')
        .where((p: any) => p.near_id.isNull())
        .run(),
    ).toBe(1);
    expect(log.map((event) => event.sql)).toEqual([
      mysql
        ? 'delete `places` from (select `places`.`region`, `places`.`id` from `places` where `places`.`near_id` is null limit 18446744073709551615 for update) as `__marmeon_c` straight_join `places` on `places`.`region` = `__marmeon_c`.`region` and `places`.`id` = `__marmeon_c`.`id`'
        : 'delete from "places" where "places"."near_id" is null',
    ]);
    expect(await left('places')).toEqual([2, 3]);
  });

  it('keeps the values of a condition of many parts in the order of its text', async () => {
    await tagged();
    const chosen = (i: any) =>
      and(
        or(i.label.eq('i4'), i.parent_id.isNull(), i.id.in([97, 98])),
        coalesce(
          countOf(i, 'tags', (of: any) => of.where((t: any) => t.height.gt(1))),
          9,
        ).lt(5),
        not(
          exists(
            db
              .from({ o: 'items' })
              .where(({ o }: any) => and(o.id.eq(i.parent_id), o.label.eq('i9')))
              .select(({ o }: any) => ({ id: o.id })),
          ),
        ),
        sql`${i.id} <> ${77}`,
      );
    const run = async () => {
      log.length = 0;
      expect(
        await db
          .deleteFrom('items')
          .where(chosen)
          .where((i: any) => i.label.ne('i8'))
          .run(),
      ).toBe(2);
      expect(log).toHaveLength(1);
      const [sent] = log;

      expect(await left('items')).toEqual([2, 3]);
      await db.deleteFrom('items').all().run();
      await db.deleteFrom('tags').all().run();

      return sent;
    };
    const first = await run();

    await tagged();
    const second = await run();

    expect(first!.parameters).toEqual(['i4', 97, 98, 1, 9, 5, 'i9', 77, 'i8']);
    expect(second!.sql).toBe(first!.sql);
    expect(second!.parameters).toEqual(first!.parameters);
    expect(first!.sql.includes(CHOSEN)).toBe(mysql);
    // Beside a condition that never holds, MySQL would refuse the table itself.
    expect(first!.sql.includes(COPY)).toBe(mysql);
  });

  describe('chooses the rows first on MySQL', () => {
    it.each<[string, string, (row: any) => unknown, string]>([
      ['one id', 'items', (i) => i.id.eq(5), 'delete from "items" where "items"."id" = ?'],
      ['a list of ids', 'items', (i) => i.id.in([5, 6]), 'delete from "items" where "items"."id" in (?, ?)'],
      [
        'both columns of the primary key',
        'places',
        (p) => or(and(p.region.eq('a'), p.id.eq(1)), not(p.id.lt(9))),
        'delete from "places" where (("places"."region" = ? and "places"."id" = ?) or not ("places"."id" < ?))',
      ],
    ])('not for %s', async (_, table, condition, expected) => {
      await db.deleteFrom(table).where(condition).run();
      expect(log.map((event) => event.sql)).toEqual([text(expected)]);
    });

    it('not for all()', async () => {
      await db.deleteFrom('items').all().run();
      expect(log.map((event) => event.sql)).toEqual([text('delete from "items"')]);
    });

    it('not for an update', async () => {
      await db
        .update('items')
        .set({ label: 'x' })
        .where((i: any) => i.parent_id.isNull())
        .run();
      expect(log.map((event) => event.sql)).toEqual([text('update "items" set "label" = ? where "items"."parent_id" is null')]);
    });

    it.each<[string, string, (row: any) => unknown]>([
      ['a column a foreign key changes', 'items', (i) => i.parent_id.isNull()],
      // A foreign key the metadata does not know could change them all.
      ['any other column of its own', 'notes', (n) => n.label.eq('x')],
      ['such a column beside the primary key', 'notes', (n) => and(n.id.gt(1), n.label.eq('x'))],
      [
        'a query on a table that is not known to refer to it',
        'tags',
        (t) => t.id.in(db.from('notes').select((n: any) => ({ id: n.id }))),
      ],
      [
        'a relation to what it refers to itself',
        'item_tags',
        (p) => has(p, 'tag', (of: any) => of.where((t: any) => t.height.gt(1))),
      ],
      ['your own SQL, whose text is not read', 'notes', (n) => sql`${n.id} > 1`],
      ['your own SQL as a value', 'notes', (n) => n.id.gt(sql`1 + 1`)],
      ['a query', 'tags', (t) => exists(db.from('item_tags').where((p: any) => p.tag_id.eq(t.id)))],
      [
        'a query that is read like a table',
        'tags',
        (t) =>
          t.id.in(
            db.from({ q: db.from('item_tags').select((p: any) => ({ id: p.tag_id })) }).select(({ q }: any) => ({ id: q.id })),
          ),
      ],
      ['a relation', 'tags', (t) => has(t, 'item_tags')],
      [
        'a table no relation leads to',
        'tags',
        (t) =>
          exists(
            db
              .from('ties')
              .where((l: any) => l.to_id.eq(t.id))
              .select((l: any) => ({ id: l.id })),
          ),
      ],
      ['the pivot of a relation', 'tags', (t) => has(t, 'items')],
      ['a count in your own SQL', 'tags', (t) => sql`${countOf(t, 'item_tags')} > 0`],
      [
        'a table two foreign keys away',
        'rights',
        (r) =>
          exists(
            db
              .from({ o: 'rights' })
              .innerJoin({ l: 'lefts' }, ({ o, l }: any) => l.right_id.eq(o.id))
              .where(({ l }: any) => l.id.eq(r.id))
              .select(({ l }: any) => ({ id: l.id })),
          ),
      ],
      [
        'a count that names no column',
        'tags',
        (t) =>
          t.id.lte(
            db
              .from('item_tags')
              .select((_: any, fn: any) => ({ n: fn.count() }))
              .asValue(),
          ),
      ],
    ])('for %s', async (_, table, condition) => {
      await db.deleteFrom(table).where(condition).run();
      expect(log).toHaveLength(1);
      expect(log[0]!.sql.includes(CHOSEN)).toBe(mysql);
      // Only a query on the written table reads the copy.
      expect(log[0]!.sql.includes(COPY)).toBe(mysql && table === 'rights');
    });
  });

  it('gives the rows it chose, but for one that went with its parent', async () => {
    await db
      .insertInto('trees')
      .values([1, 2, 3, 4].map((id) => ({ id, parent_id: id === 1 || id === 4 ? null : id - 1, label: 'x' })))
      .run();
    // Chosen: 2 and 3, which hangs on 2.
    expect(
      await db
        .deleteFrom('trees')
        .where((t: any) => t.parent_id.isNotNull())
        .run(),
    ).toBe(driver === 'pgsql' ? 2 : 1);
    expect(await left('trees')).toEqual([1, 4]);
    // Chosen: 1 alone.
    await db.insertInto('trees').values({ id: 2, parent_id: 1, label: 'y' }).run();
    expect(
      await db
        .deleteFrom('trees')
        .where((t: any) => and(t.label.eq('x'), t.id.lt(4)))
        .run(),
    ).toBe(1);
    expect(await left('trees')).toEqual([4]);
  });

  if (mysql) {
    // A shared lock that has to become an exclusive one is a deadlock as soon as two statements hold it. Foreign keys take shared ones of
    // their own, on the index of the key.
    it.each<[string, (inside: any) => any]>([
      ['a delete', (inside) => inside.deleteFrom('items').where((i: any) => i.label.eq('i4'))],
      ['a delete that reads its own table', (inside) => inside.deleteFrom('items').where((i: any) => has(i, 'parent'))],
      [
        'an update that reads its own table',
        (inside) =>
          inside
            .update('items')
            .set((i: any) => ({ label: sql`concat('n', ${countOf(i, 'items')})` }))
            .where((i: any) => i.id.eq(2)),
      ],
    ])('%s takes no shared lock on a row it may write', async (_, write) => {
      await chain();
      let modes: string[] = [];

      await connections
        .get()
        .transaction()
        .execute(async (trx) => {
          await write(databaseOf(trx)).run();
          const { rows } = await kyselySql<{ mode: string }>`select distinct lock_mode as mode
            from performance_schema.data_locks where lock_type = 'RECORD' and object_name = 'items' and index_name = 'PRIMARY'
              and thread_id = ps_current_thread_id()`.execute(trx);

          modes = rows.map(({ mode }) => mode);
        });
      expect(modes.length).toBeGreaterThan(0);
      expect(modes.filter((mode) => mode.startsWith('S'))).toEqual([]);
    });

    it('a delete fills the copy of its table before it locks the rows it chooses', async () => {
      await chain();
      expect(
        await db
          .deleteFrom('items')
          .where((i: any) => not(has(i, 'items')))
          .run(),
      ).toBe(1);
      expect(log.at(-1)!.sql).toMatch(
        /^with `__marmeon_w` as \(select \* from `items` limit \d+ for update\) delete `items` from \(select `items`\.`id` from `items` where .+ and \(select count\(\*\) from `__marmeon_w`\) >= 0 limit \d+ for update\) as `__marmeon_c` /,
      );
    });
  }

  it('a table without a primary key that nothing is known to refer to is deleted from as it is', async () => {
    await db
      .deleteFrom('strays')
      .where((s: any) => s.label.eq('x'))
      .run();
    expect(log.map((event) => event.sql)).toEqual([text('delete from "strays" where "strays"."label" = ?')]);
  });

  it('a table without a primary key that another refers to is refused on MySQL', async () => {
    const run = () =>
      db
        .deleteFrom('bare')
        .where((b: any) => b.label.eq('x'))
        .run();

    if (mysql) await expect(run()).rejects.toThrow('"bare" has none: give it one');
    else expect(await run()).toBe(0);
    expect(log).toHaveLength(mysql ? 0 : 1);
  });

  it.each(['sole', 'twin'])('%s, without a primary key, is refused on MySQL', async (table) => {
    const run = () =>
      db
        .deleteFrom(table)
        .where((row: any) => row.label.eq('x'))
        .run();

    if (mysql) await expect(run()).rejects.toThrow(`"${table}" has none: give it one`);
    else expect(await run()).toBe(0);
    expect(log).toHaveLength(mysql ? 0 : 1);
  });

  it('an insert that reads its table takes no lock clause', async () => {
    await chain();
    log.length = 0;
    await db
      .insertInto('items')
      .values({
        id: 9,
        label: 'n',
        parent_id: db
          .from('items')
          .select((i: any, fn: any) => ({ n: fn.max(i.id) }))
          .asValue(),
      })
      .run();
    expect(log.map((event) => event.sql.includes('for update'))).toEqual([false]);
  });

  it('a table without a primary key that refers to itself is refused on MySQL, and right elsewhere', async () => {
    await db.insertInto('loose').values({ code: 1, parent_code: null }).run();
    await db.insertInto('loose').values({ code: 2, parent_code: 1 }).run();
    const roots = () =>
      db
        .deleteFrom('loose')
        .where((l: any) => l.parent_code.isNull())
        .run();

    log.length = 0;
    if (mysql) {
      await expect(roots()).rejects.toThrow(
        'This delete reads "loose" or a table that refers to it, which foreign keys change while MySQL still chooses the rows. They have to be chosen by their primary key first, and "loose" has none: give it one, or delete with your own SQL. The query was not sent.',
      );
      expect(log).toEqual([]);
      expect(await left('loose', 'code')).toEqual([1, 2]);
      // Every row is chosen without a look at any.
      expect(await db.deleteFrom('loose').all().run()).toBe(2);
    } else {
      expect(await roots()).toBe(1);
      expect(await left('loose', 'code')).toEqual([2]);
    }
  });

  // Up to 400 transactions: on a busy server they take longer than the usual limit.
  it('takes the rows a select finds just before, whatever the condition', { timeout: 30_000 }, async () => {
    let ran = 0;

    for (let data = 0; data < 8; data++) {
      const below = numbersFrom(1000 + data);

      await db.deleteFrom('items').all().run();
      await db.deleteFrom('tags').all().run();
      const ids = [1, 2, 3, 4, 5, 6, 7];

      await db
        .insertInto('items')
        .values(ids.map((id) => ({ id, parent_id: null, label: `l${below(3)}` })))
        .run();
      for (const id of ids)
        if (below(4))
          await db
            .update('items')
            .set({ parent_id: 1 + below(7) })
            .where((i: any) => i.id.eq(id))
            .run();
      await db
        .insertInto('tags')
        .values(ids.slice(0, 5).map((id) => ({ id, height: below(4) })))
        .run();
      const pivot = ids.flatMap((item) => ids.slice(0, 5).map((tag) => ({ item_id: item, tag_id: tag })));

      await db
        .insertInto('item_tags')
        .values(pivot.filter(() => below(3) === 0))
        .run();

      for (let seed = 1; seed <= 50; seed++) {
        const table = seed % 2 ? 'items' : 'tags';
        const condition = (row: any) => conditionOn(db, table, numbersFrom(data * 1000 + seed), row);
        const undone = new Error('undone');

        await connections
          .get()
          .transaction()
          .execute(async (trx) => {
            const inside: any = databaseOf(trx);
            const found = async (asked: any) => (await asked.rows()).map(({ id }: any) => id).toSorted();
            const chosen = await found(inside.from(table).where(condition));
            const before = await found(inside.from(table));
            let count: number;

            try {
              count = await inside.deleteFrom(table).where(condition).run();
            } catch (error) {
              // A condition that may hold for every row.
              if (error instanceof TypeError) throw undone;
              throw error;
            }

            const seen = { data, seed, count, left: await found(inside.from(table)) };

            expect(seen, log.at(-2)?.sql).toEqual({
              data,
              seed,
              count: chosen.length,
              left: before.filter((id: number) => !chosen.includes(id)),
            });
            ran++;
            throw undone;
          })
          .catch((error: unknown) => {
            if (error !== undone) throw error;
          });
      }
    }

    expect(ran).toBeGreaterThan(200);
  });
});

/** A condition on a row of `items` or `tags`, most of them about what their foreign keys change. */
function conditionOn(db: any, table: 'items' | 'tags', below: (count: number) => number, row: any): any {
  const pick = (...from: (() => any)[]) => from[below(from.length)]!();
  // Two queries of one condition never share an alias.
  let names = 0;
  const idsOf = (of: string, column: string, where: (inner: any) => any) => {
    const name = `q${names++}`;

    return db
      .from({ [name]: of })
      .where((view: any) => where(view[name]))
      .select((view: any) => ({ id: view[name][column] }));
  };
  const filter = (then: (inner: any) => any) =>
    pick(
      () => undefined,
      () => (of: any) => of.where(then),
    );
  const item = (i: any, deep: number): any => {
    const own = [
      () => i.parent_id.isNull(),
      () => i.parent_id.isNotNull(),
      () => i.parent_id.lt(1 + below(7)),
      () => i.label.eq(`l${below(3)}`),
      () => i.id.gt(coalesce(i.parent_id, below(7))),
      () => i.id.in([]),
      () => i.label.contains(''),
    ];

    if (deep <= 0) return pick(...own);

    return pick(
      ...own,
      () => not(item(i, deep - 1)),
      () => and(item(i, deep - 1), item(i, deep - 1)),
      () => or(item(i, deep - 1), item(i, deep - 1)),
      () =>
        has(
          i,
          'parent',
          filter((p) => item(p, deep - 1)),
        ),
      () =>
        not(
          has(
            i,
            'parent',
            filter((p) => item(p, deep - 1)),
          ),
        ),
      () =>
        not(
          has(
            i,
            'items',
            filter((c) => item(c, deep - 1)),
          ),
        ),
      () =>
        has(
          i,
          'tags',
          filter((t) => tag(t, deep - 1)),
        ),
      () =>
        countOf(
          i,
          'items',
          filter((c) => or(c.id.gt(i.id), item(c, deep - 1))),
        ).lt(1 + below(2)),
      () => countOf(i, 'tags').eq(below(3)),
      () => not(exists(idsOf('items', 'id', (o) => and(o.parent_id.eq(i.id), item(o, deep - 1))))),
      () => i.id.in(idsOf('items', 'parent_id', (o) => item(o, deep - 1))),
      () => i.id.in(idsOf('item_tags', 'item_id', (p) => p.tag_id.gt(below(5)))),
      () => sql`${countOf(i, 'items')} = ${below(2)}`,
    );
  };
  const tag = (t: any, deep: number): any => {
    const own = [() => t.height.gt(below(4)), () => t.id.lt(1 + below(5)), () => t.id.in([])];

    if (deep <= 0) return pick(...own);

    return pick(
      ...own,
      () => not(tag(t, deep - 1)),
      () => and(tag(t, deep - 1), tag(t, deep - 1)),
      () => or(tag(t, deep - 1), tag(t, deep - 1)),
      () =>
        not(
          has(
            t,
            'items',
            filter((i) => item(i, deep - 1)),
          ),
        ),
      () =>
        has(
          t,
          'items',
          filter((i) => item(i, deep - 1)),
        ),
      () =>
        not(
          has(t, 'items', (of: any) =>
            of.where((i: any) => has(i, 'tags', (more: any) => more.where((o: any) => o.height.gt(t.height)))),
          ),
        ),
      () =>
        countOf(
          t,
          'item_tags',
          filter((p) => p.item_id.gt(below(5))),
        ).lt(1 + below(3)),
      () =>
        not(
          exists(
            idsOf('item_tags', 'tag_id', (p) =>
              and(p.tag_id.eq(t.id), p.item_id.in(idsOf('items', 'id', (i) => item(i, deep - 1)))),
            ),
          ),
        ),
      () => not(exists(idsOf('tags', 'id', (o) => and(o.height.gt(t.height), has(o, 'items'))))),
      () => t.id.in(idsOf('item_tags', 'tag_id', (p) => p.item_id.lt(1 + below(7)))),
    );
  };

  return table === 'items' ? item(row, 2) : tag(row, 2);
}

describe.each(drivers)('a delete on tables of a migration, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;

  beforeAll(async () => {
    ({ connections, close } = await migrated(driver, 'unknown-keys', 'writes-unknown-keys'));
    db = databaseOf(connections);
  });
  afterAll(() => close());

  const left = async (table: string): Promise<number[]> =>
    (await db.from(table).rows()).map(({ id }: any) => id).toSorted((a: number, b: number) => a - b);

  it('takes the root alone where only schema.raw() knows the foreign key', async () => {
    await db.from('raw_nodes').rows();
    expect(connections.metadata().relations.get('raw_nodes')).toBe(undefined);
    await db
      .insertInto('raw_nodes')
      .values([1, 2, 3, 4].map((id) => ({ id, parent_id: id > 1 ? id - 1 : null, label: 'n' })))
      .run();
    expect(
      await db
        .deleteFrom('raw_nodes')
        .where((n: any) => n.parent_id.isNull())
        .run(),
    ).toBe(1);
    expect(await left('raw_nodes')).toEqual([2, 3, 4]);
  });

  it('takes the root alone where that foreign key has two columns', async () => {
    for (const id of [1, 2, 3])
      await db
        .insertInto('raw_places')
        .values({ region: 'a', id, ...(id > 1 && { near_region: 'a', near_id: id - 1 }) })
        .run();
    expect(
      await db
        .deleteFrom('raw_places')
        .where((p: any) => p.near_id.isNull())
        .run(),
    ).toBe(1);
    expect(await left('raw_places')).toEqual([2, 3]);
  });

  it('takes the rows it chose where a cascade reaches its condition three tables away', async () => {
    await db
      .insertInto('chain_a')
      .values([
        { id: 1, height: 5 },
        { id: 2, height: 1 },
      ])
      .run();
    await db.insertInto('chain_b').values({ id: 1, before_id: 1 }).run();
    await db.insertInto('chain_c').values({ id: 1, before_id: 1 }).run();
    await db.insertInto('chain_d').values({ id: 1, before_id: 1, height: 3 }).run();
    expect(
      await db
        .deleteFrom('chain_a')
        .where((a: any) => not(exists(db.from('chain_d').where((d: any) => d.height.gt(a.height)))))
        .run(),
    ).toBe(1);
    expect(await left('chain_a')).toEqual([2]);
  });
});
