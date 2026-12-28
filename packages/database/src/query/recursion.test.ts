import { sql as kyselySql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { kin, type KinTables } from './__fixtures__/kin.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { coalesce, exists, not, readsOn, selecting, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf, type QueryRoot } from './database.ts';
import { cursorPaginate, paginate } from './pages.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import { all, many, related } from './relations.ts';
import { handsOn } from './ctes.ts';
import {
  coalesce as nodeOfCoalesce,
  column,
  cteNode,
  cteSource,
  output,
  select,
  selfNode,
  source,
  type Source,
} from './nodes.ts';
import type { ColumnType } from './operands.ts';
import { render } from './render.ts';
import { checkSeekable } from './seek.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

type Row = Record<string, unknown>;

/** Refused, and nothing was sent. */
async function refusedWith(log: QueryEvent[], query: () => unknown, message: string | RegExp): Promise<void> {
  log.length = 0;
  await expect((async () => (query() as { rows(): Promise<unknown> }).rows())()).rejects.toThrow(message);
  expect(log).toEqual([]);
}

describe.each(drivers)('a recursion over the notes, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  const db = readsOn<KinTables>(() => connections.get());
  const untyped = db as any;
  const refuses = (query: () => unknown, message: string | RegExp) => refusedWith(log, query, message);

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'recursion'));
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  // 1 has 2 and 3, 2 has 4; 5 stands alone.
  const below = (root: number) =>
    db.recursiveCte('tree', {
      start: (db) =>
        db
          .from('kin_notes')
          .where((n) => n.id.eq(root))
          .select((n) => ({ id: n.id, parent_id: n.parent_id })),
      next: (db) =>
        db
          .from({ t: 'tree' })
          .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
          .select(({ n }) => ({ id: n.id, parent_id: n.parent_id })),
    });
  /** What a caller without types can write as `next`. */
  const stepping = (next: (d: any) => unknown, options: object = {}, start: Row | undefined = undefined) =>
    untyped
      .recursiveCte('tree', {
        start: (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, ...start })),
        next,
        ...options,
      })
      .from('tree');
  const joined = (d: any) => d.from({ t: 'tree' }).innerJoin({ n: 'kin_notes' }, ({ t, n }: any) => n.parent_id.eq(t.id));

  it('gives a row and what is below it, and the way up', async () => {
    expect(
      await below(1)
        .from('tree')
        .orderBy((t) => t.id)
        .rows(),
    ).toEqual([
      { id: 1, parent_id: null },
      { id: 2, parent_id: 1 },
      { id: 3, parent_id: 1 },
      { id: 4, parent_id: 2 },
    ]);
    const up = await db
      .recursiveCte('up', {
        start: (db) =>
          db
            .from('kin_notes')
            .where((n) => n.id.eq(4))
            .select((n) => ({ id: n.id, parent_id: n.parent_id })),
        next: (db) =>
          db
            .from({ n: 'kin_notes' })
            .innerJoin({ u: 'up' }, ({ n, u }) => n.id.eq(u.parent_id))
            .select(({ n }) => ({ id: n.id, parent_id: n.parent_id })),
        maxDepth: 10,
      })
      .from('up')
      .orderBy((u) => u.depth)
      .select((u) => ({ id: u.id, depth: u.depth }))
      .rows();

    expect(up).toEqual([
      { id: 4, depth: 0 },
      { id: 2, depth: 1 },
      { id: 1, depth: 2 },
    ]);
  });

  it('stands in every place a query can stand', async () => {
    const tree = below(1)
      .from('tree')
      .select((t) => ({ id: t.id }));
    const notes = () => db.from('kin_notes').orderBy((n) => n.id);
    const ids = async (query: { rows(): Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id);

    expect(await ids(notes().where((n) => n.id.in(tree)))).toEqual([1, 2, 3, 4]);
    expect(await ids(notes().where((n) => not(n.id.in(tree))))).toEqual([5]);
    expect(
      await ids(
        notes().where((n) =>
          exists(
            below(2)
              .from('tree')
              .where((t) => t.id.eq(n.id)),
          ),
        ),
      ),
    ).toEqual([2, 4]);
    expect(
      await db
        .from({ q: tree })
        .select((_, fn) => ({
          n: fn.count(),
          last: below(2)
            .from('tree')
            .select((t, fn) => ({ m: fn.max(t.id) }))
            .asValue(),
          rows: many(below(3).from('tree')),
        }))
        .rows(),
    ).toEqual([{ n: 4, last: 4, rows: [{ id: 3, parent_id: 1 }] }]);
    expect(
      await ids(
        below(2)
          .from('tree')
          .select((t) => ({ id: t.id }))
          .union((db) =>
            db
              .from('kin_notes')
              .where((n) => n.id.eq(5))
              .select((n) => ({ id: n.id })),
          )
          .orderBy((r) => r.id),
      ),
    ).toEqual([2, 4, 5]);
    expect(
      await ids(
        below(2)
          .from('tree')
          .select((t) => ({ id: t.id }))
          .except((db) =>
            db
              .from('tree')
              .where((t) => t.id.eq(2))
              .select((t) => ({ id: t.id })),
          ),
      ),
    ).toEqual([4]);
  });

  it('takes a rightJoin() in start and in every query next reads', async () => {
    const notes = (d: any) => d.from({ x: 'kin_notes' }).rightJoin({ y: 'kin_notes' }, ({ x, y }: any) => x.id.eq(y.id));
    const ids = (d: any) => notes(d).select(({ y }: any) => ({ id: y.id }));
    const start = (d: any) =>
      notes(d)
        .where(({ y }: any) => y.id.eq(1))
        .select(({ y }: any) => ({ id: y.id }));
    const step = (d: any) => d.from({ t: 'tree' }).innerJoin({ n: 'kin_notes' }, ({ t, n }: any) => n.parent_id.eq(t.id));
    const given = ({ n }: any) => ({ id: n.id });
    const found = async (next: (d: any) => unknown, root = untyped) =>
      (
        await root
          .recursiveCte('tree', { start, next })
          .from('tree')
          .orderBy((t: any) => t.id)
          .rows()
      ).map(({ id }: any) => id);
    const expected = await found((d) => step(d).select(given));

    expect(expected.length).toBeGreaterThan(1);
    for (const next of [
      (d: any) =>
        step(d)
          .innerJoin({ q: ids(d) }, ({ q, n }: any) => q.id.eq(n.id))
          .select(given),
      (d: any) =>
        step(d)
          .innerJoin({ q: d.cte('every', ids).from('every') }, ({ q, n }: any) => q.id.eq(n.id))
          .select(given),
      (d: any) =>
        step(d)
          .where(({ n }: any) => n.id.in(ids(d)))
          .select(given),
      (d: any) =>
        step(d)
          .where(({ n }: any) =>
            exists(
              notes(d)
                .where(({ y }: any) => y.id.eq(n.id))
                .select(({ y }: any) => ({ id: y.id })),
            ),
          )
          .select(given),
    ])
      expect(await found(next)).toEqual(expected);
  });

  it('is read by a second one, and reads one', async () => {
    const rows = await db
      .cte('marked', (db) =>
        db
          .from('kin_notes')
          .where((n) => n.id.ne(3))
          .select((n) => ({ id: n.id, up: n.parent_id })),
      )
      .recursiveCte('tree', {
        start: (db) =>
          db
            .from('marked')
            .where((m) => m.id.eq(1))
            .select((m) => ({ id: m.id })),
        next: (db) =>
          db
            .from({ t: 'tree' })
            .innerJoin({ m: 'marked' }, ({ t, m }) => m.up.eq(t.id))
            .select(({ m }) => ({ id: m.id })),
      })
      .recursiveCte('back', {
        start: (db) =>
          db
            .from('tree')
            .where((t) => t.id.eq(4))
            .select((t) => ({ id: t.id })),
        next: (db) =>
          db
            .from({ b: 'back' })
            .innerJoin({ m: 'marked' }, ({ b, m }) => m.id.eq(b.id))
            .innerJoin({ t: 'tree' }, ({ m, t }) => t.id.eq(m.up))
            .select(({ t }) => ({ id: t.id })),
      })
      .from('back')
      .orderBy((b) => b.id)
      .rows();

    expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
  });

  it('starts with the rows of queries put together, of a limit, or of an aggregate', async () => {
    const step = (d: any) => joined(d).select(({ n }: any) => ({ id: n.id }));
    const ids = async (start: (d: any) => unknown) =>
      (
        await untyped
          .recursiveCte('tree', { start, next: step })
          .from('tree')
          .orderBy((t: any) => t.id)
          .rows()
      ).map(({ id }: any) => id);
    const one = (d: any, id: number) =>
      d
        .from('kin_notes')
        .where((n: any) => n.id.eq(id))
        .select((n: any) => ({ id: n.id }));

    expect(await ids((d) => one(d, 2).union((b: any) => one(b, 5)))).toEqual([2, 4, 5]);
    expect(
      await ids((d) =>
        one(d, 2)
          .union((b: any) => one(b, 5))
          .orderBy((r: any) => r.id, 'desc')
          .limit(1),
      ),
    ).toEqual([5]);
    expect(
      await ids((d) =>
        d
          .from('kin_notes')
          .orderBy((n: any) => n.id)
          .limit(1)
          .offset(1)
          .select((n: any) => ({ id: n.id })),
      ),
    ).toEqual([2, 4]);
    expect(
      await ids((d) =>
        d
          .from({ n: 'kin_notes' })
          .where(({ n }: any) => n.id.lte(2))
          .select(({ n }: any, fn: any) => ({ id: fn.max(n.id) })),
      ),
    ).toEqual([2, 4]);
    expect(
      await ids((d) =>
        d
          .from({ n: 'kin_notes' })
          .where(({ n }: any) => n.id.lte(2))
          .groupBy(({ n }: any) => n.id)
          .select(({ n }: any) => ({ id: n.id }))
          .distinct(),
      ),
    ).toEqual([1, 2, 3, 4]);
    expect(
      await ids((d) =>
        d
          .from('kin_notes')
          .where((n: any) => n.id.lt(0))
          .select((n: any) => ({ id: n.id })),
      ),
    ).toEqual([]);
  });

  describe('maxDepth', () => {
    const levels = async (maxDepth: number) =>
      (
        await db
          .recursiveCte('tree', {
            start: (db) =>
              db
                .from('kin_notes')
                .where((n) => n.id.eq(1))
                .select((n) => ({ id: n.id })),
            next: (db) =>
              db
                .from({ t: 'tree' })
                .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
                .select(({ n }) => ({ id: n.id })),
            maxDepth,
          })
          .from('tree')
          .orderBy((t) => t.id)
          .rows()
      ).map(({ id, depth }) => [id, depth]);

    it('leaves out the rows that are deeper, at the depth of the tree, one below it and far above', async () => {
      expect(await levels(1)).toEqual([
        [1, 0],
        [2, 1],
        [3, 1],
      ]);
      for (const most of [2, 3, 1_000_000])
        expect(await levels(most), String(most)).toEqual([
          [1, 0],
          [2, 1],
          [3, 1],
          [4, 2],
        ]);
    });

    it('is a whole number from 1', () => {
      for (const maxDepth of [0, -1, 1.5, 1_000_001, NaN, Infinity, '3', 3n, null, true])
        expect(() => stepping((d) => joined(d), { maxDepth }), String(maxDepth)).toThrow(
          'maxDepth of recursiveCte("tree", …) is a whole number from 1 to 1000000: how many steps from the rows of start the deepest row is.',
        );
    });

    it('is read by next, and by a condition outside', async () => {
      const rows = await db
        .recursiveCte('tree', {
          start: (db) =>
            db
              .from('kin_notes')
              .where((n) => n.id.eq(1))
              .select((n) => ({ id: n.id, from: constant(0) })),
          next: (db) =>
            db
              .from({ t: 'tree' })
              .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
              .select(({ t, n }) => ({ id: n.id, from: t.depth })),
          maxDepth: 5,
        })
        .from('tree')
        .where((t) => t.depth.gte(1))
        .orderBy((t) => t.id)
        .rows();

      expect(rows).toEqual([
        { id: 2, from: 0, depth: 1 },
        { id: 3, from: 0, depth: 1 },
        { id: 4, from: 1, depth: 2 },
      ]);
    });

    it('is a column nobody else gives, in any letter case', async () => {
      for (const name of ['depth', 'Depth', 'DEPTH']) {
        await refuses(
          () =>
            stepping(
              (d) => joined(d).select(({ n }: any) => ({ id: n.id, [name]: n.rank })),
              { maxDepth: 3 },
              { [name]: constant(1) },
            ),
          `recursiveCte("tree") selects "${name}", and maxDepth adds a column of that name: give it another one.`,
        );
        await refuses(
          () => stepping((d) => joined(d).select(({ n }: any) => ({ id: n.id, [name]: n.rank })), { maxDepth: 3 }),
          `next of recursiveCte("tree") selects "${name}" beside what start does: both give the same names, and maxDepth adds "depth" by itself.`,
        );
      }

      // Without it, it is a name like any other.
      expect(
        (
          await stepping(
            (d) => joined(d).select(({ t, n }: any) => ({ id: n.id, depth: t.depth })),
            {},
            { depth: constant(7) },
          ).rows()
        ).every(({ depth }: any) => depth === 7),
      ).toBe(true);
    });
  });

  describe('ends, because next computes nothing without maxDepth', () => {
    const computes =
      'next of recursiveCte("tree") computes "x", so that rows which form a circle would give a new one in every step';
    const giving = (x: (sources: any, d: any) => unknown, start: unknown = constant(1)) =>
      stepping((d) => joined(d).select((sources: any) => ({ id: sources.n.id, x: x(sources, d) })), {}, { x: start } as Row);

    it('refuses SQL, a query, a condition and a count, also around the values of a table', async () => {
      const some = () => db.from({ o: 'kin_notes' });

      for (const [what, x] of Object.entries<(sources: any) => unknown>({
        sql: ({ t }) => sql`${t.x} + 1`,
        'sql that names nothing': () => sql`random()`,
        'coalesce around sql': ({ n }) => coalesce(n.rank, sql<number>`1`),
        'a query': () =>
          some()
            .select(({ o }, fn) => ({ m: fn.max(o.id) }))
            .asValue(),
        'a condition': ({ n }) => n.rank.isNull(),
      }))
        await refuses(() => giving(x, what === 'a condition' ? constant(true) : constant(1)), computes).catch(
          (error: unknown) => {
            throw new Error(what, { cause: error });
          },
        );
    });

    it('looks through what a query is read like a table from', async () => {
      const put = (x: (n: any) => unknown) => (d: any) =>
        d
          .from('kin_notes')
          .select((n: any) => ({ id: n.id, up: n.parent_id, x: n.rank }))
          .unionAll((b: any) => b.from('kin_notes').select((n: any) => ({ id: n.id, up: n.parent_id, x: x(n) })));
      const sources: [string, (d: any) => unknown][] = [
        ['a query', (d) => d.from('kin_notes').select((n: any) => ({ id: n.id, up: n.parent_id, x: sql`random()` }))],
        [
          'one in one',
          (d) =>
            d
              .from({ q: d.from('kin_notes').select((n: any) => ({ id: n.id, up: n.parent_id, x: sql`random()` })) })
              .select(({ q }: any) => ({ id: q.id, up: q.up, x: q.x })),
        ],
        [
          'the second of two put together',
          put(() =>
            db
              .from({ o: 'kin_notes' })
              .select(({ o }, fn) => ({ m: fn.max(o.id) }))
              .asValue(),
          ),
        ],
      ];
      const reading = (build: (d: any) => unknown) =>
        stepping(
          (d) =>
            d
              .from({ t: 'tree' })
              .innerJoin({ q: build(d) }, ({ t, q }: any) => q.up.eq(t.id))
              .select(({ q }: any) => ({ id: q.id, x: q.x })),
          {},
          { x: constant(1) },
        );

      for (const [what, build] of sources)
        await refuses(() => reading(build), computes).catch((error: unknown) => {
          throw new Error(what, { cause: error });
        });
      expect((await reading(put((n) => coalesce(n.rank, n.id))).rows()).length).toBeGreaterThan(5);

      const named = untyped
        .cte('volatile', (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, up: n.parent_id, x: sql`random()` })))
        .cte('passed', (d: any) => d.from('volatile'))
        .recursiveCte('tree', {
          start: (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, x: constant(1) })),
          next: (d: any) =>
            d
              .from({ t: 'tree' })
              .innerJoin({ q: 'passed' }, ({ t, q }: any) => q.up.eq(t.id))
              .select(({ q }: any) => ({ id: q.id, x: q.x })),
        });

      await refuses(() => named.from('tree'), computes);
    });

    it('hands on the depth of another recursion, which maxDepth bounds, and computes none', async () => {
      const root = untyped
        .recursiveCte('far', {
          start: (d: any) =>
            d
              .from('kin_notes')
              .where((n: any) => n.id.eq(1))
              .select((n: any) => ({ id: n.id })),
          next: (d: any) =>
            d
              .from({ f: 'far' })
              .innerJoin({ n: 'kin_notes' }, ({ f, n }: any) => n.parent_id.eq(f.id))
              .select(({ n }: any) => ({ id: n.id })),
          maxDepth: 5,
        })
        .cte('passed', (d: any) => d.from('far'))
        .cte('raised', (d: any) => d.from('far').select((f: any) => ({ id: f.id, depth: sql`${f.depth} + 1` })));
      const reading = (of: string) =>
        root
          .recursiveCte('tree', {
            start: (d: any) =>
              d
                .from('kin_notes')
                .where((n: any) => n.id.eq(1))
                .select((n: any) => ({ id: n.id, x: constant(0) })),
            next: (d: any) =>
              d
                .from({ t: 'tree' })
                .innerJoin({ n: 'kin_notes' }, ({ t, n }: any) => n.parent_id.eq(t.id))
                .innerJoin({ o: of }, ({ n, o }: any) => o.id.eq(n.id))
                .select(({ n, o }: any) => ({ id: n.id, x: o.depth })),
          })
          .from('tree')
          .orderBy((t: any) => t.id);

      for (const of of ['far', 'passed'])
        expect(await reading(of).rows(), of).toEqual([
          { id: 1, x: 0 },
          { id: 2, x: 1 },
          { id: 3, x: 1 },
          { id: 4, x: 2 },
        ]);
      await refuses(() => reading('raised'), computes);
    });

    it('looks into the next step of another recursion that it hands on from', async () => {
      const root = untyped.recursiveCte('far', {
        start: (d: any) =>
          d
            .from('kin_notes')
            .where((n: any) => n.id.eq(1))
            .select((n: any) => ({ id: n.id, x: constant('a') })),
        next: (d: any) =>
          d
            .from({ f: 'far' })
            .innerJoin({ n: 'kin_notes' }, ({ f, n }: any) => n.parent_id.eq(f.id))
            .select(({ f, n }: any) => ({ id: n.id, x: sql`concat(${f.x}, 'a')` })),
        maxDepth: 5,
      });
      const tree = root.recursiveCte('tree', {
        start: (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, x: constant('a') })),
        next: (d: any) =>
          d
            .from({ t: 'tree' })
            .innerJoin({ o: 'far' }, ({ t, o }: any) => o.id.eq(t.id))
            .select(({ t, o }: any) => ({ id: t.id, x: o.x })),
      });

      await refuses(() => tree.from('tree'), computes);
    });

    it('follows what another recursion hands on from one of its columns to the next', async () => {
      const root = untyped.recursiveCte('far', {
        start: (d: any) =>
          d.from('kin_notes').select((n: any) => ({
            id: n.id,
            a: constant('a'),
            b: constant('b'),
            c: sql`concat('c', '')`,
            e: constant('e'),
            f: constant('f'),
          })),
        next: (d: any) =>
          d
            .from({ s: 'far' })
            .innerJoin({ n: 'kin_notes' }, ({ s, n }: any) => n.parent_id.eq(s.id))
            .select(({ s, n }: any) => ({ id: n.id, a: s.b, b: s.c, c: s.c, e: s.f, f: s.e })),
      });
      const reading = (column: string) =>
        root
          .recursiveCte('tree', {
            start: (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, x: constant('x') })),
            next: (d: any) =>
              d
                .from({ t: 'tree' })
                .innerJoin({ o: 'far' }, ({ t, o }: any) => o.id.eq(t.id))
                .select(({ t, o }: any) => ({ id: t.id, x: o[column] })),
          })
          .from('tree');

      for (const column of ['a', 'b', 'c', 'a']) await refuses(() => reading(column), computes);
      expect((await reading('e').rows()).length).toBeGreaterThan(0);
    });

    it('takes a column, a constant() and coalesce() of these', async () => {
      const rows = await giving(({ t, n }) => coalesce(n.rank, coalesce(t.x, 9)), constant(3))
        .where((t: any) => t.id.eq(4))
        .orderBy((t: any) => t.x)
        .rows();

      expect(rows).toEqual([
        { id: 4, x: 2 },
        { id: 4, x: 3 },
      ]);
    });
  });

  it('computes with maxDepth, and a path grows beyond the first one', async () => {
    const rows = await db
      .recursiveCte('tree', {
        start: (db) =>
          db
            .from('kin_notes')
            .where((n) => n.id.eq(1))
            .select((n) => ({ id: n.id, path: coalesce(n.body, '') })),
        next: (db) =>
          db
            .from({ t: 'tree' })
            .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
            .select(({ t, n }) => ({ id: n.id, path: sql<string>`concat(${t.path}, '/', ${n.body})` })),
        maxDepth: 20,
      })
      .from('tree')
      .orderBy((t) => t.path)
      .rows();

    expect(rows).toEqual([
      { id: 1, path: 'a', depth: 0 },
      { id: 2, path: 'a/b', depth: 1 },
      { id: 4, path: 'a/b/d', depth: 2 },
      { id: 3, path: 'a/c', depth: 1 },
    ]);
  });

  it('takes any condition in next, SQL and queries among them', async () => {
    const rows = await stepping((d) =>
      joined(d)
        .where(({ n }: any) => sql<boolean>`${n.body} <> 'c'`)
        .where(({ n }: any) =>
          exists(
            db
              .from({ o: 'kin_groups' })
              .where(({ o }) => o.id.eq(n.group_id))
              .select(({ o }) => ({ id: o.id })),
          ),
        )
        .where(({ n }: any) => n.id.in(d.from({ m: 'kin_notes' }).select(({ m }: any) => ({ id: m.id }))))
        .select(({ n }: any) => ({ id: n.id })),
    )
      .orderBy((t: any) => t.id)
      .rows();

    expect(rows).toEqual([1, 2, 3, 4, 5].map((id) => ({ id })));
  });

  it('keeps the rows of a left join in next that find nothing', async () => {
    const rows = await untyped
      .recursiveCte('tree', {
        start: (d: any) =>
          d
            .from('kin_notes')
            .where((n: any) => n.id.eq(1))
            .select((n: any) => ({ id: n.id, rank: n.rank, name: constant('root') })),
        next: (d: any) =>
          joined(d)
            .leftJoin({ u: 'twin_users' }, ({ n, u }: any) => u.id.eq(n.user_id))
            .select(({ n, u }: any) => ({ id: n.id, rank: n.rank, name: u.name })),
      })
      .from('tree')
      .orderBy((t: any) => t.id)
      .rows();

    expect(rows).toEqual([
      { id: 1, rank: 2, name: 'root' },
      { id: 2, rank: null, name: 'ada' },
      { id: 3, rank: 1, name: 'bob' },
      { id: 4, rank: 2, name: null },
    ]);
  });

  describe('refuses in next', () => {
    const says = 'next of recursiveCte("tree") ';

    it('what would be that of one step', async () => {
      const step = (d: any) => joined(d).select(({ n }: any) => ({ id: n.id }));

      for (const [what, next] of Object.entries<(d: any) => unknown>({
        'distinct()': (d) => step(d).distinct(),
        'groupBy()': (d) =>
          joined(d)
            .groupBy(({ n }: any) => n.id)
            .select(({ n }: any) => ({ id: n.id })),
        'having()': (d) =>
          joined(d)
            .having((_: unknown, fn: any) => fn.count().gt(1))
            .select(({ n }: any) => ({ id: n.id })),
        'orderBy()': (d) =>
          joined(d)
            .orderBy(({ n }: any) => n.id)
            .select(({ n }: any) => ({ id: n.id })),
        'limit()': (d) => step(d).limit(1),
        'offset()': (d) => step(d).offset(1),
        'an aggregate': (d) => joined(d).select(({ n }: any, fn: any) => ({ id: fn.max(n.id) })),
      }))
        await refuses(() => stepping(next), `${says}has ${what}, which would be that of one step and not of the whole`);
      await refuses(
        () => stepping((d) => step(d).forUpdate()),
        `${says}has a lock, which is refused over a query with a name and in it: lock the rows with a query of their own, by their keys, after reading "tree".`,
      );
      await refuses(
        () => stepping((d) => step(d).union(() => step(d))),
        `${says}puts queries together, which not every database takes there`,
      );
    });

    it('its own rows twice, not at all, or where a join may have none', async () => {
      await refuses(
        () => stepping((d) => d.from('kin_notes').select((n: any) => ({ id: n.id }))),
        `${says}reads "tree" in neither its from() nor a join`,
      );
      await refuses(
        () =>
          stepping((d) =>
            joined(d)
              .innerJoin({ o: 'tree' }, ({ o, n }: any) => o.id.eq(n.id))
              .select(({ n }: any) => ({ id: n.id })),
          ),
        `${says}reads "tree" more than once`,
      );
      const optional = `${says}reads "tree" on the side of an outer join that may have no row`;
      const notes = (d: any) => d.from({ n: 'kin_notes' });
      const on = ({ t, n }: any) => n.parent_id.eq(t.id);
      const id = ({ n }: any) => ({ id: n.id });

      await refuses(() => stepping((d) => notes(d).leftJoin({ t: 'tree' }, on).select(id)), optional);
    });

    it('a rightJoin() or a fullJoin(), wherever it stands among the joins of next', async () => {
      const right = `${says}has rightJoin(), which not every database takes in a recursion: write the tables the other way round, with leftJoin().`;
      const full = `${says}has fullJoin(), which not every database takes in a recursion: join with leftJoin() or innerJoin().`;
      const notes = (d: any) => d.from({ n: 'kin_notes' });
      const on = ({ t, n }: any) => n.parent_id.eq(t.id);
      const other = ({ o, n }: any) => o.id.eq(n.id);
      const id = ({ n }: any) => ({ id: n.id });

      await refuses(() => stepping((d) => notes(d).rightJoin({ t: 'tree' }, on).select(id)), right);
      await refuses(() => stepping((d) => d.from({ t: 'tree' }).rightJoin({ n: 'kin_notes' }, on).select(id)), right);
      await refuses(
        () => stepping((d) => notes(d).innerJoin({ t: 'tree' }, on).rightJoin({ o: 'kin_notes' }, other).select(id)),
        right,
      );
      await refuses(() => stepping((d) => notes(d).fullJoin({ t: 'tree' }, on).select(id)), full);
      await refuses(
        () => stepping((d) => notes(d).innerJoin({ t: 'tree' }, on).fullJoin({ o: 'kin_notes' }, other).select(id)),
        full,
      );
    });

    it('its own rows inside another query, or outside of it', async () => {
      const inside = `"o" reads the rows of "tree" as next of recursiveCte() gets them, and stands inside another query of next, or outside of it`;
      const of = (d: any) => d.from({ o: 'tree' }).select(({ o }: any) => ({ id: o.id }));
      const id = ({ n }: any) => ({ id: n.id });

      await refuses(
        () =>
          stepping((d) =>
            joined(d)
              .where(({ n }: any) => n.id.in(of(d)))
              .select(id),
          ),
        inside,
      );
      await refuses(
        () =>
          stepping((d) =>
            joined(d)
              .where(({ n }: any) =>
                exists(
                  d
                    .from({ o: 'tree' })
                    .where(({ o }: any) => o.id.eq(n.id))
                    .select(({ o }: any) => ({ id: o.id })),
                ),
              )
              .select(id),
          ),
        inside,
      );
      await refuses(
        () =>
          stepping((d) =>
            joined(d)
              .innerJoin({ q: of(d) }, ({ q, n }: any) => q.id.eq(n.id))
              .select(id),
          ),
        inside,
      );
      await refuses(
        () =>
          stepping((d) =>
            joined(d)
              .innerJoin({ q: d.cte('c', of).from('c') }, ({ q, n }: any) => q.id.eq(n.id))
              .select(id),
          ),
        inside,
      );
      let kept: any;

      stepping((d) => ((kept = d), joined(d).select(id)));
      await refuses(() => of(kept), inside);
    });

    it('nothing of a query with a computed column that it joins, on either side of a join', async () => {
      const marked = (d: any) => d.from('kin_notes').select((n: any) => ({ id: n.id, up: n.parent_id, x: constant(1) }));
      const reading = (next: (d: any) => unknown) =>
        stepping(next, {}, { x: constant(1) })
          .orderBy((t: any) => t.id)
          .select((t: any) => ({ id: t.id }));
      const all = [1, 2, 3, 4, 5].map((id) => ({ id }));

      expect(
        await reading((d) =>
          d
            .from({ t: 'tree' })
            .innerJoin({ q: marked(d) }, ({ t, q }: any) => q.up.eq(t.id))
            .select(({ q }: any) => ({ id: q.id, x: q.x })),
        ).rows(),
      ).toEqual(all);
      expect(
        await reading((d) =>
          d
            .from({ t: 'tree' })
            .innerJoin({ n: 'kin_notes' }, ({ t, n }: any) => n.parent_id.eq(t.id))
            .leftJoin({ q: marked(d) }, ({ n, q }: any) => q.id.eq(n.id))
            .select(({ n, q }: any) => ({ id: n.id, x: q.x })),
        ).rows(),
      ).toEqual(all);
    });

    it('a lock in start', async () => {
      await refuses(
        () =>
          untyped
            .recursiveCte('tree', {
              start: (d: any) =>
                d
                  .from('kin_notes')
                  .select((n: any) => ({ id: n.id }))
                  .forUpdate(),
              next: (d: any) => joined(d).select(({ n }: any) => ({ id: n.id })),
            })
            .from('tree'),
        'forUpdate() stands in a query that is a part of another one',
      );
    });

    it('other names than those of start', async () => {
      await refuses(
        () => stepping((d) => joined(d).select(({ n }: any) => ({ id: n.id, more: n.rank }))),
        `${says}selects "more" beside what start does: both give the same names.`,
      );
      await refuses(
        () => stepping((d) => joined(d).select(({ n }: any) => ({ Id: n.id }))),
        `${says}selects no "id", and "Id" beside what start does: both give the same names.`,
      );
      await refuses(
        () => stepping((d) => joined(d).select(({ n }: any) => ({ id: n.id, ID: n.id })), {}, { ID: constant(1) } as never),
        'selects "id" and "ID", which a database',
      );
    });
  });

  it('takes nothing but start, next and maxDepth', () => {
    const start = (d: any) => d.from('kin_notes');
    const takes = 'recursiveCte("tree", …) takes { start: (db) => query, next: (db) => query }, and maxDepth beside them';

    for (const given of [
      undefined,
      null,
      start,
      [start, start],
      new Map(),
      { start, next: start, maxdepth: 3 },
      { start, next: start, [Symbol('x')]: 1 },
    ])
      expect(() => untyped.recursiveCte('tree', given)).toThrow(takes);
    expect(() => untyped.recursiveCte('tree', { start })).toThrow(
      'recursiveCte("tree", …) takes a function for next that gives a query.',
    );
    expect(() => untyped.recursiveCte('tree', { start: 1, next: start })).toThrow('takes a function for start');
    expect(() => untyped.recursiveCte('tree', { start: () => 1, next: start })).toThrow(
      'The function of start of recursiveCte("tree", …) gives the first rows: it returned number.',
    );
  });

  it('start cannot read the recursion', async () => {
    await refuses(
      () =>
        untyped
          .recursiveCte('tree', {
            start: (d: any) => d.from('tree'),
            next: (d: any) => joined(d).select(({ n }: any) => ({ id: n.id })),
          })
          .from('tree'),
      'There is no table "tree" in the schema',
    );
  });

  describe('a secret', () => {
    const never = (label: string) => `[marmeon:D9] ${label}, and recursiveCte() compares every column with the rows before.`;
    const users = (d: any) => d.from({ t: 'tree' }).innerJoin({ u: 'twin_users' }, ({ t, u }: any) => u.id.eq(t.id));
    const over = (x: (u: any) => unknown, next: (sources: any) => unknown = ({ t }) => t.x) =>
      untyped
        .recursiveCte('tree', {
          start: (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id, x: x(u) })),
          next: (d: any) => users(d).select((sources: any) => ({ id: sources.u.id, x: next(sources) })),
        })
        .from('tree');

    it('is in no column, neither of start nor of next', async () => {
      await refuses(() => over((u) => u.token), never('twin_users.token is a secret column'));
      await refuses(() => over((u) => u.token.reveal()), never('twin_users.token is asked for with reveal()'));
      await refuses(
        () => over((u) => u.token.equalsHash('a'.repeat(32))),
        never('twin_users.token is asked for with equalsHash()'),
      );
      await refuses(() => over((u) => coalesce(u.token.reveal(), '')), never('twin_users.token is asked for with reveal()'));
      await refuses(
        () =>
          over(
            () => constant('x'),
            ({ u }) => u.token.reveal(),
          ),
        never('twin_users.token is asked for with reveal()'),
      );
      await refuses(
        () =>
          over(
            () => constant('x'),
            ({ u }) => sql`${u.token.reveal()}`,
          ),
        /computes "x"/,
      );
      await refuses(
        () =>
          untyped
            .recursiveCte('tree', {
              start: (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id, x: constant('x') })),
              next: (d: any) => users(d).select(({ u }: any) => ({ id: u.id, x: sql`${u.token.reveal()}` })),
              maxDepth: 2,
            })
            .from('tree'),
        never('twin_users.token is asked for with reveal()'),
      );
      await refuses(
        () =>
          over(() =>
            db
              .from({ o: 'twin_users' })
              .select(({ o }) => ({ x: o.token.reveal() }))
              .limit(1)
              .asValue(),
          ),
        never('twin_users.token is asked for with reveal()'),
      );
      const kept = untyped
        .cte('kept', (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id, x: u.token.reveal() })))
        .recursiveCte('tree', {
          start: (d: any) => d.from('kept').select((k: any) => ({ id: k.id })),
          next: (d: any) => d.from('tree').select((t: any) => ({ id: t.id })),
        });

      // It gives the secret to whoever asks, and the recursion does not ask.
      await refuses(
        () =>
          kept
            .from({ t: 'tree' })
            .select((_: unknown, fn: any) => ({ n: fn.count() }))
            .distinct(),
        'rows that a reveal() chose',
      );
      expect((await kept.from('tree').rows()).length).toBe(5);
      for (const x of [(k: any) => k.x, (k: any) => k.x.reveal()])
        await refuses(
          () =>
            kept
              .recursiveCte('more', {
                start: (d: any) => d.from('kept').select((k: any) => ({ id: k.id, x: x(k) })),
                next: (d: any) => d.from('more').select((m: any) => ({ id: m.id, x: m.x })),
              })
              .from('more'),
          /^\[marmeon:D9\] kept\.x is .*, and recursiveCte\(\) compares every column with the rows before/,
        );
    });

    it('may choose rows, and then decides what is computed over them', async () => {
      const chosen = (start: (u: any) => any, next: (s: any) => any) =>
        untyped
          .recursiveCte('tree', {
            start: (d: any) =>
              d
                .from('twin_users')
                .where(start)
                .select((u: any) => ({ id: u.id })),
            next: (d: any) =>
              users(d)
                .where(next)
                .select(({ u }: any) => ({ id: u.id })),
          })
          .from({ t: 'tree' });
      const asks = (u: any) => u.token.reveal().contains('b');
      const plain = (u: any) => u.id.gt(0);

      for (const query of [chosen(asks, ({ u }) => plain(u)), chosen(plain, ({ u }) => asks(u))]) {
        const counting = query.select((_: unknown, fn: any) => ({ n: fn.count() }));

        expect((await query.select(({ t }: any) => ({ id: t.id })).rows()).length).toBeGreaterThan(0);
        await refuses(() => counting.distinct(), 'distinct() compares an aggregate of rows that a reveal() chose');
        await refuses(() => db.from({ q: counting }).select(({ q }: any) => ({ n: q.n })), 'q.n is a secret column');
      }

      // An aggregate in start over rows it chose, and an outer join in next beside such rows.
      const decided =
        'recursiveCte() compares every column with the rows before, and one of these holds an aggregate of rows that a reveal() chose';

      await refuses(
        () =>
          untyped
            .recursiveCte('tree', {
              start: (d: any) =>
                d
                  .from({ u: 'twin_users' })
                  .where(({ u }: any) => asks(u))
                  .select((_: unknown, fn: any) => ({ id: fn.count() })),
              next: (d: any) => users(d).select(({ u }: any) => ({ id: u.id })),
            })
            .from('tree'),
        decided,
      );
      for (const where of ['start', 'next'])
        await refuses(
          () =>
            untyped
              .recursiveCte('tree', {
                start: (d: any) =>
                  d
                    .from('twin_users')
                    .where(where === 'start' ? asks : plain)
                    .select((u: any) => ({ id: u.id, n: u.age })),
                next: (d: any) =>
                  users(d)
                    .leftJoin({ p: 'twin_posts' }, ({ p, u }: any) => p.user_id.eq(u.id))
                    .where(({ u }: any) => (where === 'next' ? asks(u) : plain(u)))
                    .select(({ u, p }: any) => ({ id: u.id, n: p.views })),
              })
              .from('tree'),
          decided,
        );
    });
  });

  it('reads as a page, by cursor and one by one', async () => {
    const tree = below(1)
      .from('tree')
      .orderBy((t) => t.id);

    expect(await paginate(db as never, tree, { perPage: 3, page: 2 })).toMatchObject({ data: [{ id: 4 }], meta: { total: 4 } });
    const encrypter = testEncrypter();
    const page = await cursorPaginate(tree, { column: 'id', perPage: 3, encrypter });

    expect(page.data.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(
      (await cursorPaginate(tree, { column: 'id', perPage: 3, encrypter, cursor: page.meta.nextCursor! })).data.map(
        ({ id }) => id,
      ),
    ).toEqual([4]);
    if (driver === 'pgsql') return;
    const ids = [];

    for await (const { id } of tree.stream()) ids.push(id);
    expect(ids).toEqual([1, 2, 3, 4]);
  });

  it('takes no cursor over what next alone computes with SQL', async () => {
    const tree = stepping(
      (d) => joined(d).select(({ t, n }: any) => ({ id: n.id, x: sql`concat(${t.x}, 'a')` })),
      { maxDepth: 2 },
      { x: constant('a') },
    ).orderBy((t: any) => t.id);

    log.length = 0;
    await expect(
      cursorPaginate(tree as never, { column: 'x' as never, key: 'id' as never, perPage: 2, encrypter: testEncrypter() }),
    ).rejects.toThrow('cursorPaginate() cannot order by "x": SQL of your own has a part in it');
    expect(log).toEqual([]);
  });

  it('takes no cursor over what SQL gave to another column, however many steps ago', async () => {
    const tree = stepping(
      (d) =>
        joined(d).select(({ t, n }: any) => ({
          id: n.id,
          a: t.b,
          b: t.c,
          c: t.c,
          e: t.f,
          f: coalesce(t.e, t.c),
          plain: t.other,
          other: t.plain,
        })),
      { maxDepth: 3 },
      {
        a: constant('a'),
        b: constant('b'),
        c: sql`concat('c', '')`,
        e: constant('e'),
        f: constant('f'),
        plain: constant('p'),
        other: constant('o'),
      },
    ).orderBy((t: any) => t.id);
    const by = (column: string) =>
      cursorPaginate(tree as never, { column: column as never, key: 'id' as never, perPage: 2, encrypter: testEncrypter() });

    log.length = 0;
    for (const column of ['a', 'e', 'f', 'b', 'c'])
      await expect(by(column), column).rejects.toThrow(
        `cursorPaginate() cannot order by "${column}": SQL of your own has a part in it`,
      );
    expect(log).toEqual([]);
    await expect(by('plain')).resolves.toMatchObject({ data: { length: 2 } });
  });

  it('takes no cursor over what SQL gave through a query inside next, whichever column is asked first', async () => {
    for (const asked of [
      ['a', 'b', 'c'],
      ['c', 'b', 'a'],
      ['b', 'a', 'c'],
    ]) {
      const tree = stepping(
        (d) =>
          joined(d).select(({ t, n }: any) => ({
            id: n.id,
            a: untyped
              .from({
                z: untyped
                  .from('kin_notes')
                  .where((o: any) => o.id.eq(1))
                  .select(() => ({ v: t.b })),
              })
              .select(({ z }: any) => ({ v: z.v }))
              .limit(1)
              .asValue(),
            b: t.c,
            c: t.c,
          })),
        { maxDepth: 3 },
        { a: constant('a'), b: constant('b'), c: sql`concat('c', '')` },
      ).orderBy((t: any) => t.id);

      for (const column of asked)
        await expect(
          cursorPaginate(tree as never, {
            column: column as never,
            key: 'id' as never,
            perPage: 2,
            encrypter: testEncrypter(),
          }),
          `${column} of ${asked.join()}`,
        ).rejects.toThrow(`cursorPaginate() cannot order by "${column}": SQL of your own has a part in it`);
    }
  });

  it('asks each column of a chain of recursions once', () => {
    let of: Source = source('kin_notes', 'n', true);

    // Each one asks twice for both columns of the one before: without an answer that stays, 40 of them never come to an end.
    for (let index = 0; index < 40; index++) {
      const from = of;
      const either = () =>
        select({
          from,
          columns: [
            output('a', nodeOfCoalesce(column(from, 'a'), column(from, 'b'))),
            output('b', nodeOfCoalesce(column(from, 'b'), column(from, 'a'))),
          ],
        });

      of = cteSource(cteNode(`r${index}`, either(), { self: selfNode(`r${index}`), next: either(), maxDepth: undefined }), 'i');
    }

    expect(handsOn(column(of, 'a'))).toBe(true);
    expect(() => checkSeekable('a', column(of, 'a'), { class: 'integer' } as ColumnType, 'a')).not.toThrow();
  });

  it('pages by cursor over a column that can be NULL only in next, and leaves no row out', async () => {
    const tree = untyped
      .recursiveCte('tree', {
        start: (d: any) =>
          d
            .from('kin_notes')
            .where((n: any) => n.id.eq(1))
            .select((n: any) => ({ id: n.id, x: n.id })),
        next: (d: any) => joined(d).select(({ n }: any) => ({ id: n.id, x: n.rank })),
      })
      .from('tree');
    const encrypter = testEncrypter();

    for (const direction of ['asc', 'desc'] as const) {
      const ids: unknown[] = [];
      let cursor: string | undefined;

      do {
        const page: any = await cursorPaginate(tree.orderBy((t: any) => t.x, direction) as never, {
          column: 'x' as never,
          key: 'id' as never,
          direction,
          perPage: 1,
          encrypter,
          ...(cursor && { cursor }),
        });

        ids.push(...page.data.map((row: any) => row.id));
        cursor = page.meta.nextCursor ?? undefined;
      } while (cursor && ids.length < 9);

      expect(ids.toSorted(), direction).toEqual([1, 2, 3, 4]);
    }
  });

  it('takes all() of its rows and of the table, and leaves relations outside', async () => {
    const rows = await untyped
      .recursiveCte('tree', {
        start: (d: any) => d.from('kin_notes').where((n: any) => n.id.eq(2)),
        next: (d: any) => joined(d).select(({ n }: any) => all(n)),
      })
      .from({ t: 'tree' })
      .orderBy(({ t }: any) => t.id)
      .select(({ t }: any) => all(t, { except: ['group_id', 'user_id'] as never }))
      .rows();

    expect(rows).toEqual([
      { id: 2, parent_id: 1, body: 'b', rank: null, done: false },
      { id: 4, parent_id: 2, body: 'd', rank: 2, done: true },
    ]);
    await refuses(
      () =>
        stepping(
          (d) => joined(d).select(({ n }: any) => ({ id: n.id, x: related(n, 'replies' as never) })),
          { maxDepth: 2 },
          { x: constant(1) },
        ),
      '"x" of recursiveCte("tree") holds the rows of a relation (related("replies")), which a recursion cannot give',
    );
  });

  it('two columns that are only NULL in start, handed on crosswise, both get what next gives', async () => {
    expect(
      await db
        .recursiveCte('tree', {
          start: (db) =>
            db
              .from('kin_notes')
              .where((n) => n.id.eq(1))
              .select((n) => ({ id: n.id, parent: constant(null), grand: constant(null) })),
          next: (db) =>
            db
              .from({ t: 'tree' })
              .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
              .select(({ t, n }) => ({ id: n.id, parent: t.id, grand: t.parent })),
        })
        .from('tree')
        .orderBy((t) => t.id)
        .rows(),
    ).toEqual([
      { id: 1, parent: null, grand: null },
      { id: 2, parent: 1, grand: null },
      { id: 3, parent: 1, grand: null },
      { id: 4, parent: 2, grand: 1 },
    ]);
  });

  it('a constant that only says NULL, in start or in both', async () => {
    const up = (x: (s: any) => unknown) =>
      stepping((d) => joined(d).select((s: any) => ({ id: s.n.id, x: x(s) })), {}, { x: constant(null) } as Row)
        .orderBy((t: any) => t.id)
        .rows();

    expect((await up(({ t }) => t.id)).filter(({ x }: any) => x !== null)).toEqual([
      { id: 2, x: 1 },
      { id: 3, x: 1 },
      { id: 4, x: 2 },
    ]);
    expect((await up(() => constant(null))).every(({ x }: any) => x === null)).toBe(true);
    await refuses(
      () => stepping((d) => joined(d).select(({ n }: any) => ({ id: n.id, x: sql`1` })), { maxDepth: 1 }, { x: constant(null) }),
      '"x" of recursiveCte("tree") is constant(null) in start and SQL of your own in next, whose type nobody knows',
    );
  });

  it('binds its values in the order of the text', () => {
    const { parameters } = render(
      selecting(
        db
          .cte('a', (db) =>
            db
              .from('kin_notes')
              .where((n) => n.id.gt(11))
              .select((n) => ({ id: n.id, x: coalesce(n.rank, 12) })),
          )
          .recursiveCte('tree', {
            start: (db) =>
              db
                .from('a')
                .where((a) => a.id.gt(21))
                .select((a) => ({ id: a.id, x: coalesce(a.x, 22) })),
            next: (db) =>
              db
                .from({ t: 'tree' })
                .innerJoin({ n: 'kin_notes' }, ({ t, n }) => n.parent_id.eq(t.id))
                .where(({ n }) => n.id.gt(32))
                .select(({ n }) => ({ id: n.id, x: coalesce(n.rank, 31) })),
            maxDepth: 33,
          })
          .from('tree')
          .where((t) => t.id.gt(42))
          .select((t) => ({ x: coalesce(t.x, 41) }))
          .limit(43) as never,
        'test',
      ),
      connections.metadata(),
    );

    expect(parameters).toEqual([12, 11, 22, 21, 31, 32, 33, 41, 42, 43]);
  });
});

describe.each(drivers)('how far a recursion goes, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: QueryRoot<any, any>;
  const raw = (text: string) => kyselySql.raw(text).execute(connections.get() as Kysely<any>);
  const LENGTH = 5000;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    db = databaseOf(connections.get<any>());
    await raw('create table links (id integer primary key, up integer)');
    await raw('create index links_up on links (up)');
    const rows = Array.from({ length: LENGTH }, (_, index) => `(${index + 1}, ${index || 'null'})`);

    await raw(`insert into links values ${rows.join(', ')}`);
    await raw('create table ring (id integer primary key, up integer)');
    // 1 to 4 form a circle, and 5 hangs on it.
    await raw('insert into ring values (1, 4), (2, 1), (3, 2), (4, 3), (5, 2)');
  });
  afterAll(() => close());

  const chain = (table: string, options: object = {}) =>
    (db as any).recursiveCte('chain', {
      start: (d: any) =>
        d
          .from(table)
          .where((l: any) => l.id.eq(1))
          .select((l: any) => ({ id: l.id })),
      next: (d: any) =>
        d
          .from({ c: 'chain' })
          .innerJoin({ l: table }, ({ c, l }: any) => l.up.eq(c.id))
          .select(({ l }: any) => ({ id: l.id })),
      ...options,
    });
  const counted = (root: any) =>
    root.from({ c: 'chain' }).select(({ c }: any, fn: any) => ({ n: fn.count(), last: fn.max(c.id) }));
  const whole = [{ n: LENGTH, last: LENGTH }];

  it('to the end of a chain, in every statement that can hold one', async () => {
    const setting = async () =>
      driver === 'mysql' ? (await db.rows(sql<{ n: number }>`select @@cte_max_recursion_depth as n`))[0]!.n : 1000;

    await connections
      .get<any>()
      .connection()
      .execute(async (one) => {
        const on = databaseOf(one as never) as any;
        const mine = () =>
          on.recursiveCte('chain', {
            start: (d: any) =>
              d
                .from('links')
                .where((l: any) => l.id.eq(1))
                .select((l: any) => ({ id: l.id })),
            next: (d: any) =>
              d
                .from({ c: 'chain' })
                .innerJoin({ l: 'links' }, ({ c, l }: any) => l.up.eq(c.id))
                .select(({ l }: any) => ({ id: l.id })),
          });
        const kept = async () =>
          driver === 'mysql' && expect(await on.rows(sql`select @@session.cte_max_recursion_depth as n`)).toEqual([{ n: 1000 }]);

        expect(await counted(mine()).rows()).toEqual(whole);
        await kept();
        if (driver !== 'pgsql') {
          let last: unknown;

          for await (const row of mine()
            .from('chain')
            .orderBy((c: any) => c.id)
            .stream())
            last = row.id;
          expect(last).toBe(LENGTH);
          await kept();
        }

        // One the database does not take at all.
        const failing = mine()
          .from('chain')
          .select((c: any) => ({ x: sql`${c.id} / 0`, y: sql`no_such_function(${c.id})` }));

        await expect(failing.rows()).rejects.toThrow();
        if (driver !== 'pgsql') await kept();
        // And one that fails while the steps run: the first row is small enough, the second is not. SQLite takes it for a float.
        if (driver !== 'sqlite') {
          await expect(
            on
              .recursiveCte('over', {
                start: (d: any) =>
                  d
                    .from('links')
                    .where((l: any) => l.id.eq(1))
                    .select((l: any) => ({ id: l.id })),
                next: (d: any) =>
                  d
                    .from({ c: 'over' })
                    .innerJoin({ l: 'links' }, ({ c, l }: any) => l.up.eq(c.id))
                    .where(({ c }: any) => sql`${c.id} * 9223372036854775807 > 0`)
                    .select(({ l }: any) => ({ id: l.id })),
              })
              .from('over')
              .rows(),
          ).rejects.toThrow(/out of range/i);
          await kept();
        }
      });
    expect(await setting()).toBe(1000);

    const ids = () =>
      chain('links')
        .from('chain')
        .select((c: any) => ({ id: c.id }));
    const count = async (query: any) => (await query.select((_: unknown, fn: any) => ({ n: fn.count() })).rows())[0].n;

    expect(await count(db.from({ l: 'links' }).where(({ l }: any) => l.id.in(ids())))).toBe(LENGTH);
    expect(await count(db.from({ q: ids().unionAll((d: any) => d.from('ring').select((r: any) => ({ id: r.id }))) }))).toBe(
      LENGTH + 5,
    );
    expect(
      (
        await ids()
          .union((d: any) => d.from('ring').select((r: any) => ({ id: r.id })))
          .rows()
      ).length,
    ).toBe(LENGTH);
    expect(await db.rows(sql<any>`select count(*) as n from ${ids()} as q`)).toEqual([{ n: LENGTH }]);
    expect(
      await paginate(
        db,
        ids().orderBy((c: any) => c.id),
        { page: 500, perPage: 10 },
      ),
    ).toMatchObject({
      data: { length: 10 },
      meta: { total: LENGTH },
    });
    await connections
      .transaction(async (trx) => {
        const on = databaseOf(trx as never) as any;

        expect(
          await on
            .update('links')
            .set({ up: null })
            .where((l: any) => l.id.in(ids()))
            .run(),
        ).toBe(LENGTH);
        throw new Error('back');
      })
      .catch((error: Error) => expect(error.message).toBe('back'));
    await connections
      .transaction(async (trx) => {
        const on = databaseOf(trx as never) as any;

        expect(
          await on
            .deleteFrom('links')
            .where((l: any) => l.id.in(ids()))
            .run(),
        ).toBe(LENGTH);
        await on.insertInto('ring').values({ id: 9, up: null }).run();
        throw new Error('back');
      })
      .catch((error: Error) => expect(error.message).toBe('back'));
    await connections
      .transaction(async (trx) => {
        const on = databaseOf(trx as never) as any;
        const most = () =>
          chain('links')
            .from({ c: 'chain' })
            .select(({ c }: any, fn: any) => ({ m: fn.max(c.id) }))
            .asValue();

        await on.insertInto('ring').values({ id: 9, up: most() }).run();
        await on
          .update('ring')
          .set({ up: null })
          .where((r: any) => r.id.eq(9))
          .run();
        await on
          .insertInto('ring')
          .values({ id: 9, up: 1 })
          .onConflict((r: any) => r.id)
          .doUpdate(() => ({ up: most() }))
          .run();
        expect(
          await on
            .from('ring')
            .where((r: any) => r.id.eq(9))
            .rows(),
        ).toEqual([{ id: 9, up: LENGTH }]);
        throw new Error('back');
      })
      .catch((error: Error) => expect(error.message).toBe('back'));
  }, 60_000);

  it('once around a circle', async () => {
    expect(
      (
        await chain('ring')
          .from('chain')
          .orderBy((c: any) => c.id)
          .rows()
      ).map(({ id }: any) => id),
    ).toEqual([1, 2, 3, 4, 5]);
    const rows = await chain('ring', { maxDepth: 4 })
      .from('chain')
      .orderBy((c: any) => c.depth)
      .orderBy((c: any) => c.id)
      .rows();

    // The depth makes a row a new one, so 1 is there again after four steps.
    expect(rows).toEqual([
      { id: 1, depth: 0 },
      { id: 2, depth: 1 },
      { id: 3, depth: 2 },
      { id: 5, depth: 2 },
      { id: 4, depth: 3 },
      { id: 1, depth: 4 },
    ]);
  });
});

describe.each(drivers)('what a column of a recursion holds, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  const db = readsOn<WrittenTables>(() => connections.get());
  const untyped = db as any;

  beforeAll(async () => {
    ({ connections, close } = await written(driver, 'recursion-kinds'));
    const add = (table: string, rows: object[]) => connections.get<any>().insertInto(table).values(rows).execute();

    await add('written', [
      {
        id: 1,
        name: 'ab',
        note: 'short',
        views: 1,
        big: 7,
        ratio: 0.1,
        price: '1.50',
        wide: '1.2345',
        whole: '12',
        active: true,
        seen_at: new Date('2026-10-01T12:00:00.123Z'),
        born_on: '2000-02-29',
        ref: '019a0000-0000-7000-8000-00000000000b',
      },
      {
        id: 2,
        name: 'cd',
        note: 'x'.repeat(250),
        views: 2_000_000_000,
        big: 9_007_199_254_740_991,
        ratio: -2,
        price: '-99999999.99',
        wide: '1234567890.1234',
        whole: '-999999999999999',
        active: false,
        seen_at: new Date('1999-12-31T23:59:59.999Z'),
        born_on: '1999-12-31',
        ref: '019a0000-0000-7000-8000-00000000000c',
      },
    ]);
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });
  const refuses = (query: () => unknown, message: string | RegExp) => refusedWith(log, query, message);

  /** Row 1 in start, row 2 in next: two columns under one name. */
  const pair = (start: (w: any) => unknown, next: (w: any, t: any) => unknown, options: object = {}) =>
    untyped
      .recursiveCte('pair', {
        start: (d: any) =>
          d
            .from('written')
            .where((w: any) => w.id.eq(1))
            .select((w: any) => ({ id: w.id, x: start(w) })),
        next: (d: any) =>
          d
            .from({ t: 'pair' })
            .innerJoin({ w: 'written' }, ({ t, w }: any) => w.id.gt(t.id))
            .select(({ w, t }: any) => ({ id: w.id, x: next(w, t) })),
        ...options,
      })
      .from('pair')
      .orderBy((p: any) => p.id);
  const values = async (...given: Parameters<typeof pair>) => (await pair(...given).rows()).map(({ x }: any) => x);

  it.each<[string, (w: any) => unknown, (w: any) => unknown, unknown[]]>([
    ['whole numbers of two sizes', (w) => w.views, (w) => w.big, [1, 9_007_199_254_740_991]],
    ['the other way round', (w) => w.big, (w) => w.views, [7, 2_000_000_000]],
    ['a constant beside a column', () => constant(5), (w) => w.big, [5, 9_007_199_254_740_991]],
    ['whole and floating', (w) => w.views, (w) => w.ratio, [1, -2]],
    ['floating and whole', (w) => w.ratio, (w) => w.views, [0.1, 2_000_000_000]],
    ['decimals of two scales', (w) => w.price, (w) => w.wide, ['1.5000', '1234567890.1234']],
    ['the finer first', (w) => w.wide, (w) => w.price, ['1.2345', '-99999999.9900']],
    ['decimals without a fraction', (w) => w.whole, (w) => w.whole, ['12', '-999999999999999']],
    ['short and long text', (w) => w.name, (w) => w.note, ['ab', 'x'.repeat(250)]],
    ['a constant and longer text', () => constant('a'), (w) => w.note, ['a', 'x'.repeat(250)]],
    ['true and false', (w) => w.active, (w) => w.active, [true, false]],
    ['a constant beside a truth value', () => constant(false), (w) => w.active, [false, false]],
    ['times', (w) => w.seen_at, (w) => w.seen_at, ['2026-10-01T12:00:00.123Z', '1999-12-31T23:59:59.999Z']],
    [
      'a Date beside a time',
      () => constant(new Date('2026-01-01T00:00:00.001Z')),
      (w) => w.seen_at,
      ['2026-01-01T00:00:00.001Z', '1999-12-31T23:59:59.999Z'],
    ],
    ['dates', (w) => w.born_on, (w) => w.born_on, ['2000-02-29', '1999-12-31']],
    ['UUIDs', (w) => w.ref, (w) => w.ref, ['019a0000-0000-7000-8000-00000000000b', '019a0000-0000-7000-8000-00000000000c']],
    ['NULL and a time', () => constant(null), (w) => w.seen_at, [null, '1999-12-31T23:59:59.999Z']],
    ['a decimal and NULL', (w) => w.price, () => constant(null), ['1.50', null]],
  ])('%s', async (_, start, next, expected) => {
    expect(await values(start, next)).toEqual(expected);
  });

  it('a value that only later rows need room for comes round to the first again', async () => {
    const rows = await untyped
      .recursiveCte('swap', {
        start: (d: any) =>
          d
            .from('written')
            .where((w: any) => w.id.eq(1))
            .select((w: any) => ({ id: w.id, a: w.price, b: w.wide, c: w.seen_at, d: constant(null) })),
        next: (d: any) =>
          d
            .from({ t: 'swap' })
            .innerJoin({ w: 'written' }, ({ t, w }: any) => w.id.gt(t.id))
            .select(({ t, w }: any) => ({ id: w.id, a: t.b, b: t.a, c: w.seen_at, d: t.d })),
      })
      .from('swap')
      .orderBy((s: any) => s.id)
      .rows();

    expect(rows).toEqual([
      { id: 1, a: '1.5000', b: '1.2345', c: '2026-10-01T12:00:00.123Z', d: null },
      { id: 2, a: '1.2345', b: '1.5000', c: '1999-12-31T23:59:59.999Z', d: null },
    ]);
  });

  it.skipIf(driver === 'pgsql')('a uuid that is stored in capital letters is the one in small letters', async () => {
    const rolledBack = new Error('rolled back');
    let rows: unknown;

    await expect(
      connections.transaction(async (trx) => {
        await kyselySql`update written set ref = '019A0000-0000-7000-8000-00000000000B' where id = 2`.execute(trx);
        rows = await (databaseOf(trx) as any)
          .recursiveCte('found', {
            start: (d: any) =>
              d
                .from('written')
                .where((w: any) => w.id.eq(1))
                .select((w: any) => ({ ref: w.ref })),
            next: (d: any) =>
              d
                .from({ f: 'found' })
                .innerJoin({ w: 'written' }, ({ f }: any) => f.ref.isNotNull())
                .select(({ w }: any) => ({ ref: w.ref })),
          })
          .from('found')
          .rows();
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
    expect(rows).toEqual([{ ref: '019a0000-0000-7000-8000-00000000000b' }]);
  });

  it('compares outside as the column does', async () => {
    const found = async (start: (w: any) => unknown, condition: (x: any) => unknown) =>
      (
        await pair(start, start)
          .where((p: any) => condition(p.x))
          .rows()
      ).map(({ id }: any) => id);

    expect(
      await found(
        (w) => w.seen_at,
        (x) => x.lt(new Date('2000-01-01T00:00:00Z')),
      ),
    ).toEqual([2]);
    expect(
      await found(
        (w) => w.price,
        (x) => x.eq('1.5'),
      ),
    ).toEqual([1]);
    expect(
      await found(
        (w) => w.active,
        (x) => x.eq(true),
      ),
    ).toEqual([1]);
    expect(
      await found(
        (w) => w.ref,
        (x) => x.eq('019A0000-0000-7000-8000-00000000000B'),
      ),
    ).toEqual([1]);
    expect(
      await found(
        (w) => w.note,
        (x) => x.contains('SHO'),
      ),
    ).toEqual([1]);
    expect(
      await found(
        (w) => w.big,
        (x) => x.eq(9_007_199_254_740_991n),
      ),
    ).toEqual([2]);
  });

  it('text that grows far beyond the first', async () => {
    const twice = (t: any) => (driver === 'mysql' ? sql<string>`concat(${t.x}, ${t.x})` : sql<string>`${t.x} || ${t.x}`);
    const rows = await untyped
      .recursiveCte('grown', {
        start: (d: any) =>
          d
            .from('written')
            .where((w: any) => w.id.eq(1))
            .select((w: any) => ({ x: w.name })),
        next: (d: any) => d.from({ t: 'grown' }).select(({ t }: any) => ({ x: twice(t) })),
        maxDepth: 17,
      })
      .from('grown')
      .select((g: any) => ({ n: sql<number>`length(${g.x})`, depth: g.depth }))
      .orderBy((g: any) => g.depth, 'desc')
      .limit(1)
      .rows();

    expect(Number(rows[0].n)).toBe(2 ** 18);
  });

  it('SQL of the app beside text, and in both', async () => {
    expect(
      await values(
        (w) => w.name,
        () => sql<string>`'more'`,
        { maxDepth: 2 },
      ),
    ).toEqual(['ab', 'more']);
    expect(
      await values(
        (w) => sql<string>`lower(${w.name})`,
        (w) => w.note,
        { maxDepth: 2 },
      ),
    ).toEqual(['ab', 'x'.repeat(250)]);
    const number = driver === 'mysql' ? sql`cast(1 as decimal(20, 2))` : sql`cast(1 as numeric(20, 2))`;
    const more =
      driver === 'mysql'
        ? (t: any) => sql`cast(${t.x} * 1.5 as decimal(20, 2))`
        : (t: any) => sql`cast(${t.x} * 1.5 as numeric(20, 2))`;

    expect(
      (
        await values(
          () => number,
          (_, t) => more(t),
          { maxDepth: 2 },
        )
      ).map(Number),
    ).toEqual([1, 1.5]);
  });

  it('takes a sum beside a whole number, in start and then in next', async () => {
    const summed = (
      await db
        .from('written')
        .select((w: any, fn: any) => ({ n: fn.sum(w.views) }))
        .rows()
    )[0] as { n: unknown };
    const rows = await untyped
      .recursiveCte('pair', {
        start: (d: any) => d.from('written').select((w: any, fn: any) => ({ id: fn.min(w.id), x: fn.sum(w.views) })),
        next: (d: any) =>
          d
            .from({ t: 'pair' })
            .innerJoin({ w: 'written' }, ({ t, w }: any) => w.id.gt(t.id))
            .select(({ w }: any) => ({ id: w.id, x: w.views })),
      })
      .from('pair')
      .orderBy((p: any) => p.id)
      .rows();

    expect(rows.map(({ x }: any) => x)).toEqual([summed.n, 2_000_000_000]);
  });

  it('never cuts a long value of sql: MySQL refuses it', async () => {
    const long = 'a'.repeat(200_000);
    const read = () =>
      pair(
        () => sql`${long}`,
        () => sql`${long}`,
        { maxDepth: 1 },
      ).rows();

    if (driver === 'mysql') await expect(read()).rejects.toThrow('too long for `sql`');
    else expect((await read()).map(({ x }: any) => x.length)).toEqual([200_000, 200_000]);
  });

  it('refuses what cannot be one column of a recursion', async () => {
    const at = '"x" of recursiveCte("pair") ';

    await refuses(
      () =>
        pair(
          (w) => w.data,
          (w) => w.data,
        ),
      `${at}holds JSON (written.data), which the databases compare differently`,
    );
    await refuses(
      () =>
        pair(
          (w) => w.raw,
          (w) => w.raw,
        ),
      `${at}holds bytes (written.raw), which MySQL would pad or refuse`,
    );
    await refuses(
      () =>
        pair(
          (w) => w.name,
          (w) => w.views,
        ),
      `${at}holds text in start (written.name) and whole numbers in next (written.views)`,
    );
    await refuses(
      () =>
        pair(
          (w) => w.price,
          () => constant(1),
        ),
      `${at}holds decimals in start (written.price) and whole numbers in next (constant())`,
    );
    await refuses(
      () =>
        pair(
          (w) => w.views,
          () => sql`1`,
          { maxDepth: 1 },
        ),
      `${at}comes from SQL of your own in next and holds whole numbers in start (written.views).`,
    );
    await refuses(
      () =>
        pair(
          () => sql`1`,
          (w) => w.seen_at,
        ),
      /comes from SQL of your own in start and holds times in next \(written\.seen_at\)\..*: select in start what next hands on, a column or constant\(\), or add maxDepth/,
    );
    await refuses(
      () =>
        pair(
          () => sql`1`,
          (w) => w.seen_at,
          { maxDepth: 1 },
        ),
      /comes from SQL of your own in start.*: write the column in sql`…` with the same cast in both\./,
    );
  });
});

describe.each(drivers)('what another tool stored, in a recursion on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;
  const raw = (text: string) => kyselySql.raw(text).execute(connections.get() as Kysely<any>);
  const TEXT = ['Abc', 'abc', 'ABC ', 'äb'];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    db = databaseOf(connections.get<any>());
    if (driver === 'pgsql')
      await raw(`create collation no_case (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`);
    const [a, b] = {
      sqlite: ['text collate nocase', 'text'],
      pgsql: ['text collate no_case', 'varchar(20) collate "C"'],
      mysql: [
        'varchar(20) character set latin1 collate latin1_swedish_ci',
        'text character set utf8mb4 collate utf8mb4_0900_ai_ci',
      ],
    }[driver];

    await raw(`create table words (id integer primary key, a ${a}, b ${b})`);
    await raw(`insert into words values ${TEXT.map((word, index) => `(${index + 1}, '${word}', '${word}')`).join(', ')}`);
  });
  afterAll(() => close());

  const words = (start: string, next: string) =>
    db
      .recursiveCte('found', {
        start: (d: any) =>
          d
            .from('words')
            .where((w: any) => w.id.eq(1))
            .select((w: any) => ({ x: w[start] })),
        next: (d: any) =>
          d
            .from({ f: 'found' })
            .innerJoin({ w: 'words' }, ({ f }: any) => f.x.isNotNull())
            .select(({ w }: any) => ({ x: w[next] })),
      })
      .from('found');

  it.runIf(driver === 'mysql')('keeps an unsigned 64 bit number, and refuses more digits than MySQL keeps', async () => {
    await raw('create table big (id integer primary key, n bigint unsigned, a decimal(65, 0), b decimal(30, 30))');
    await raw('insert into big values (1, 18446744073709551615, 1, 0.5), (2, 18446744073709551614, 2, 0.5)');
    const tree = (start: string, next: string) =>
      db
        .recursiveCte('t', {
          start: (d: any) =>
            d
              .from('big')
              .where((r: any) => r.id.eq(1))
              .select((r: any) => ({ id: r.id, x: r[start] })),
          next: (d: any) =>
            d
              .from({ t: 't' })
              .innerJoin({ r: 'big' }, ({ t, r }: any) => r.id.gt(t.id))
              .select(({ r }: any) => ({ id: r.id, x: r[next] })),
        })
        .from('t')
        .orderBy((t: any) => t.id);

    // Past 2^53 no number holds it, so it is read as text, as from the table: not clamped and not wrapped.
    expect(
      (
        await tree('n', 'n')
          .select((t: any) => ({ x: sql`cast(${t.x} as char)` }))
          .rows()
      ).map(({ x }: any) => x),
    ).toEqual(['18446744073709551615', '18446744073709551614']);
    await expect(tree('a', 'b').rows()).rejects.toThrow('would need 95 digits to hold the decimals of start and next');
  });

  it.runIf(driver === 'pgsql')('keeps a sum in start that no whole number of 64 bits holds', async () => {
    await raw('create table huge (id integer primary key, n bigint)');
    await raw('insert into huge values (1, 4611686018427387904), (2, 4611686018427387904)');
    const rows = await db
      .recursiveCte('t', {
        start: (d: any) => d.from('huge').select((r: any, fn: any) => ({ id: fn.min(r.id), x: fn.sum(r.n) })),
        next: (d: any) =>
          d
            .from({ t: 't' })
            .innerJoin({ r: 'huge' }, ({ t, r }: any) => r.id.gt(t.id))
            .select(({ r }: any) => ({ id: r.id, x: r.n })),
      })
      .from('t')
      .orderBy((t: any) => t.id)
      .select((t: any) => ({ x: sql`cast(${t.x} as text)` }))
      .rows();

    expect(rows.map(({ x }: any) => x)).toEqual(['9223372036854775808', '4611686018427387904']);
  });

  it('refuses a column of a type the builder does not know', async () => {
    const type = { sqlite: 'polygon', pgsql: 'inet', mysql: 'point' }[driver];

    await raw(`create table odd (id integer primary key, x ${type})`);
    await expect(
      db
        .recursiveCte('t', {
          start: (d: any) => d.from('odd').select((o: any) => ({ x: o.x })),
          next: (d: any) =>
            d
              .from({ t: 't' })
              .innerJoin({ o: 'odd' }, ({ t }: any) => t.x.isNotNull())
              .select(({ o }: any) => ({ x: o.x })),
        })
        .from('t')
        .rows(),
    ).rejects.toThrow(/"x" of recursiveCte\("t"\) holds the type ".+" \(odd\.x\), which the builder does not compare/);
  });

  it('two texts that a collation takes for one are two, whichever column has it', async () => {
    for (const [start, next] of [
      ['a', 'b'],
      ['b', 'a'],
      ['a', 'a'],
    ] as const) {
      const rows = await words(start, next).rows();

      expect(rows.map(({ x }: any) => x).toSorted(), `${start} ${next}`).toEqual(TEXT.toSorted());
      expect(
        await words(start, next)
          .where((f: any) => f.x.eq('abc'))
          .rows(),
      ).toEqual([{ x: 'abc' }]);
    }
  });

  it.runIf(driver === 'sqlite')('a cell of another kind than its column is what union() says it is', async () => {
    await raw(
      'create table cells (id integer primary key, n integer, r real, t text, d decimal(10, 2), at datetime, b boolean, u uuid)',
    );
    await raw(
      `insert into cells values (1, 1, 1, 'a', 1.5, '2026-01-01 00:00:00', 1, '019a0000-0000-7000-8000-00000000000b'), ` +
        `(2, 'x', 'y', x'61', '1.50', 'z', 'true', '019A0000-0000-7000-8000-00000000000B'), ` +
        `(3, 1.0, 1.0, 1, 1.5, 5, 0, '019a0000000070008000' || '00000000000b'), (4, null, null, null, null, null, null, x'019a000000007000800000000000000b')`,
    );
    for (const name of ['n', 'r', 't', 'd', 'at', 'b', 'u']) {
      const of = (condition: (c: any) => unknown) => (d: any) =>
        d
          .from({ c: 'cells' })
          .where(({ c }: any) => condition(c))
          .select(({ c }: any) => ({ x: c[name] }));
      const answer = async (query: any) => {
        try {
          return (await query.rows()).map(({ x }: any) => JSON.stringify(x)).toSorted();
        } catch (error) {
          return (error as Error).message.replaceAll(/recursiveCte\("found"\)|union\(\)/g, '…');
        }
      };
      const found = db.recursiveCte('found', {
        start: of((c) => c.id.eq(1)),
        next: (d: any) =>
          d
            .from({ f: 'found' })
            .innerJoin({ c: 'cells' }, ({ c }: any) => c.id.gt(1))
            .select(({ c }: any) => ({ x: c[name] })),
      });

      expect(await answer(found.from('found')), name).toEqual(
        await answer(of((c) => c.id.eq(1))(db).union(of((c) => c.id.gt(1)))),
      );
    }
  });

  it.runIf(driver === 'mysql')('a text longer than a recursion holds is an error, and is never cut', async () => {
    await raw('create table long_words (id integer primary key, x longtext)');
    await raw(`insert into long_words values (1, repeat('a', 1048576)), (2, repeat('b', 1048577))`);
    const of = (first: number) =>
      db
        .recursiveCte('found', {
          start: (d: any) => d.from('long_words').where((w: any) => w.id.eq(first)),
          next: (d: any) =>
            d
              .from({ f: 'found' })
              .innerJoin({ w: 'long_words' }, ({ f, w }: any) => w.id.eq(f.id))
              .select(({ w }: any) => all(w)),
        })
        .from('found')
        .select((f: any) => ({ n: sql`char_length(${f.x})` }));

    expect(await of(1).rows()).toEqual([{ n: 1_048_576 }]);
    await expect(of(2).rows()).rejects.toThrow(/Truncated incorrect/);
  });
});
