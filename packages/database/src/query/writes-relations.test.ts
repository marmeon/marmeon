/** Relations in a write: in its condition, in what it sets and in what it gives back. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import * as query from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

// The relations of these tables have no type here: `Relations` is of the app's tables.
const { all, coalesce, countOf, databaseOf, exists, has, many, not, one, or, related, sql }: any = query;
const NOT_SENT = 'The query was not sent.';

describe.each(drivers)('relations in a write, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  let db: any;
  const mysql = driver === 'mysql';

  beforeAll(async () => {
    ({ connections, close } = await written(driver, 'writes-relations'));
    db = databaseOf(connections);
  });
  afterAll(() => close());
  beforeEach(async () => {
    stop?.();
    for (const table of ['written', 'written_nodes', 'written_links', 'written_kept'] as const)
      await db.deleteFrom(table).all().run();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(make: () => Promise<unknown>, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect((async () => make())()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  /** 3 is the root, 2 hangs on it, 1 and 4 on that: a leaf is visited before what it hangs on. */
  const tree = () =>
    db
      .insertInto('written_nodes')
      .values([
        { id: 3, parent_id: null, label: 'root' },
        { id: 2, parent_id: 3, label: 'branch' },
        { id: 1, parent_id: 2, label: 'leaf' },
        { id: 4, parent_id: 2, label: 'leaf' },
      ])
      .run();
  const ordered = (table: keyof WrittenTables, ...names: string[]) =>
    db
      .from(table)
      .orderBy((t: any) => t.id)
      .select((t: any) => Object.fromEntries(['id', ...names].map((name) => [name, t[name]])))
      .rows();
  const ids = async (table: keyof WrittenTables) => (await ordered(table)).map(({ id }: any) => id);
  /** Two rows with two nodes for the first and one for the second. */
  const pairs = async () => {
    await tree();
    await db
      .insertInto('written')
      .values([
        { id: 1, name: 'a', token: 'k'.repeat(40) },
        { id: 2, name: 'b' },
      ])
      .run();
    await db
      .insertInto('written_pairs')
      .values([
        { id: 1, written_id: 1, node_id: 1 },
        { id: 2, written_id: 1, node_id: 2 },
        { id: 3, written_id: 2, node_id: 3 },
      ])
      .run();
    log.length = 0;
  };

  describe('onto the table that is written', () => {
    it('a delete chooses its rows by has() as they were before it', async () => {
      await tree();
      expect(
        await db
          .deleteFrom('written_nodes')
          .where((n: any) => has(n, 'parent', (of: any) => of.where((p: any) => p.label.eq('branch'))))
          .run(),
      ).toBe(2);
      expect(await ids('written_nodes')).toEqual([2, 3]);
    });

    it('a delete chooses its rows by not(has()) as they were before it', async () => {
      await tree();
      // Once 1 and 4 are gone, 2 has no child either.
      expect(
        await db
          .deleteFrom('written_nodes')
          .where((n: any) => not(has(n, 'children')))
          .run(),
      ).toBe(2);
      expect(await ids('written_nodes')).toEqual([2, 3]);
    });

    it('a row whose key is NULL has none', async () => {
      await tree();
      const rootless = (n: any) => not(has(n, 'parent'));

      expect(
        await db
          .update('written_nodes')
          .set((n: any) => ({ total: 1, label: sql`case when ${has(n, 'parent').isNull()} then 'null' else 'false' end` }))
          .where(rootless)
          .run(),
      ).toBe(1);
      expect(await ordered('written_nodes', 'total', 'label')).toEqual([
        { id: 1, total: null, label: 'leaf' },
        { id: 2, total: null, label: 'branch' },
        { id: 3, total: 1, label: 'false' },
        { id: 4, total: null, label: 'leaf' },
      ]);
    });

    it('an update counts the rows as they were before it', async () => {
      await tree();
      // Row 1 loses its parent first: read then, 2 would have one child.
      expect(
        await db
          .update('written_nodes')
          .set((n: any) => ({ parent_id: null, total: countOf(n, 'children') }))
          .all()
          .run(),
      ).toBe(4);
      expect(await ordered('written_nodes', 'parent_id', 'total')).toEqual([
        { id: 1, parent_id: null, total: 0 },
        { id: 2, parent_id: null, total: 2 },
        { id: 3, parent_id: null, total: 1 },
        { id: 4, parent_id: null, total: 0 },
      ]);
    });

    it('also in a relation of a relation, and in a query of the value and of the condition', async () => {
      await tree();
      await db
        .update('written_nodes')
        .set((n: any) => ({
          parent_id: null,
          // How many rows hang on the same one, itself included.
          total: db
            .from({ o: 'written_nodes' })
            .where(({ o }: any) => o.id.eq(n.id))
            .select(({ o }: any, fn: any) => ({
              n: fn.max(
                sql`case when ${has(o, 'parent', (of: any) => of.where((p: any) => countOf(p, 'children').eq(2)))} then 2 else 0 end`,
              ),
            }))
            .asValue(),
        }))
        .all()
        .run();
      expect(await ordered('written_nodes', 'total')).toEqual([
        { id: 1, total: 2 },
        { id: 2, total: 0 },
        { id: 3, total: 0 },
        { id: 4, total: 2 },
      ]);
      await db.deleteFrom('written_nodes').all().run();
      await tree();
      expect(
        await db
          .deleteFrom('written_nodes')
          .where((n: any) =>
            exists(
              db
                .from({ o: 'written_nodes' })
                .where(({ o }: any) => o.id.eq(n.id))
                .where(({ o }: any) => has(o, 'parent', (of: any) => of.where((p: any) => countOf(p, 'children').eq(2))))
                .select(({ o }: any) => ({ id: o.id })),
            ),
          )
          .run(),
      ).toBe(2);
      expect(await ids('written_nodes')).toEqual([2, 3]);
    });

    it('as the pivot of a relation', async () => {
      await pairs();
      // Each row takes how many nodes its owner had, while the owners change: read later, 2 would find one or three.
      expect(
        await db
          .update('written_pairs')
          .set((p: any) => ({
            written_id: sql`3 - ${p.written_id}`,
            total: db
              .from({ w: 'written' })
              .where(({ w }: any) => w.id.eq(p.written_id))
              .select(({ w }: any, fn: any) => ({ n: fn.max(countOf(w, 'written_nodes')) }))
              .asValue(),
          }))
          .all()
          .run(),
      ).toBe(3);
      expect(await ordered('written_pairs', 'written_id', 'total')).toEqual([
        { id: 1, written_id: 2, total: 2 },
        { id: 2, written_id: 2, total: 2 },
        { id: 3, written_id: 1, total: 1 },
      ]);
      // Once 1 is gone, 2 would be the only one of its owner.
      expect(
        await db
          .deleteFrom('written_pairs')
          .where((p: any) => has(p, 'written', (of: any) => of.where((w: any) => countOf(w, 'written_nodes').eq(2))))
          .run(),
      ).toBe(2);
      expect(await ids('written_pairs')).toEqual([3]);
    });

    it('through the pivot and back', async () => {
      await pairs();
      expect(
        await db
          .deleteFrom('written')
          .where((w: any) =>
            has(w, 'written_nodes', (of: any) =>
              of.where((n: any) => not(has(n, 'written', (by: any) => by.where((b: any) => b.id.ne(w.id))))),
            ),
          )
          .where((w: any) => w.id.eq(1))
          .run(),
      ).toBe(1);
      expect(await ids('written')).toEqual([2]);
    });

    it('an insert counts the rows as they were before it, or is refused', async () => {
      await tree();
      const children = (id: number) =>
        db
          .from({ o: 'written_nodes' })
          .where(({ o }: any) => o.id.eq(id))
          .select(({ o }: any, fn: any) => ({ n: fn.max(countOf(o, 'children')) }))
          .asValue();
      const add = (...rows: object[]) => db.insertInto('written_nodes').values(rows).run();
      /** The relation alone leads to the written table. */
      const hidden = () =>
        db
          .from({ l: 'written_links' })
          .select(({ l }: any, fn: any) => ({
            n: fn.max(sql`case when ${has(l, 'written', (of: any) => of.where((w: any) => has(w, 'links')))} then 1 else 0 end`),
          }))
          .asValue();

      expect(await add({ id: 10, parent_id: 2, label: 'x', total: children(2) })).toBe(1);
      expect((await ordered('written_nodes', 'total')).at(-1)).toEqual({ id: 10, total: 2 });
      const two = () =>
        add({ id: 11, parent_id: 2, label: 'x', total: children(2) }, { id: 12, parent_id: 2, label: 'x', total: children(2) });

      if (mysql) await refuses(two, 'A value of this insert reads "written_nodes", the table it writes to. On MySQL,');
      else {
        expect(await two()).toBe(2);
        expect((await ordered('written_nodes', 'total')).slice(-2)).toEqual([
          { id: 11, total: 3 },
          { id: 12, total: 3 },
        ]);
      }

      const mixed = () => add({ id: 20, label: 'x' }, { id: 21, parent_id: 2, label: 'x', total: children(2) });

      if (driver === 'pgsql') expect(await mixed()).toBe(2);
      else await refuses(mixed, 'A value of this insert reads "written_nodes", the table it writes to.');
      await db.insertInto('written').values({ id: 1, name: 'a', prev: hidden() }).run();
      const through = () =>
        db
          .insertInto('written')
          .values([
            { id: 2, name: 'b', prev: hidden() },
            { id: 3, name: 'c', prev: hidden() },
          ])
          .run();

      if (mysql) await refuses(through, 'A value of this insert reads "written", the table it writes to. On MySQL,');
      else expect(await through()).toBe(2);
    });
  });

  describe('that every row has by its foreign key', () => {
    /** What `has()` takes, with a condition on the related row. */
    const where = (condition: (row: any) => unknown) => (of: any) => of.where(condition);
    const always = (row: any) => row.name.contains('');
    const fill = async () => {
      await pairs();
      await db
        .insertInto('written_kept')
        .values([
          { id: 1, name: 'a', deleted_at: null },
          { id: 2, name: 'b', deleted_at: new Date('2026-01-01T00:00:00Z') },
        ])
        .run();
      await db
        .insertInto('written_marks')
        .values([
          { id: 1, kept_id: 1, label: 'x' },
          { id: 2, kept_id: 2, label: 'y' },
        ])
        .run();
      await db
        .insertInto('written_links')
        .values([
          { id: 1, written_id: 1, label: 'x' },
          { id: 2, written_id: null, label: 'y' },
        ])
        .run();
      log.length = 0;
    };
    const trashed = (of: any) => of.withTrashed();

    type Table = 'written_pairs' | 'written_marks' | 'written_links' | 'written';

    it.each<[string, Table, (row: any) => unknown]>([
      ['no filter', 'written_pairs', (p) => has(p, 'written')],
      ["contains('') as the filter", 'written_pairs', (p) => has(p, 'written', where(always))],
      [
        'a filter nobody can tell',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where(() => sql`1 = 1`),
          ),
      ],
      [
        'a filter that names no row',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where(() => exists(db.from('written_links'))),
          ),
      ],
      [
        'a filter with one part that is enough',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => or(w.id.eq(1), always(w))),
          ),
      ],
      [
        'a filter on what is never NULL',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => w.id.isNotNull()),
          ),
      ],
      [
        'a filter by every id of the target',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => w.id.in(db.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id })))),
          ),
      ],
      ['soft-deleted rows of the target too', 'written_marks', (m) => has(m, 'kept', trashed)],
      ['SQL around it', 'written_pairs', (p) => sql`${has(p, 'written')}`],
      ['two negations', 'written_pairs', (p) => not(not(has(p, 'written')))],
      ['= true', 'written_pairs', (p) => has(p, 'written').eq(true)],
      ['coalesce()', 'written_pairs', (p) => coalesce(has(p, 'written'), false)],
      [
        'the id in every id that has one',
        'written_pairs',
        (p) =>
          p.id.in(
            db
              .from({ o: 'written_pairs' })
              .where(({ o }: any) => has(o, 'written'))
              .select(({ o }: any) => ({ id: o.id })),
          ),
      ],
    ])('is no condition: %s', async (_, table, condition) => {
      await fill();
      const before = await ids(table);

      await refuses(() => db.deleteFrom(table).where(condition).run(), 'The condition of this delete may hold for every row of');
      expect(await ids(table)).toEqual(before);
    });

    it.each<[string, Table, (row: any) => unknown, number[]]>([
      ['a key that can be NULL', 'written_links', (l) => has(l, 'written'), [2]],
      ['a target with soft deletes', 'written_marks', (m) => has(m, 'kept'), [2]],
      [
        'a filter on the target',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => w.name.eq('a')),
          ),
        [3],
      ],
      [
        'a filter on the row',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where(() => p.id.lt(3)),
          ),
        [3],
      ],
      [
        'a filter on either',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => or(w.name.eq('b'), p.id.eq(1))),
          ),
        [2],
      ],
      [
        'a filter that relates further',
        'written_pairs',
        (p) =>
          has(
            p,
            'written',
            where((w) => has(w, 'links')),
          ),
        [3],
      ],
      [
        'a filter on soft-deleted rows too',
        'written_marks',
        (m) => has(m, 'kept', (of: any) => trashed(of).where((k: any) => k.deleted_at.isNotNull())),
        [1],
      ],
      ['its negation, which finds orphans', 'written_pairs', (p) => not(has(p, 'written')), [1, 2, 3]],
      ['its comparison with false', 'written_pairs', (p) => has(p, 'written').eq(false), [1, 2, 3]],
      [
        'a list',
        'written',
        (w) =>
          has(
            w,
            'pairs',
            where((p) => p.id.eq(3)),
          ),
        [1],
      ],
      ['a list without a filter', 'written', (w) => has(w, 'pairs'), []],
    ])('is a condition: %s', async (_, table, condition, left) => {
      await fill();
      await db.deleteFrom(table).where(condition).run();
      expect(await ids(table)).toEqual(left);
    });
  });

  it('reads the key that links it before that key is changed', async () => {
    await pairs();
    await db
      .insertInto('written_links')
      .values([
        { id: 1, written_id: 1, label: 'x' },
        { id: 2, written_id: 1, label: 'y' },
        { id: 3, written_id: 2, label: 'z' },
        { id: 4, written_id: null, label: 'w' },
      ])
      .run();
    const siblings = (l: any, count: number) =>
      has(l, 'written', (of: any) => of.where((w: any) => countOf(w, 'links').eq(count)));

    // Against the order MySQL would write them in.
    await db
      .update('written_links')
      .set((l: any) => ({ written_id: 2, seen: siblings(l, 2) }))
      .all()
      .run();
    expect(await ordered('written_links', 'written_id', 'seen')).toEqual([
      { id: 1, written_id: 2, seen: true },
      { id: 2, written_id: 2, seen: true },
      { id: 3, written_id: 2, seen: false },
      { id: 4, written_id: 2, seen: false },
    ]);
    // Two that read each other, one of them through its link alone.
    await db
      .update('written_links')
      .set({ seen: null, written_id: null })
      .where((l: any) => l.id.eq(1))
      .run();
    const circle = () =>
      db
        .update('written_links')
        .set((l: any) => ({
          written_id: sql`case when ${l.seen} is null then 1 else 2 end`,
          seen: has(l, 'written'),
        }))
        .where((l: any) => l.id.eq(1))
        .run();

    if (mysql) await refuses(circle, "these read each other's columns");
    else {
      expect(await circle()).toBe(1);
      expect((await ordered('written_links', 'written_id', 'seen'))[0]).toEqual({ id: 1, written_id: 1, seen: false });
    }
  });

  it('countOf() goes into a number, has() into true or false, and rows into nothing', async () => {
    await pairs();
    const set = (values: (t: any) => object) => () =>
      db
        .update('written')
        .set(values)
        .where((t: any) => t.id.gt(0))
        .run();

    expect(
      await set((t) => ({
        views: countOf(t, 'written_nodes'),
        active: has(t, 'pairs', (of: any) => of.where((p: any) => p.node_id.eq(3))),
        big: coalesce(countOf(t, 'links'), 5),
      }))(),
    ).toBe(2);
    expect(await ordered('written', 'views', 'active', 'big')).toEqual([
      { id: 1, views: 2, active: false, big: 0 },
      { id: 2, views: 1, active: true, big: 0 },
    ]);
    const nodes = () => db.from({ n: 'written_nodes' }).select(({ n }: any) => ({ id: n.id }));

    for (const [column, holds] of [
      ['note', 'text'],
      ['data', 'JSON'],
      ['views', 'whole numbers'],
      ['token', 'text'],
    ]) {
      await refuses(
        set((t) => ({ [column!]: related(t, 'links') })),
        `written.${column} holds ${holds} and cannot take related("links"), which gives rows, so the query was not sent.`,
      );
      await refuses(
        set(() => ({ [column!]: many(nodes()) })),
        `written.${column} holds ${holds} and cannot take many(), which gives rows, so the query was not sent.`,
      );
      await refuses(
        () =>
          db
            .insertInto('written')
            .values({ id: 9, name: 'c', [column!]: one(nodes()) })
            .run(),
        `written.${column} holds ${holds} and cannot take one(), which gives rows, so the query was not sent.`,
      );
    }

    await refuses(
      set((t) => ({ data: sql`${related(t, 'links')}` })),
      'rows',
    );
    await refuses(
      set((t) => ({ views: has(t, 'links') })),
      'written.views holds whole numbers and cannot take this condition, which gives true/false values',
    );
    await refuses(
      set((t) => ({ active: countOf(t, 'links') })),
      'written.active holds true/false values and cannot take countOf("links"), which gives whole numbers',
    );
  });

  describe('a secret', () => {
    const RELATION = `and a relation, as related(), many() and one() give it, never holds a secret, nor rows that a secret chose or sorted. reveal() and equalsHash() are refused there too: read the column with a query of its own. ${NOT_SENT}`;
    const INTO_PLAIN = `and this query writes it, or what it decides, into a column that is not secret, which everyone who reads that one could see. A secret goes only into a secret column. ${NOT_SENT}`;
    const asked = (w: any) => w.token.reveal().isNotNull();
    const links = (values: (l: any) => object) => () =>
      db
        .update('written_links')
        .set(values)
        .where((l: any) => l.id.gt(0))
        .run();
    const own = (values: (w: any) => object) => () =>
      db
        .update('written')
        .set(values)
        .where((w: any) => w.id.gt(0))
        .run();

    it('is in no rows a relation gives, whatever column they are for', async () => {
      for (const rows of [
        (n: any) => related(n, 'written', (of: any) => of.where(asked)),
        (n: any) => related(n, 'written', (of: any) => of.orderBy((w: any) => w.token.reveal())),
        (n: any) => related(n, 'written', (of: any) => of.select((w: any) => ({ x: w.token.reveal() }))),
      ])
        for (const column of ['label', 'total'])
          await refuses(
            () =>
              db
                .update('written_nodes')
                .set((n: any) => ({ [column]: rows(n) }))
                .where((n: any) => n.id.gt(0))
                .run(),
            RELATION,
          );
      for (const column of ['note', 'token'])
        await refuses(
          own(() => ({
            [column]: many(
              db
                .from({ o: 'written' })
                .where(({ o }: any) => asked(o))
                .select(({ o }: any) => ({ id: o.id })),
            ),
          })),
          RELATION,
        );
    });

    it('chooses no row that is counted or asked for, into a plain column', async () => {
      const chosen = (of: any) => of.where(asked);

      await refuses(
        links((l) => ({ seen: has(l, 'written', chosen) })),
        INTO_PLAIN,
      );
      await refuses(
        () =>
          db
            .update('written_nodes')
            .set((n: any) => ({ total: countOf(n, 'written', chosen) }))
            .where((n: any) => n.id.gt(0))
            .run(),
        INTO_PLAIN,
      );
      await refuses(
        links((l) => ({ label: sql`case when ${has(l, 'written', chosen)} then 'a' else 'b' end` })),
        INTO_PLAIN,
      );
      await refuses(
        links((l) => ({
          seen: has(l, 'written', (of: any) =>
            of.where((w: any) => has(w, 'links', (more: any) => more.where((m: any) => has(m, 'written', chosen)))),
          ),
        })),
        INTO_PLAIN,
      );
      // Read from a query that counts them.
      const counted = db.from({ n: 'written_nodes' }).select(({ n }: any) => ({ x: countOf(n, 'written', chosen) }));

      await refuses(
        () =>
          db
            .update('written_nodes')
            .set({
              total: db
                .from({ q: counted })
                .select(({ q }: any) => ({ x: q.x }))
                .limit(1)
                .asValue(),
            })
            .where((n: any) => n.id.gt(0))
            .run(),
        INTO_PLAIN,
      );
    });

    it('chooses the rows for a secret column, and those of the condition', async () => {
      await pairs();
      const holder = (w: any) =>
        has(w, 'written_nodes', (of: any) => of.where((n: any) => has(n, 'written', (by: any) => by.where(asked))));

      expect(await own((w) => ({ token: sql`case when ${holder(w)} then 'yes' else 'no' end` }))()).toBe(2);
      expect(
        (
          await db
            .from('written')
            .orderBy((w: any) => w.id)
            .select((w: any) => ({ token: w.token.reveal() }))
            .rows()
        ).map(({ token }: any) => token),
      ).toEqual(['yes', 'no']);
      expect(
        await db
          .deleteFrom('written')
          .where((w: any) =>
            has(w, 'written_nodes', (of: any) =>
              of.where((n: any) => has(n, 'written', (by: any) => by.where((b: any) => b.token.reveal().eq('no')))),
            ),
          )
          .run(),
      ).toBe(1);
      expect(await ids('written')).toEqual([1]);
    });
  });

  describe('returning()', () => {
    const insert = () => db.insertInto('written').values({ id: 1, name: 'a', token: 'k'.repeat(40) });

    if (mysql) {
      it('is refused for all() as for any column', async () => {
        await refuses(
          () =>
            insert()
              .returning((t: any) => all(t))
              .rows(),
          'MySQL has no returning',
        );
      });

      return;
    }

    it('all() gives every column that can be read, and no secret one', async () => {
      const columns = Object.keys(
        (await insert()
          .returning((t: any) => all(t))
          .firstOrThrow()) as object,
      );

      expect(columns).toEqual(connections.metadata().columns.get('written'));
      expect(columns).toContain('note');
      expect(columns).not.toContain('token');
      const except = columns.filter((name) => name !== 'id' && name !== 'name');

      expect(
        await db
          .update('written')
          .set({ name: 'b' })
          .all()
          .returning((t: any) => ({ ...all(t, { except }), more: sql`${t.id} + 1` }))
          .rows(),
      ).toEqual([{ id: 1, name: 'b', more: 2 }]);
      expect(
        await db
          .deleteFrom('written')
          .all()
          .returning((t: any) => ({
            ...all(t, { except: except.filter((name) => name !== 'views') }),
            name: undefined,
            views: t.name,
          }))
          .rows(),
      ).toEqual([{ id: 1, views: 'b' }]);
      await refuses(
        () =>
          insert()
            .returning((t: any) => all(t, { except: ['nope'] }))
            .rows(),
        'nope',
      );
      await refuses(
        () =>
          insert()
            .returning((t: any) => ({ id: t.name, ...all(t) }))
            .rows(),
        '"id" is written before all()',
      );
    });

    it.each<[string, (t: any) => unknown]>([
      ['related()', (t) => related(t, 'links')],
      ['countOf()', (t) => countOf(t, 'links')],
      ['has()', (t) => has(t, 'links')],
      ['has() in a condition', (t) => or(t.id.eq(1), not(has(t, 'links')))],
      ['countOf() in SQL', (t) => sql`${countOf(t, 'links')} + 1`],
      ['many()', () => many(db.from({ n: 'written_nodes' }).select(({ n }: any) => ({ id: n.id })))],
      ['one()', () => one(db.from('written_nodes'))],
    ])('refuses %s as any query', async (_, value) => {
      await refuses(
        () =>
          insert()
            .returning((t: any) => ({ x: value(t) }))
            .rows(),
        'returning() gives columns of the written rows and what is computed from them. A query in it would see the tables before the write on one database and after it on another: run it on its own. The query was not sent.',
      );
    });
  });
});
