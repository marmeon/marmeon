// Queries inside queries, and conditions in an `on`. Every answer here is compared with what JavaScript says of the same rows. The
// cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.
import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import type { Connections } from '../connections.ts';
import { and, coalesce, exists, not, or, readsOn, sql } from './builder.ts';
import { migrated } from './__fixtures__/written.ts';
import { constant } from './constant.ts';
import { databaseOf } from './database.ts';
import { cursorPaginate } from './pages.ts';
import { countOf, has, many, one as first } from './relations.ts';

type Value = number | null;
/** What SQL says of `value in (list)`: `null` where nobody can tell. */
const isIn = (value: Value, list: readonly Value[]): boolean | null => {
  if (!list.length) return false;
  if (value === null) return null;

  return list.includes(value) || (list.includes(null) ? null : false);
};
const negated = (holds: boolean | null): boolean | null => (holds === null ? null : !holds);

const OU: readonly { id: number; n: Value }[] = [
  { id: 1, n: 5 },
  { id: 2, n: 1 },
  { id: 3, n: 7 },
];
const OB: readonly { id: number; n: Value }[] = [
  { id: 1, n: 1 },
  { id: 2, n: 2 },
  { id: 3, n: null },
];
const OA: readonly { id: number; n: Value }[] = [
  { id: 1, n: null },
  { id: 2, n: 5 },
  { id: 3, n: 7 },
];
/** The row of `oa` beside each row of `ob`, or none. */
const beside = () => OB.map((b) => OA.find((a) => a.id === b.n));

describe.each(drivers)('queries inside queries, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const db = readsOn<any>(() => connections.get()) as any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    for (const text of [
      'create table ou (id integer primary key, n integer)',
      'create table ob (id integer primary key, n integer)',
      // No key: the rows are read without one.
      'create table oa (id integer, n integer)',
      'insert into ou values (1, 5), (2, 1), (3, 7)',
      'insert into ob values (1, 1), (2, 2), (3, null)',
      'insert into oa values (1, null), (2, 5), (3, 7)',
      // `dq` holds the rows of `da` and of `db`: a condition on them has to give each row once.
      'create table da (id integer primary key, num integer, own integer)',
      'create table db (id integer primary key, num integer, own integer)',
      'create table dq (id integer, own integer)',
      'insert into da values (1, null, 5), (2, null, 4), (3, 5, 4), (4, null, 4), (5, 5, 2), (6, 5, 1)',
      'insert into db values (1, 1, 1), (2, 2, 2), (3, 2, 4), (4, null, 2), (5, 2, 2), (6, 1, 3)',
      'insert into dq select id, own from da',
      'insert into dq select id, own from db',
      'create table dw (id integer primary key, own integer not null)',
      // One value with another number of decimals.
      'create table two (d decimal(10,2))',
      'create table three (id integer primary key, d decimal(10,3))',
      // A foreign key that may be NULL.
      'create table op (id bigint primary key)',
      'create table oj (id integer primary key, ref bigint, t text, foreign key (ref) references op (id))',
      'insert into op values (1), (2)',
      "insert into oj values (1, 1, 'a'), (2, null, 'b'), (3, 2, 'c')",
      // Rows of a join that is run once for each row outside.
      'create table oh (id integer primary key, a integer, b integer)',
      'insert into oh values (1, 1, 3), (2, 3, 1)',
      // Keys and rows with a missing value left of `in`, which matches nothing.
      'create table ot (id bigint primary key, n integer)',
      'create table ow (id bigint primary key, p integer)',
      'create table ox (id integer)',
      'insert into ot values (1, 2), (2, null), (3, 3), (4, 2), (5, null)',
      'insert into ow values (1, null), (2, 5), (3, 2), (4, 1), (5, 3), (6, 4), (7, 2)',
      'insert into ox values (1), (2), (3), (4), (5), (6)',
      'create table om (id bigint primary key, team bigint, b boolean, foreign key (team) references ot (id))',
      'insert into om values (1, 1, null), (2, 2, true), (3, null, false), (4, 4, true), (5, 5, null), (6, 1, false)',
      // Five rows with four values.
      'create table og (id integer primary key, m integer not null)',
      'insert into og values (1, 1), (2, 1), (3, 2), (4, 3), (5, 4)',
      'create table od (id integer primary key, ref bigint, d decimal(6,2), flag boolean)',
      'create index od_ref on od (ref)',
      'create index od_d on od (d)',
      'insert into od values (1, 1, 1.50, true), (2, null, null, false)',
      'insert into two values (1.50)',
      'insert into three values (1, 1.500)',
      // Sides that an outer join leaves empty, under a condition from outside.
      'create table va (id bigint primary key)',
      'create table vj (id bigint primary key, ref bigint, foreign key (ref) references va (id))',
      'create table vm (id bigint primary key, ref bigint, foreign key (ref) references vj (id))',
      'insert into va values (1), (2)',
      'insert into vj values (1, 1), (2, null), (3, 2), (4, 1)',
      'insert into vm values (1, 1), (2, null), (3, 2), (6, 4)',
    ])
      await kyselySql.raw(text).execute(connections.get() as any);
  });
  afterAll(() => close());

  // NULL, 5 and NULL: what the rows of `ob` find in `oa`.
  const list = () =>
    db
      .from({ b: 'ob' })
      .leftJoin({ a: 'oa' }, ({ a, b }: any) => a.id.eq(b.n))
      .select(({ a }: any) => ({ x: a.n }));
  const found = (of: unknown) =>
    db
      .from({ q: list() })
      .where(({ q }: any) => q.x.eq(of))
      .select(({ q }: any) => ({ x: q.x }));

  it.each<[string, (u: any) => unknown, (number | null)[]]>([
    ['in()', (u) => u.n.in(list()), [1, null, null]],
    ['not(in())', (u) => not(u.n.in(list())), [null, null, null]],
    ['exists()', (u) => exists(found(u.n)), [1, null, null]],
    ['not(exists())', (u) => not(exists(found(u.n))), [null, 2, 3]],
    ['or() around in()', (u) => or(u.id.eq(0), u.n.in(list())), [1, null, null]],
    [
      'exists() around in()',
      (u) =>
        exists(
          db
            .from({ x: 'ob' })
            .where(({ x }: any) => and(x.id.eq(u.id), u.n.in(list())))
            .select(({ x }: any) => ({ id: x.id })),
        ),
      [1, null, null],
    ],
  ])('matches what %s says', async (_, condition, expected) => {
    const rows = await db
      .from({ u: 'ou' })
      .leftJoin({ j: 'ob' }, ({ u, j }: any) => and(j.id.eq(u.id), condition(u) as any))
      .orderBy(({ u }: any) => u.id)
      .select(({ j }: any) => ({ id: j.id }))
      .rows();

    expect(rows.map(({ id }: any) => id)).toEqual(expected);
  });

  /** A query of one column `x`, and what it holds. */
  const lists: Record<string, [() => any, readonly Value[]]> = {
    'a column of an outer join': [list, beside().map((a) => a?.n ?? null)],
    'a constant() where one row is': [
      () =>
        db
          .from({ a: 'oa' })
          .where(({ a }: any) => a.id.eq(2))
          .select(() => ({ x: constant(5) })),
      [5],
    ],
    'a constant() of no row, joined': [
      () =>
        db
          .from({ b: 'ob' })
          .leftJoin({ c: db.from({ a: 'oa' }).select(({ a }: any) => ({ x: constant(5), k: a.id })) }, ({ b, c }: any) =>
            c.k.eq(b.n),
          )
          .select(({ c }: any) => ({ x: c.x })),
      beside().map((a) => (a ? 5 : null)),
    ],
    'a coalesce() of an outer join': [
      () =>
        db
          .from({ b: 'ob' })
          .leftJoin({ c: db.from({ a: 'oa' }).select(({ a }: any) => ({ x: coalesce(a.n, 7), k: a.id })) }, ({ b, c }: any) =>
            c.k.eq(b.n),
          )
          .select(({ c }: any) => ({ x: c.x })),
      beside().map((a) => (a ? (a.n ?? 7) : null)),
    ],
    'except() after one row': [
      () =>
        db
          .from({ a: 'ou' })
          .where(({ a }: any) => a.id.eq(1))
          .select(({ a }: any) => ({ x: a.n }))
          .except(() =>
            db
              .from({ b: 'ob' })
              .where(({ b }: any) => b.id.gt(100))
              .select(({ b }: any) => ({ x: b.n })),
          ),
      [5],
    ],
    'intersect() after one row': [
      () =>
        db
          .from({ a: 'oa' })
          .where(({ a }: any) => a.id.eq(3))
          .select(({ a }: any) => ({ x: a.n }))
          .intersect(() => db.from({ b: 'oa' }).select(({ b }: any) => ({ x: b.n }))),
      [7],
    ],
    'union() with NULL': [
      () =>
        db
          .from({ a: 'oa' })
          .select(({ a }: any) => ({ x: a.n }))
          .union(() => db.from({ b: 'ob' }).select(({ b }: any) => ({ x: b.n }))),
      [null, 5, 7, 1, 2],
    ],
  };
  const read = (query: any) => db.from({ q: query });

  it('gives a row once where in() holds exists() over a union() that names it', async () => {
    const rows = await db
      .from({
        q: db
          .from({ t: 'dq' })
          .select(({ t }: any) => ({ id: t.id, own: t.own }))
          .limit(100),
      })
      .where(({ q }: any) => {
        const either = db
          .from({ a: 'da' })
          .select(({ a }: any) => ({ x: a.own }))
          .union(() =>
            db
              .from({ b: 'db' })
              .where(({ b }: any) => b.num.eq(q.id))
              .select(({ b }: any) => ({ x: b.own })),
          );

        return q.own.in(
          db
            .from({ o: 'da' })
            .where(({ o }: any) =>
              exists(
                db
                  .from({ e: either })
                  .where(({ e }: any) => e.x.eq(o.own))
                  .select(({ e }: any) => ({ x: e.x })),
              ),
            )
            .select(({ o }: any) => ({ x: o.own })),
        );
      })
      .select(({ q }: any) => ({ own: q.own }))
      .rows();

    // All of `da`, and of `db` all but the one with 3.
    expect(rows).toHaveLength(11);
  });

  it.each(['plain', 'put together'])('finds the value of a query in() a list with other decimals, %s', async (form) => {
    const list = () => db.from({ a: 'two' }).select(({ a }: any) => ({ x: a.d }));
    const rows = await db
      .from({ u: 'ou' })
      .where(({ u }: any) =>
        db
          .from({ b: 'three' })
          .where(({ b }: any) => b.id.eq(u.id))
          .select(({ b }: any) => ({ x: b.d }))
          .limit(1)
          .asValue()
          .in(form === 'plain' ? list() : list().union(list)),
      )
      .select(({ u }: any) => ({ id: u.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  it('finds no row that a right join kept in a query of constant() values', async () => {
    const chosen = db
      .from({ a: 'oa' })
      .where(({ a }: any) => a.id.eq(2))
      .select(({ a }: any) => ({ x: constant(5), k: a.id }));
    const ids = (condition: (x: any) => unknown) =>
      db
        .from({ s: chosen })
        .rightJoin({ u: 'ou' }, ({ s, u }: any) => s.k.eq(u.id))
        .where(({ s }: any) => condition(s.x))
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ id: u.id }))
        .rows();

    expect(await ids((x) => x.eq(5))).toEqual([{ id: 2 }]);
    expect(await ids((x) => x.isNull())).toEqual([{ id: 1 }, { id: 3 }]);
  });

  // The rows alone do not show it.
  it.each(['delete', 'update'])('each query inside the %s has the rows of the written table to itself', async (kind) => {
    const rows = [7, 3, 5, 1, 4, 2].map((own, index) => ({ id: index + 1, own }));
    const root = databaseOf(connections.get<any>()) as any;

    await root.deleteFrom('dw').all().run();
    await root.insertInto('dw').values(rows).run();
    const condition = (w: any) =>
      w.id.in(
        root
          .from({ b: 'dw' })
          .where(({ b }: any) => b.own.eq(5))
          .select(({ b }: any) => ({ id: b.id }))
          .unionAll(() =>
            root
              .from({ a: 'dw' })
              .orderBy(({ a }: any) => a.own)
              .select(({ a }: any) => ({ id: a.id }))
              .limit(1),
          ),
      );

    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    if (kind === 'delete') await root.deleteFrom('dw').where(condition).run();
    else await root.update('dw').set({ own: 99 }).where(condition).run();
    stop();
    if (driver === 'mysql') {
      expect(sent.match(/from \(select \* from `__marmeon_w` limit 18446744073709551615\) as `[ab]`/g)).toHaveLength(2);
      expect(sent).not.toContain('`__marmeon_w` as `');
    }

    const left = await root
      .from({ w: 'dw' })
      .where(({ w }: any) => w.own.lt(99))
      .orderBy(({ w }: any) => w.id)
      .select(({ w }: any) => ({ id: w.id }))
      .rows();

    // 3 holds the 5 and 4 the least.
    expect(left).toEqual([{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }]);
  });

  // SECURITY: MySQL gives NULL for a query beside an aggregate that finds no row, and a write would put it into a row.
  describe('a query beside an aggregate without groups', () => {
    let root: any;
    const write = async (): Promise<void> => {
      await root.deleteFrom('jw').all().run();
      await root
        .insertInto('jw')
        .values([1, 2, 3].map((id) => ({ id, n: 0 })))
        .run();
    };
    const written = () =>
      root
        .from({ w: 'jw' })
        .orderBy(({ w }: any) => w.id)
        .select(({ w }: any) => ({ id: w.id, n: w.n }))
        .rows();
    /** What each row of `ju` gets. */
    const users = async (value: (u: any) => unknown): Promise<unknown[]> => {
      const rows = await root
        .from({ u: 'ju' })
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ r: value(u) }))
        .rows();

      return rows.map((row: any) => row.r);
    };
    const postsOf = (u: any) => root.from({ p: 'jp' }).where(({ p }: any) => p.owner.eq(u.id));
    const post = (u: any) =>
      postsOf(u)
        .select(({ p }: any, f: any) => ({ x: f.max(p.id) }))
        .asValue();
    const posts = (u: any) =>
      postsOf(u)
        .orderBy(({ p }: any) => p.id)
        .select(({ p }: any) => ({ id: p.id }));
    const none = () => root.from({ c: 'jc' }).where(({ c }: any) => c.id.lt(0));
    /** No row by a key that is not there, which MySQL sees before it reads a row. */
    const gone = () => root.from({ c: 'jc' }).where(({ c }: any) => c.id.eq(99));
    const counted = (u: any) => (_: unknown, f: any) => ({ k: f.count(), post: post(u) });
    const most = (u: any) =>
      root
        .from({ q: none().select(counted(u)) })
        .select(({ q }: any, f: any) => ({ x: f.max(q.post) }))
        .asValue();
    const posted = async (value: (u: any) => unknown) => (await users(value)).map((r: any) => r.post);

    beforeAll(async () => {
      root = databaseOf(connections.get<any>()) as any;
      for (const text of [
        'create table ju (id integer primary key)',
        'create table jp (id integer primary key, owner integer not null, foreign key (owner) references ju (id))',
        'create table jc (id integer primary key, post integer not null)',
        'create table jw (id integer primary key, n integer)',
        'insert into ju values (1), (2), (3)',
        'insert into jp values (1, 1), (2, 1), (3, 2), (4, 3)',
        'insert into jc values (1, 1), (2, 1), (3, 2), (4, 3), (5, 4)',
      ])
        await kyselySql.raw(text).execute(connections.get() as any);
    });

    const k = (_: unknown, f: any) => ({ k: f.count() });
    /** The count of no row is below the number of each user's last post. */
    const below = (u: any) => (_: unknown, f: any) => f.count().lt(post(u));

    // SQLite takes no `having` where only it has an aggregate.
    it.runIf(driver !== 'sqlite')('keeps a query beside a having() that alone holds the aggregate', async () => {
      expect(
        await posted((u) =>
          first(
            none()
              .having((_: unknown, f: any) => f.count().gte(0))
              .select(() => ({ k: sql`1`, post: post(u) })),
          ),
        ),
      ).toEqual([2, 3, 4]);
    });

    // SQLite takes no aggregate in `orderBy()` of a query that has none elsewhere, and MySQL only where the rows get their place.
    it.runIf(driver !== 'sqlite')('keeps a query beside an aggregate of sql that only the order holds', async () => {
      const rows = await users((u) =>
        many(
          none()
            .orderBy(() => sql`count(*)`)
            .select(() => ({ post: post(u) })),
        ),
      );

      expect(rows.map((r: any) => r[0].post)).toEqual([2, 3, 4]);
    });

    // An expression around what is no query would be one around two columns.
    it('adds nothing to a comparison of rows without an aggregate', async () => {
      const rows = await users((u) =>
        first(
          none().select((_: unknown, f: any) => ({
            x: and(f.count().eq(0), sql`(1, ${u.id})`.eq(sql`(select 1, ${u.id})`)),
          })),
        ),
      );

      expect(rows.map((r: any) => Boolean(r.x))).toEqual([true, true, true]);
    });

    it.each<[string, () => Promise<unknown>, unknown]>([
      ['one()', () => posted((u) => first(none().select(counted(u)))), [2, 3, 4]],
      ['many()', async () => (await users((u) => many(none().select(counted(u))))).map((r: any) => r[0].post), [2, 3, 4]],
      [
        'rows for some only',
        () =>
          posted((u) =>
            first(
              root
                .from({ c: 'jc' })
                .where(({ c }: any) => c.post.eq(u.id))
                .where(({ c }: any) => c.id.gt(3))
                .select(counted(u)),
            ),
          ),
        [2, 3, 4],
      ],
      ['a derived query', () => users(most), [2, 3, 4]],
      [
        'a query of a row',
        () => posted((u) => first(none().select((_: unknown, f: any) => ({ k: f.count(), post: posts(u).limit(1).asValue() })))),
        [1, 3, 4],
      ],
      [
        'a list beside',
        async () =>
          (await users((u) => first(none().select((_: unknown, f: any) => ({ k: f.count(), posts: many(posts(u)) }))))).map(
            (r: any) => r.posts.map((p: any) => p.id),
          ),
        [[1, 2], [3], [4]],
      ],
      ['an aggregate of sql', () => posted((u) => first(none().select(() => ({ k: sql`count(*)`, post: post(u) })))), [2, 3, 4]],
      [
        'one value with an aggregate',
        async () =>
          (
            await users((u) =>
              first(
                root
                  .from({ c: 'jc' })
                  .where(({ c }: any) => c.id.eq(1))
                  .where(({ c }: any) => c.id.eq(2))
                  .select(({ c }: any, f: any) => ({ x: coalesce(f.max(c.id), post(u)) })),
              ),
            )
          ).map((r: any) => r.x),
        [2, 3, 4],
      ],
      [
        'update()',
        async () => {
          await write();
          await root
            .update('jw')
            .set((w: any) => ({ n: most(w) }))
            .where((w: any) => w.id.gt(0))
            .run();

          return written();
        },
        [
          { id: 1, n: 2 },
          { id: 2, n: 3 },
          { id: 3, n: 4 },
        ],
      ],
      [
        'deleteFrom()',
        async () => {
          await write();
          await root
            .deleteFrom('jw')
            .where((w: any) => most(w).gte(3))
            .run();

          return written();
        },
        [{ id: 1, n: 0 }],
      ],
      ['having()', () => users((u) => first(gone().having(below(u)).select(k))), [{ k: 0 }, { k: 0 }, { k: 0 }]],
      [
        'having() and countOf()',
        () =>
          users((u) =>
            first(
              gone()
                .having((_: unknown, f: any) => f.count().lt(countOf(u, 'jp' as never)))
                .select(k),
            ),
          ),
        [{ k: 0 }, { k: 0 }, { k: 0 }],
      ],
      [
        'update() through having()',
        async () => {
          await write();
          await root
            .update('jw')
            .set((w: any) => ({
              n: gone()
                .having(below(w))
                .select((_: unknown, f: any) => ({ x: f.count() }))
                .asValue(),
            }))
            .where((w: any) => w.id.gt(0))
            .run();

          return written();
        },
        [1, 2, 3].map((id) => ({ id, n: 0 })),
      ],
      [
        'deleteFrom() through having()',
        async () => {
          await write();
          await root
            .deleteFrom('jw')
            .where((w: any) => not(exists(gone().having(below(w)).select(k))))
            .run();

          return written();
        },
        [1, 2, 3].map((id) => ({ id, n: 0 })),
      ],
      [
        'having() with sql of a query',
        () =>
          users((u) =>
            first(
              gone()
                .having((_: unknown, f: any) => f.count().lt(sql`${post(u)}`))
                .select(k),
            ),
          ),
        [{ k: 0 }, { k: 0 }, { k: 0 }],
      ],
    ])('keeps a query beside an aggregate that finds no row: %s', async (_, got, expected) => {
      expect(await got()).toEqual(expected);
    });

    const inside = (select: (u: any) => unknown) => () => users((u) => first(select(u) as any));

    // How many `coalesce(` are sent: on MySQL, and elsewhere.
    it.each<[string, () => Promise<unknown>, number, number]>([
      ['one()', inside((u) => none().select(counted(u))), 1, 0],
      ['an aggregate of sql', inside((u) => none().select(() => ({ k: sql`count(*)`, post: post(u) }))), 1, 0],
      [
        'a query that names nothing outside',
        inside(() =>
          none().select((_: unknown, f: any) => ({
            k: f.count(),
            post: root
              .from({ p: 'jp' })
              .select(({ p }: any, g: any) => ({ x: g.max(p.id) }))
              .asValue(),
          })),
        ),
        0,
        0,
      ],
      [
        'many() that names nothing outside',
        inside(() =>
          none().select((_: unknown, f: any) => ({
            k: f.count(),
            posts: many(root.from({ p: 'jp' }).select(({ p }: any) => ({ id: p.id }))),
          })),
        ),
        0,
        0,
      ],
      [
        'a query with a query in its where()',
        inside((u) =>
          none().select((_: unknown, f: any) => ({
            k: f.count(),
            post: postsOf(u)
              .where(({ p }: any) =>
                p.id.lte(
                  root
                    .from({ q: 'jp' })
                    .where(({ q }: any) => q.owner.eq(u.id))
                    .select(({ q }: any, g: any) => ({ x: g.max(q.id) }))
                    .asValue(),
                ),
              )
              .select(({ p }: any, g: any) => ({ x: g.max(p.id) }))
              .asValue(),
          })),
        ),
        1,
        0,
      ],
      [
        'exists() beside the count',
        inside((u) => none().select((_: unknown, f: any) => ({ k: f.count(), post: exists(posts(u)) }))),
        0,
        0,
      ],
      [
        'has() beside the count',
        inside((u) => none().select((_: unknown, f: any) => ({ k: f.count(), h: has(u, 'jp' as never) }))),
        0,
        0,
      ],
      [
        'in() beside the count',
        inside((u) => none().select((_: unknown, f: any) => ({ k: f.count(), i: u.id.in(posts(u)) }))),
        0,
        0,
      ],
      [
        'having() with the query and the aggregate in comparisons of their own',
        inside((u) =>
          none()
            .having((_: unknown, f: any) => and(f.count().gte(0), post(u).gt(0)))
            .select(k),
        ),
        0,
        0,
      ],
      [
        'having() that compares sql of a query',
        inside((u) =>
          none()
            .having((_: unknown, f: any) => f.count().lt(sql`${post(u)}`))
            .select(k),
        ),
        1,
        0,
      ],
      ['having() that compares them', inside((u) => none().having(below(u)).select(k)), 1, 0],
      // A column of the row outside stands in an expression on MySQL anyway.
      ['no query', inside((u) => none().select((_: unknown, f: any) => ({ k: f.count(), n: u.id }))), 1, 0],
      ['no aggregate', inside((u) => none().select(() => ({ post: post(u) }))), 0, 0],
      [
        'groupBy()',
        inside((u) =>
          none()
            .groupBy(({ c }: any) => c.post)
            .select(counted(u)),
        ),
        0,
        0,
      ],
      [
        'the statement itself',
        () =>
          none()
            .select((_: unknown, f: any) => ({
              k: f.count(),
              post: root
                .from({ p: 'jp' })
                .where(() => sql`owner > 0`)
                .select(({ p }: any, g: any) => ({ x: g.max(p.id) }))
                .asValue(),
            }))
            .rows(),
        0,
        0,
      ],
    ])('puts an expression around a query only where one reads a row outside: %s', async (_, query, onMysql, elsewhere) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await query();
      stop();

      expect(sent.split('coalesce(').length - 1).toBe(driver === 'mysql' ? onMysql : elsewhere);
    });
  });

  // SECURITY: MySQL keeps an aggregate empty for the rows outside that come after one that finds nothing, where a limit stands.
  describe('a limit beside an aggregate without groups', () => {
    let root: any;
    /** What each row of `lo` gets. */
    const each = async (value: (o: any) => unknown): Promise<any[]> => {
      const rows = await root
        .from({ o: 'lo' })
        .orderBy(({ o }: any) => o.id)
        .select(({ o }: any) => ({ r: value(o) }))
        .rows();

      return rows.map((row: any) => row.r);
    };
    const of =
      (where: (t: any, o: any) => any[]) =>
      (o: any): any =>
        where(root, o).reduce((query: any, condition: any) => query.where(condition), root.from({ t: 'lt' }));
    const third = of((_, o) => [({ t }: any) => t.g.eq(o.id), ({ t }: any) => t.id.eq(3)]);
    const other = of((_, o) => [({ t }: any) => t.g.eq(o.id), ({ t }: any) => t.id.ne(9)]);
    const itself = of((_, o) => [({ t }: any) => t.id.eq(o.id), ({ t }: any) => t.id.eq(3)]);
    const linked = of((_, o) => [({ t }: any) => t.g.eq(o.id)]);
    const count = (_: unknown, f: any) => ({ k: f.count() });
    const max = ({ t }: any, f: any) => ({ k: f.max(t.n) });
    const COUNTS = [0, 0, 0, 1, 0];
    const OTHERS = [null, 20, null, 30, 40];
    const ONE = [null, null, 30, null, null];
    const key = (rows: readonly any[]) => rows.map((row) => row.k);

    beforeAll(async () => {
      root = databaseOf(connections.get<any>()) as any;
      for (const text of [
        'create table lo (id integer primary key)',
        'create table lw (id integer primary key, n integer)',
        'create table lt (id integer primary key, g integer, n integer, u integer unique)',
        'create index ltg on lt (g)',
        'insert into lo values (1), (2), (3), (4), (5)',
        'insert into lt values (1, 2, 10, 1), (2, 2, 20, 2), (3, 4, 30, 3), (4, 5, 40, 4)',
      ])
        await kyselySql.raw(text).execute(connections.get() as any);
    });

    /** The same rows as `other`, their number read from a joined table. */
    const joined = (o: any) =>
      root
        .from({ t: 'lt' })
        .innerJoin({ j: 'lt' }, ({ t, j }: any) => j.id.eq(t.id))
        .where(({ t }: any) => t.g.eq(o.id))
        .where(({ t }: any) => t.id.ne(9));
    const write = async (): Promise<void> => {
      await root.deleteFrom('lw').all().run();
      await root
        .insertInto('lw')
        .values([1, 2, 3, 4, 5].map((id) => ({ id, n: 0 })))
        .run();
    };
    const written = () =>
      root
        .from({ w: 'lw' })
        .orderBy(({ w }: any) => w.id)
        .select(({ w }: any) => ({ id: w.id, n: w.n }))
        .rows();
    const ofOne = (query: (o: any) => any, select: (...given: any[]) => unknown) => async () =>
      key(await each((o) => first(query(o).select(select))));
    const ofList = (query: (o: any) => any) => async () => (await each((o) => many(query(o)))).map((rows: any) => rows[0].k);

    // With the limit of 1, MySQL gives every row what an aggregate of no rows gives: 0 for the count, null for each max.
    it.each<[string, () => Promise<unknown[]>, readonly unknown[]]>([
      ['one() of a count', ofOne(third, count), COUNTS],
      ['one() of a max', ofOne(other, max), OTHERS],
      ['one() of a max by the key', ofOne(itself, max), ONE],
      ['many().limit(1)', ofList((o) => other(o).select(max).limit(1)), OTHERS],
      ['limit(1).offset(0)', ofList((o) => other(o).select(max).limit(1).offset(0)), OTHERS],
      ['asValue()', async () => each((o) => other(o).select(max).limit(1).asValue()), OTHERS],
      ['a value around fn', ofOne(other, ({ t }, f) => ({ k: coalesce(f.max(t.n), 0) })), [0, 20, 0, 30, 40]],
      ['sql of count(*)', ofOne(third, () => ({ k: sql`count(*)` })), COUNTS],
      ['sql of max()', ofOne(other, ({ t }) => ({ k: sql`max(${t.n})` })), OTHERS],
      ['sql of max(abs())', ofOne(other, ({ t }) => ({ k: sql`max(abs(${t.n}))` })), OTHERS],
      ['sql of a count over a number', ofOne(third, () => ({ k: sql`count( 1 )` })), COUNTS],
      ['sql of a sum over a number', ofOne(third, () => ({ k: sql`sum(1)` })), [null, null, null, 1, null]],
      ['sql over an expression of a column', ofOne(other, ({ t }) => ({ k: sql`max(${coalesce(t.n, 0)})` })), OTHERS],
      ['fn over an expression of a column', ofOne(other, ({ t }, f) => ({ k: f.max(coalesce(t.n, 0)) })), OTHERS],
      ['fn over a constant()', ofOne(third, (_, f) => ({ k: f.max(constant(1)) })), [null, null, null, 1, null]],
      [
        'fn over sql of a column',
        ofOne(other, ({ t }, f) => ({ k: f.count(sql`case when ${t.n} > ${10} then 1 end`) })),
        [0, 1, 0, 1, 1],
      ],
      ['fn over sql that calls a function', ofOne(other, ({ t }, f) => ({ k: f.max(sql`abs(${t.n})`) })), OTHERS],
      ['sql over sql of a column', ofOne(other, ({ t }) => ({ k: sql`max(${sql`abs(${t.n})`})` })), OTHERS],
      [
        'update()',
        async () => {
          await write();
          await root
            .update('lw')
            .set((w: any) => ({ n: other(w).select(max).limit(1).asValue() }))
            .where((w: any) => w.id.gt(0))
            .run();

          return (await written()).map((row: any) => row.n);
        },
        OTHERS,
      ],
      ['sql of MAX() in capitals', ofOne(other, ({ t }) => ({ k: sql`MAX(${t.n})` })), OTHERS],
      ['a value around sql', ofOne(other, ({ t }) => ({ k: coalesce(sql`max(${t.n})`, 0) })), [0, 20, 0, 30, 40]],
      ['distinct()', async () => key(await each((o) => first(other(o).select(max).distinct()))), OTHERS],
      ['having()', ofOne((o) => other(o).having((_: unknown, f: any) => f.count().gte(0)), max), OTHERS],
    ])('gives each row its own aggregate beside a condition on a key: %s', async (_, got, expected) => {
      expect((await got()).map((value) => (value === null ? null : Number(value)))).toEqual(expected);
    });

    // SQLite takes no aggregate in `orderBy()` of a query that has none elsewhere.
    it.runIf(driver !== 'sqlite')('takes one row for certain of sql that only orderBy() holds', async () => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      // MySQL refuses the order, also with sql_mode = '': what is sent is read all the same.
      await each((o) =>
        first(
          other(o)
            .orderBy(() => sql`count(*)`)
            .select(() => ({ k: sql`1` })),
        ),
      ).catch(() => {});
      stop();

      expect(sent).not.toBe('');
      expect(sent.split(' limit ').length - 1).toBe(driver === 'mysql' ? 0 : 1);
    });

    it.each<[string, (o: any) => any]>([
      [
        'many().limit(1)',
        (o) =>
          many(
            linked(o)
              .select(({ t }: any) => ({ k: sql`sum(${t.n}) over ()` }))
              .limit(1),
          ),
      ],
      ['one()', (o) => first(linked(o).select(({ t }: any) => ({ k: sql`sum(${t.n}) over ()` })))],
      [
        'sql with a query that counts',
        (o) =>
          many(
            linked(o)
              .select(() => ({ k: sql`(select ${sql`count(*)`} from lo)` }))
              .limit(1),
          ),
      ],
    ])('keeps the one row of sql that may stand for many: %s', async (_, value) => {
      const rows = await each(value);
      const got = rows.map((row) => (Array.isArray(row) ? row.length : row ? 1 : 0));

      expect(got).toEqual([0, 1, 0, 1, 1]);
    });

    // The aggregate is of the query outside, and the column behind it is not in its argument.
    it('keeps the limit where the own column stands behind the call', async () => {
      const rows = await root
        .from({ o: 'lo' })
        .select(({ o }: any) => ({
          r: many(
            root
              .from({ t: 'lt' })
              .where(({ t }: any) => t.g.eq(2))
              .select(({ t }: any) => ({ k: sql`max(${o.id}) + abs(${t.n})` }))
              .limit(1),
          ),
        }))
        .rows();

      expect(rows.map((row: any) => row.r.length)).toEqual([1]);
    });

    // Some are an error of the database: what is sent is read all the same.
    it.each<[string, (t: any) => unknown]>([
      ['a space before the bracket', (t) => sql`max (${t.n})`],
      ['a part behind the call', (t) => sql`max(${t.n}) ${constant(-1)}`],
      ['a select inside', (t) => sql`max(${t.n} + (SELECT 1))`],
      ['values inside', (t) => sql`max(${t.n} + (values row(1)))`],
      ['with inside', (t) => sql`group_concat(${t.n} with rollup)`],
      ['over inside', (t) => sql`group_concat(${t.n} order by row_number() over ())`],
    ])('keeps the limit of sql that proves no single row: %s', async (_, value) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await each((o) => first(third(o).select(({ t }: any) => ({ k: value(t) })))).catch(() => {});
      stop();

      expect(sent.split(' limit ').length - 1).toBe(1);
    });

    // Nothing of the operand is written, so no aggregate is left and the inner query has a row for each row it reads.
    it.each<[string, (t: any) => unknown]>([
      ['in([])', (t) => sql`max(${t.n})`.in([])],
      ['notIn([])', (t) => sql`max(${t.n})`.notIn([])],
      ["contains('')", (t) => (sql`max(${t.n})` as any).contains('')],
    ])('keeps the limit where an aggregate of sql is left out: %s', async (_, value) => {
      const rows = await each((o) =>
        many(
          linked(o)
            .select(({ t }: any) => ({ k: value(t) }))
            .limit(1),
        ),
      );

      expect(rows.map((row: any) => row.length)).toEqual([0, 1, 0, 1, 1]);
    });

    it.runIf(driver !== 'sqlite')('proves nothing by an aggregate of fn that is left out of having()', async () => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      // The database may refuse this statement: what is sent is read all the same.
      await each((o) =>
        first(
          third(o)
            .having((_: unknown, f: any) => f.count().in([]))
            .select(() => ({ k: sql`1` })),
        ),
      ).catch(() => {});
      stop();

      expect(sent).not.toBe('');
      expect(sent.split(' limit ').length - 1).toBe(1);
    });

    it('keeps the limit of sql over a column of the query outside alone', async () => {
      const rows = await root
        .from({ o: 'lo' })
        .select(({ o }: any) => ({
          r: many(
            root
              .from({ t: 'lt' })
              .where(({ t }: any) => t.g.eq(2))
              .select(() => ({ k: sql`max(${o.id})` }))
              .limit(1),
          ),
        }))
        .rows();

      expect(rows.map((row: any) => row.r.length)).toEqual([1]);
    });

    // The aggregate is of the query outside, or nobody can tell: the inner select has a row for each row it reads.
    it.each<[string, (o: any, f: any, t: any) => unknown]>([
      ['fn over a column written as text', (_, f) => f.max(sql`o.id`)],
      ['a count of a column written as text', (_, f) => f.count(sql`o.id`)],
      [
        'fn over a query that names the row outside in sql alone',
        (_, f) =>
          f.max(
            root
              .from({ p: 'lo' })
              .where(({ p }: any) => p.id.eq(1))
              .select(() => ({ x: sql`o.id` }))
              .limit(1)
              .asValue(),
          ),
      ],
      // An empty list and an empty text leave their operand out, and with it the column of the inner query.
      ['a count over in([]) of the own column', (o, f, t) => f.count(or(t.n.in([]), o.id.eq(2)))],
      ['a count over notIn([]) of the own column', (o, f, t) => f.count(or(t.n.notIn([]), o.id.eq(2)))],
      ["a count over contains('') of the own column", (o, f, t) => f.count(or((sql`${t.n}` as any).contains(''), o.id.eq(2)))],
      ['sql over in([]) of the own column', (o, _, t) => sql`count(${or(t.n.in([]), o.id.eq(2))})`],
      ["sql over contains('') of the own column", (o, _, t) => sql`count(${or((sql`${t.n}` as any).contains(''), o.id.eq(2))})`],
    ])('keeps the limit of fn that proves no single row: %s', async (_, value) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await root
        .from({ o: 'lo' })
        .select(({ o }: any) => ({
          r: many(
            root
              .from({ t: 'lt' })
              .where(({ t }: any) => t.g.eq(2))
              .select(({ t }: any, f: any) => ({ k: value(o, f, t) }))
              .limit(1),
          ),
        }))
        .rows()
        .then((rows: any) => expect(rows.map((row: any) => row.r.length)).toEqual([1]));
      stop();

      expect(sent.split(' limit ').length - 1).toBeGreaterThan(0);
    });

    const inside = (query: (o: any) => any) => () => each((o) => first(query(o)));

    // How many limits are sent: on MySQL, and elsewhere.
    it.each<[string, () => Promise<unknown>, number, number]>([
      ['one() of a count', inside((o) => third(o).select(count)), 0, 1],
      ['one() of sql', inside((o) => third(o).select(() => ({ k: sql`count(*)` }))), 0, 1],
      ['limit(1).offset(0)', () => each((o) => many(third(o).select(count).limit(1).offset(0))), 0, 1],
      ['limit(5)', () => each((o) => many(third(o).select(count).limit(5))), 1, 1],
      ['limit(0)', () => each((o) => many(third(o).select(count).limit(0))), 1, 1],
      ['an offset', () => each((o) => many(third(o).select(count).limit(1).offset(1))), 1, 1],
      [
        'groupBy()',
        inside((o) =>
          third(o)
            .groupBy(({ t }: any) => t.g)
            .select(count),
        ),
        1,
        1,
      ],
      ['no aggregate', inside((o) => third(o).select(({ t }: any) => ({ k: t.n }))), 1, 1],
      [
        'sql that is more than one call',
        inside((o) => third(o).select(({ t }: any) => ({ k: sql`coalesce(sum(${t.n}), 0)` }))),
        1,
        1,
      ],
      ['sql with a text behind the call', inside((o) => third(o).select(() => ({ k: sql`count(*) + 0` }))), 1, 1],
      ['sql of a count over a fraction', inside((o) => third(o).select(() => ({ k: sql`count(1.5)` }))), 1, 1],
      ['sql that begins with a number', inside((o) => third(o).select(() => ({ k: sql`max(1 + id)` }))), 1, 1],
      ['sql that ends with a number', inside((o) => third(o).select(() => ({ k: sql`max(id + 1)` }))), 1, 1],
      ['fn over a constant()', inside((o) => third(o).select((_: unknown, f: any) => ({ k: f.max(constant(1)) }))), 0, 1],
      ['sql inside fn', inside((o) => third(o).select(({ t }: any, f: any) => ({ k: f.max(sql`abs(${t.n})`) }))), 0, 1],
      [
        'a query in sql inside fn',
        inside((o) => third(o).select(({ t }: any, f: any) => ({ k: f.max(sql`(select ${t.n})`) }))),
        1,
        1,
      ],
      ['sql over a column of a joined table', inside((o) => joined(o).select(({ j }: any) => ({ k: sql`max(${j.n})` }))), 0, 1],
      ['the statement itself', () => root.from({ t: 'lt' }).select(count).limit(1).rows(), 1, 1],
    ])('leaves out a limit only beside one row for certain: %s', async (_, query, onMysql, elsewhere) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await query();
      stop();

      expect(sent.split(' limit ').length - 1).toBe(driver === 'mysql' ? onMysql : elsewhere);
    });

    // SQLite takes no aggregate that only `having` holds.
    it.runIf(driver !== 'sqlite')('takes one row for certain of an aggregate that only having() holds', async () => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      // The database may refuse this statement: what is sent is read all the same.
      await each((o) =>
        first(
          third(o)
            .having((_: unknown, f: any) => f.count().gte(0))
            .select(() => ({ k: sql`1` })),
        ),
      ).catch(() => {});
      stop();

      expect(sent).not.toBe('');
      expect(sent.split(' limit ').length - 1).toBe(driver === 'mysql' ? 0 : 1);
    });
  });

  // A secret is read by `reveal()`, and the aggregate of it is still one of the select's own column.
  it.runIf(driver !== 'sqlite')(
    'leaves out a limit beside an aggregate of a revealed column',
    async () => {
      const written = await migrated(driver, 'written', 'limit');

      try {
        const root = databaseOf(written.connections) as any;
        let sent = '';

        written.connections.onQuery((event) => void (sent = event.sql));
        await root
          .from({ o: 'written' })
          .select(({ o }: any) => ({
            r: root
              .from({ t: 'written' })
              .where(({ t }: any) => t.id.eq(o.id))
              .select(({ t }: any) => ({ k: sql`max(${t.token.reveal()})` }))
              .limit(1)
              .asValue(),
          }))
          .rows();

        expect(sent.split(' limit ').length - 1).toBe(driver === 'mysql' ? 0 : 1);
      } finally {
        await written.close();
      }
      // The migrations take longer than a query where the machine is busy.
    },
    60_000,
  );

  // SECURITY: every reader of a `with` gets the right rows.
  describe.each<[string, (d: any) => any]>([
    [
      'a value made in it',
      (d) => d.cte('r', (e: any) => e.from({ b: 'db' }).select(({ b }: any) => ({ id: b.id, own: coalesce(b.own, 0) }))),
    ],
    [
      'a limit',
      (d) =>
        d.cte('r', (e: any) =>
          e
            .from({ b: 'db' })
            .orderBy(({ b }: any) => b.id)
            .select(({ b }: any) => ({ id: b.id, own: b.own }))
            .limit(100),
        ),
    ],
    [
      'distinct()',
      (d) =>
        d.cte('r', (e: any) =>
          e
            .from({ b: 'db' })
            .select(({ b }: any) => ({ id: b.id, own: b.own }))
            .distinct(),
        ),
    ],
    [
      'a recursion',
      (d) =>
        d.recursiveCte('r', {
          start: (e: any) =>
            e
              .from({ b: 'db' })
              .where(({ b }: any) => b.id.eq(1))
              .select(({ b }: any) => ({ id: b.id, own: b.own })),
          next: (e: any) =>
            e
              .from({ r: 'r' })
              .innerJoin({ b: 'db' }, ({ r, b }: any) => b.id.gt(r.id))
              .select(({ b }: any) => ({ id: b.id, own: b.own })),
        }),
    ],
  ])('a column that another query compares, with %s', (_, named) => {
    // What `db` holds in `own`: 1, 2, 4, 2, 2, 3.
    const root = named(db);
    const fours = () =>
      root
        .from({ x: 'r' })
        .where(({ x }: any) => x.own.eq(4))
        .select(({ x }: any) => ({ own: x.own }));
    const values = async (query: any) => (await query.rows()).map((row: any) => row.own).sort();

    it('finds each value once', async () => {
      const every = () =>
        root
          .from({ y: 'r' })
          .select(({ y }: any) => ({ own: y.own }))
          .distinct();

      expect(await values(fours().unionAll(every))).toEqual([1, 2, 3, 4, 4]);
    });

    it('makes one group of each value', async () => {
      const groups = () =>
        root
          .from({ y: 'r' })
          .groupBy(({ y }: any) => y.own)
          .select(({ y }: any) => ({ own: y.own }));

      expect(await values(fours().unionAll(groups))).toEqual([1, 2, 3, 4, 4]);
    });

    it('finds the least', async () => {
      const least = () =>
        root
          .from({ y: 'r' })
          .orderBy(({ y }: any) => y.own)
          .select(({ y }: any) => ({ own: y.own }))
          .limit(3);

      expect(await values(fours().unionAll(least))).toEqual([1, 2, 2, 4]);
    });
  });

  it('looks a key up in the rows of a query with a name, and asks for a range of them in another query', async () => {
    const named = db.cte('made', (d: any) => d.from({ t: 'db' }).select(({ t }: any) => ({ id: t.id, num: coalesce(t.num, 0) })));
    const fourth = named
      .from({ m: 'made' })
      .where(({ m }: any) => m.id.eq(4))
      .orderBy(({ m }: any) => m.id)
      .select(({ m }: any) => ({ x: m.num }))
      .limit(1);
    const found = named
      .from({ b: 'db' })
      .leftJoin({ f: fourth }, ({ b, f }: any) => f.x.eq(b.num))
      .where(({ f }: any) => f.x.eq(1))
      .select(({ b }: any) => ({ id: b.id }));
    const later = named
      .from({ m: 'made' })
      .where(({ m }: any) => m.id.gt(2))
      .select(({ m }: any) => ({ id: m.id }));
    const rows = await named
      .from({ u: 'db' })
      .where(() => not(exists(found)))
      .select(({ u }: any) => ({ id: u.id }))
      .unionAll(() =>
        named
          .from({ u: 'db' })
          .where(() => not(exists(later)))
          .select(({ u }: any) => ({ id: u.id })),
      )
      .orderBy((r: any) => r.id)
      .rows();

    // Nothing has the num of 4 and is 1 at once, and some id is above 2: every row of the first part, none of the second.
    expect(rows).toEqual([1, 2, 3, 4, 5, 6].map((id) => ({ id })));
  });

  it('reads a query with a name through another one, from two queries put together', async () => {
    const columns = (t: any, own = t.own) => ({ id: t.id, num: t.num, own });
    const root = db
      .cte('some', (d: any) =>
        d
          .from({ b: 'db' })
          .select(({ b }: any) => columns(b))
          .except((e: any) => e.from({ a: 'da' }).select(({ a }: any) => columns(a))),
      )
      .cte('linked', (d: any) =>
        d
          .from({ s: 'some' })
          .innerJoin({ t: 'some' }, ({ s, t }: any) => t.num.eq(s.id))
          .select(({ s, t }: any) => columns(s, t.own)),
      );
    const beside = root
      .from({
        k: root
          .from({ l: 'linked' })
          .where(({ l }: any) => l.id.eq(2))
          .select(({ l }: any) => ({ x: coalesce(l.num, 2) })),
      })
      .leftJoin({ b: 'db' }, ({ k, b }: any) => k.x.eq(b.num))
      .select((_: unknown, fn: any) => ({ n: fn.count() }))
      .asValue();
    const rows = await root
      .from({ u: 'some' })
      .where(() => beside.gt(1))
      .select(({ u }: any) => ({ id: u.id, x: u.num }))
      .except(() =>
        root
          .from({ u: 'linked' })
          .where(({ u }: any) =>
            not(
              coalesce(u.num, 1).in(
                root
                  .from({ s: 'some' })
                  .rightJoin(
                    { l: root.from({ l2: 'linked' }).select(({ l2 }: any) => ({ x: coalesce(u.num, 0), k: l2.id })) },
                    ({ s, l }: any) => l.x.eq(s.num),
                  )
                  .where(({ l }: any) => l.x.eq(2))
                  .select(({ s }: any) => ({ x: s.num })),
              ),
            ),
          )
          .select(({ u }: any) => ({ id: u.id, x: u.num })),
      )
      .orderBy((r: any) => r.id)
      .rows();

    // `linked` has 1, 2 (three times) and 3; 1 is not in the list of twos.
    expect(rows).toEqual([
      { id: 2, x: 2 },
      { id: 3, x: 2 },
      { id: 4, x: null },
      { id: 5, x: 2 },
      { id: 6, x: 1 },
    ]);
  });

  it('takes queries put together for a list in the sql of the app', async () => {
    const one = () =>
      db
        .from({ a: 'ou' })
        .where(({ a }: any) => a.id.eq(1))
        .select(({ a }: any) => ({ x: a.id }));
    const none = () =>
      db
        .from({ b: 'ob' })
        .where(({ b }: any) => b.id.gt(100))
        .select(({ b }: any) => ({ x: b.id }));
    const rows = await db
      .from({ u: 'ou' })
      .where(({ u }: any) => sql`${u.id} in ${one().except(none)}`)
      .select(({ u }: any) => ({ id: u.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  /** A query of `oj` that never finds a row, also where it names the row outside. */
  const none = (named: (x: any) => unknown = (x) => x.id.gt(0)) =>
    db
      .from({ x: 'oj' })
      .where(({ x }: any) => and(x.id.in([]), named(x) as any))
      .select(({ x }: any) => ({ id: x.id }));

  // SECURITY: a condition on a foreign key holds where the `on` of the join never does.
  it.each<[string, (on: any) => any]>([
    ['in([])', ({ j }) => j.id.in([])],
    ['in([]) beside a key', ({ a, j }) => and(j.id.eq(a.id), j.id.in([]))],
    ['in([]) twice', ({ j }) => or(j.id.in([]), j.ref.in([]))],
    ['not(notIn([]))', ({ j }) => not(j.id.notIn([]))],
    ["not(contains(''))", ({ j }) => not(j.t.contains(''))],
    ['constant(false)', () => constant(false)],
    ['not(constant(true))', () => not(constant(true) as any)],
    ['a constant() of NULL that is not NULL', () => (constant(null) as any).isNotNull()],
    ['exists() of no row that names the join', ({ j }) => exists(none((x) => x.id.eq(j.id)))],
    ['in() of a query of no row that names the join', ({ j }) => j.id.in(none((x) => x.id.eq(j.id)))],
    ['the value of a query of no row', ({ j }) => j.id.eq(none().limit(1).asValue())],
    [
      'the value of a query that finds no row by its data',
      ({ j }) =>
        j.id.eq(
          db
            .from({ x: 'oj' })
            .where(({ x }: any) => x.id.eq(99))
            .select(({ x }: any) => ({ id: x.id }))
            .limit(1)
            .asValue(),
        ),
    ],
    [
      'the value of a query with limit(0)',
      ({ j }) =>
        j.id.eq(
          db
            .from({ x: 'oj' })
            .select(({ x }: any) => ({ id: x.id }))
            .limit(0)
            .asValue(),
        ),
    ],
  ])('keeps every condition of where() where the on of a left join never holds: %s', async (_, on) => {
    const chosen = () =>
      db
        .from({ a: 'ou' })
        .leftJoin({ j: 'oj' }, on)
        .where(({ a, j }: any) => or(a.n.eq(5), j.ref.eq(1)))
        .select(({ a }: any) => ({ id: a.id }));

    expect(await chosen().rows()).toEqual([{ id: 1 }]);
    expect(
      await db
        .from({ u: 'ou' })
        .where(({ u }: any) => u.id.in(chosen()))
        .select(({ u }: any) => ({ id: u.id }))
        .rows(),
    ).toEqual([{ id: 1 }]);
  });

  // SECURITY: the same where two values of one column, which no row can hold together, say that the `on` never holds.
  const chosen = (from: any) =>
    from
      .where(({ a, j }: any) => or(a.n.eq(5), j.ref.eq(1)))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();

  it.each<[string, (on: any) => any]>([
    ['two values of the key', ({ j }) => and(j.id.eq(1), j.id.eq(2))],
    ['a range without a value', ({ j }) => and(j.ref.gt(5), j.ref.lt(1))],
    ['in() beside another value', ({ j }) => and(j.ref.eq(1), j.ref.in([2]))],
    ['not(or()) of two values', ({ j }) => not(or(j.ref.ne(1), j.ref.ne(2)))],
    ['or() of two such pairs', ({ j }) => or(and(j.id.eq(1), j.id.eq(2)), and(j.ref.eq(1), j.ref.eq(2)))],
    ['a boolean column beside its value', ({ j }) => and(j.flag.eq(true), not(j.flag))],
    ['more digits than a decimal column has', ({ j }) => j.d.eq('10000')],
    ['in() of more digits than a decimal column has', ({ j }) => j.d.in(['10000', '20000'])],
    ['a value that rounds beyond a decimal column', ({ j }) => j.d.eq('9999.999')],
  ])('keeps every condition of where() where the values of an on leave no row: %s', async (_, on) => {
    expect(await chosen(db.from({ a: 'ou' }).leftJoin({ j: 'od' }, on))).toEqual([{ id: 1 }]);
  });

  // SECURITY: a value beside a column that the on makes equal to another one counts for that one too.
  it('keeps every condition of where() where a value of an on contradicts one of where() across columns', async () => {
    const rows = await db
      .from({ a: 'ou' })
      .innerJoin({ k: 'od' }, ({ k }: any) => sql`${k.id} = ${k.id}`)
      .leftJoin({ j: 'od' }, ({ j, k }: any) => and(j.id.eq(2), j.id.eq(k.id)))
      .where(({ a, j, k }: any) => and(k.id.eq(1), or(a.n.eq(5), j.ref.eq(1))))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  const referring = (value: number) =>
    db
      .from({ k: 'od' })
      .where(({ k }: any) => k.ref.eq(value))
      .select((_: unknown, fn: any) => ({ n: fn.count() }));

  it.each<[string, (x: any) => any]>([
    ['two values of one column', (x) => and(x.ref.eq(1), x.ref.eq(2))],
    ['not(exists()) of rows that are there', () => not(exists(referring(1)))],
    ['a count that is zero', () => referring(1).asValue().eq(0)],
  ])('keeps every condition of where() beside a joined query that %s empties', async (_, condition) => {
    for (const shape of [(q: any) => q.distinct(), (q: any) => q.limit(5), (q: any) => q]) {
      const none = shape(
        db
          .from({ x: 'od' })
          .where(({ x }: any) => condition(x))
          .select(({ x }: any) => ({ id: x.id, ref: x.ref })),
      );

      expect(await chosen(db.from({ a: 'ou' }).leftJoin({ j: none }, ({ a, j }: any) => j.id.eq(a.id)))).toEqual([{ id: 1 }]);
    }
  });

  // SECURITY: needed for the right rows of a list that an on asks for.
  it.runIf(driver === 'mysql')('tells MySQL not to hash in a list that the on of an outer join asks for', async () => {
    const list = () =>
      db
        .from({ x: 'od' })
        .innerJoin({ y: 'od' }, ({ x, y }: any) => y.id.eq(x.id))
        .select(({ x }: any) => ({ id: x.id }));
    const hints = async (type: 'leftJoin' | 'innerJoin') => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await db
        .from({ a: 'ou' })
        [type]({ j: 'od' }, ({ j }: any) => j.id.in(list()))
        .select(({ a }: any) => ({ id: a.id }))
        .rows();
      stop();

      return sent.split('NO_BNL()').length - 1;
    };

    expect(await hints('leftJoin')).toBe(1);
    expect(await hints('innerJoin')).toBe(0);
  });

  // SECURITY: needed for the right rows of a query left of in().
  it.runIf(driver === 'mysql')('keeps MySQL from turning in() with a query on its left into a join', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    await db
      .from({ u: 'ou' })
      .where(({ u }: any) =>
        db
          .from({ b: 'three' })
          .where(({ b }: any) => b.id.eq(u.id))
          .select(({ b }: any) => ({ x: b.d }))
          .limit(1)
          .asValue()
          .in(db.from({ a: 'two' }).select(({ a }: any) => ({ x: a.d }))),
      )
      .select(({ u }: any) => ({ id: u.id }))
      .rows();
    stop();

    // The value on the left is hidden on its own; the in() around it as well.
    expect(sent).toContain('where if(true, if(true, ');
  });

  it.runIf(driver === 'mysql')('hides a value beside a column that the on compares with another one', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    await db
      .from({ a: 'ou' })
      .leftJoin({ x: 'od' }, ({ a, x }: any) => and(x.id.eq(a.id), x.id.eq(1), x.ref.eq(1)))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();
    stop();

    expect(sent).toContain('`x`.`id` = `a`.`id` and if(rand() < 0, null, `x`.`id` = ?) and `x`.`ref` = ?');
  });

  it.runIf(driver === 'mysql')('leaves one comparison of a column bare in the ons of a statement', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    await db
      .from({ a: 'ou' })
      .leftJoin({ x: 'od' }, ({ a, x }: any) => and(x.id.eq(a.id), x.ref.eq(1), x.d.eq('1.50')))
      .leftJoin({ j: 'od' }, ({ x, j }: any) => and(j.id.eq(x.id), j.ref.in([1, 2])))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();
    stop();

    // A column beside a column carries the index of a join and stays.
    expect(sent).toContain('`x`.`id` = `a`.`id` and `x`.`ref` = ? and if(rand() < 0, null, `x`.`d` = ?)');
    expect(sent).toContain('`j`.`id` = `x`.`id` and if(rand() < 0, null, `j`.`ref` in (?, ?))');
  });

  it('keeps every condition of where() where an inner join that a right join follows never holds', async () => {
    const rows = await db
      .from({ b: 'ob' })
      .innerJoin({ j: 'oj' }, ({ j }: any) => j.id.in([]))
      .rightJoin({ a: 'ou' }, ({ a, b }: any) => b.id.eq(a.id))
      .where(({ a, j }: any) => or(a.n.eq(5), j.ref.eq(1)))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  it('takes one row in a delete whose condition has a join that never holds', async () => {
    const root = databaseOf(connections.get<any>()) as any;

    await root.deleteFrom('dw').all().run();
    await root
      .insertInto('dw')
      .values([1, 2, 3].map((id) => ({ id, own: id })))
      .run();
    await root
      .deleteFrom('dw')
      .where((w: any) =>
        w.id.in(
          root
            .from({ a: 'ou' })
            .leftJoin({ j: 'oj' }, ({ j }: any) => j.id.in([]))
            .where(({ a, j }: any) => or(a.n.eq(5), j.ref.eq(1)))
            .select(({ a }: any) => ({ id: a.id }))
            .limit(10),
        ),
      )
      .run();

    expect(
      await root
        .from({ w: 'dw' })
        .orderBy(({ w }: any) => w.id)
        .select(({ w }: any) => ({ id: w.id }))
        .rows(),
    ).toEqual([{ id: 2 }, { id: 3 }]);
  });

  /** A joined query that finds no row. */
  const empty: Record<string, () => any> = {
    'in([]) and a limit': () =>
      db
        .from({ x: 'oj' })
        .where(({ x }: any) => x.id.in([]))
        .select(({ x }: any) => ({ id: x.id, ref: x.ref }))
        .limit(10),
    'in([]) and a constant()': () =>
      db
        .from({ x: 'oj' })
        .where(({ x }: any) => x.id.in([]))
        .select(({ x }: any) => ({ id: x.id, ref: x.ref, one: constant(1) })),
    'an inner join that never holds, and a limit': () =>
      db
        .from({ x: 'oj' })
        .innerJoin({ y: 'oj' }, ({ y }: any) => y.id.in([]))
        .select(({ x }: any) => ({ id: x.id, ref: x.ref }))
        .limit(10),
    'having() that never holds, and a limit': () =>
      db
        .from({ x: 'oj' })
        .groupBy(({ x }: any) => [x.id, x.ref])
        .having(({ x }: any) => x.id.in([]))
        .select(({ x }: any) => ({ id: x.id, ref: x.ref }))
        .limit(10),
    'limit(0)': () =>
      db
        .from({ x: 'oj' })
        .select(({ x }: any) => ({ id: x.id, ref: x.ref }))
        .limit(0),
    'limit(0) under a name': () =>
      db
        .cte('nothing', (d: any) =>
          d
            .from({ x: 'oj' })
            .select(({ x }: any) => ({ id: x.id, ref: x.ref }))
            .limit(0),
        )
        .from({ n: 'nothing' })
        .select(({ n }: any) => ({ id: n.id, ref: n.ref })),
  };

  it.each(Object.keys(empty))('keeps every condition of where() beside a joined query of no row: %s', async (name) => {
    const rows = await db
      .from({ a: 'ou' })
      .leftJoin({ d: empty[name]!() }, ({ a, d }: any) => d.id.eq(a.id))
      .where(({ a, d }: any) => or(a.n.eq(5), d.ref.eq(1)))
      .select(({ a }: any) => ({ id: a.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  it.runIf(driver === 'mysql').each(['limit(0)', 'limit(0) under a name'])(
    'writes a query of no row beside an outer join with an offset past every row: %s',
    async (name) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await db
        .from({ a: 'ou' })
        .leftJoin({ d: empty[name]!() }, ({ a, d }: any) => d.id.eq(a.id))
        .where(({ a, d }: any) => or(a.n.eq(5), d.ref.eq(1)))
        .select(({ a }: any) => ({ id: a.id }))
        .rows();
      stop();

      expect(sent).toContain('limit 1 offset 18446744073709551615');
    },
  );

  it('leaves a list without a value as cheap as it is where no join may drop its rows', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    await db
      .from({ x: 'oj' })
      .where(({ x }: any) => x.id.in([]))
      .select(({ x }: any) => ({ id: x.id }))
      .rows();
    stop();

    expect(sent).toContain('1 = 0');
  });

  /** Four values of `m` from the five rows that `from` chooses. */
  const counted: Record<string, (from: any) => any> = {
    'a group': (from) => from.groupBy(({ g }: any) => g.m).select(({ g }: any) => ({ m: g.m })),
    'distinct()': (from) => from.select(({ g }: any) => ({ m: g.m })).distinct(),
  };

  it.each(Object.keys(counted))('counts what %s gives before an offset in exists()', async (name) => {
    const groups = (to: unknown = 4) => counted[name]!(db.from({ g: 'og' }).where(({ g }: any) => g.m.lte(to)));
    const ids = async (condition: (u: any) => unknown) =>
      (
        await db
          .from({ u: 'ou' })
          .where(({ u }: any) => condition(u))
          .orderBy(({ u }: any) => u.id)
          .select(({ u }: any) => ({ id: u.id }))
          .rows()
      ).map((row: any) => row.id);
    const past = () => groups().offset(4);
    const last = () => groups().offset(3);

    expect(await ids(() => exists(past()))).toEqual([]);
    expect(await ids(() => not(exists(past())))).toEqual([1, 2, 3]);
    expect(await ids(() => exists(last()))).toEqual([1, 2, 3]);
    // Also a query that names the row outside: one of each value of `m` for the rows of `u`.
    expect(await ids((u) => exists(groups(u.id).offset(2)))).toEqual([3]);
    const joined = await db
      .from({ u: 'ou' })
      .leftJoin({ j: 'oj' }, ({ u, j }: any) => and(j.id.eq(u.id), exists(past())))
      .orderBy(({ u }: any) => u.id)
      .select(({ j }: any) => ({ id: j.id }))
      .rows();

    expect(joined).toEqual([{ id: null }, { id: null }, { id: null }]);

    const root = databaseOf(connections.get<any>()) as any;

    await root.deleteFrom('dw').all().run();
    await root
      .insertInto('dw')
      .values([1, 2].map((id) => ({ id, own: id })))
      .run();
    await root
      .deleteFrom('dw')
      .where((w: any) => and(w.id.eq(1), exists(past())))
      .run();
    expect(
      await root
        .from({ w: 'dw' })
        .select(({ w }: any) => ({ id: w.id }))
        .rows(),
    ).toHaveLength(2);
  });

  // NULL left of `in` is nobody's match, also where no row is found for it.
  it('takes no row whose value beside a list of constant() values is missing', async () => {
    const found = (l: any) =>
      db
        .from({ a: 'ot' })
        .where(({ a }: any) => a.n.eq(l.p))
        .orderBy(({ a }: any) => a.id)
        .select(() => ({ x: constant(1) }))
        .limit(1)
        .asValue()
        .in(db.from({ b: 'ox' }).select(() => ({ x: constant(1) })));
    const ids = async (condition: (l: any) => unknown) =>
      (
        await db
          .from({ l: 'ow' })
          .where(({ l }: any) => condition(l))
          .orderBy(({ l }: any) => l.id)
          .select(({ l }: any) => ({ id: l.id }))
          .rows()
      ).map((row: any) => row.id);

    expect(await ids(found)).toEqual([3, 5, 7]);
    expect(await ids((l) => or(l.id.eq(0), found(l)))).toEqual([3, 5, 7]);
    expect(await ids((l) => not(found(l)))).toEqual([]);

    const root = databaseOf(connections.get<any>()) as any;

    await root.deleteFrom('dw').all().run();
    await root
      .insertInto('dw')
      .values([1, 2, 3, 4, 5, 6, 7].map((id) => ({ id, own: id })))
      .run();
    await root
      .deleteFrom('dw')
      .where((w: any) =>
        w.id.in(
          root
            .from({ l: 'ow' })
            .where(({ l }: any) => found(l))
            .select(({ l }: any) => ({ id: l.id })),
        ),
      )
      .run();
    expect(
      await root
        .from({ w: 'dw' })
        .orderBy(({ w }: any) => w.id)
        .select(({ w }: any) => ({ id: w.id }))
        .rows(),
    ).toEqual([1, 2, 4, 6].map((id) => ({ id })));
  });

  it('gives each row once where exists() stands in the on of an inner join that a right join follows', async () => {
    const rows = await db
      .from({ u: 'ou' })
      .innerJoin({ j: 'ob' }, ({ u, j }: any) =>
        and(
          j.id.eq(u.id),
          exists(
            db
              .from({ a: 'oa' })
              .where(({ a }: any) => a.n.gt(0))
              .select(({ a }: any) => ({ x: a.id })),
          ),
        ),
      )
      .rightJoin({ r: 'ou' }, ({ u, r }: any) => r.id.eq(u.id))
      .orderBy(({ r }: any) => r.id)
      .select(({ j, r }: any) => ({ j: j.id, r: r.id }))
      .rows();

    expect(rows).toEqual([1, 2, 3].map((id) => ({ j: id, r: id })));
  });

  it('gives each row once where exists() that names its row stands in the on before a right join', async () => {
    const rows = await db
      .from({ a: 'ow' })
      .innerJoin({ t: 'ot' }, ({ t }: any) =>
        exists(
          db
            .from({ m: 'om' })
            .where(({ m }: any) => and(m.team.eq(t.id), m.b))
            .select(({ m }: any) => ({ id: m.id })),
        ),
      )
      .rightJoin({ r: 'ow' }, ({ a, r }: any) => r.p.eq(a.id))
      .select(({ r }: any) => ({ id: r.id }))
      .rows();

    // Every row with a `p` beside each of the two teams that are chosen, and the row without one once.
    expect(rows).toHaveLength(13);
  });

  // A constant in the text must stay one operand beside `in`.
  it.each<[string, () => any, number]>([
    ['not in()', () => (constant(true) as any).notIn([false, true]), 0],
    ['in()', () => (constant(true) as any).in([true]), 5],
    ['in() of a query', () => (constant(true) as any).in(db.from({ m: 'om' }).select(({ m }: any) => ({ b: m.b }))), 5],
    ['a comparison', () => (constant(false) as any).eq(constant(false)), 5],
  ])('keeps a constant() truth value of a joined query whole beside %s', async (_, condition, count) => {
    const joined = db
      .from({ x: 'oj' })
      .where(condition)
      .select(({ x }: any) => ({ id: x.id, ref: x.ref }));
    const rows = await db
      .from({ a: 'ou' })
      .leftJoin({ d: joined }, ({ a, d }: any) => d.id.eq(a.id))
      .select(({ d }: any) => ({ id: d.id }))
      .rows();

    expect(rows.filter((row: any) => row.id !== null)).toHaveLength(count === 0 ? 0 : 3);
  });

  /** `oh` joined to a query of `oh` with a join of its own, without the row that names the `a` of the row outside. */
  const twice = (u: any, second: 'leftJoin' | 'innerJoin' = 'leftJoin', and_?: unknown) =>
    db
      .from({ a: 'oh' })
      [second](
        {
          q: db
            .from({ b: 'oh' })
            [second]({ d: 'oh' }, ({ b, d }: any) => d.a.eq(b.a))
            .select(({ b }: any) => ({ y: b.a })),
        },
        ({ a, q }: any) => q.y.eq(a.a),
      )
      .where(({ a }: any) => (and_ ? and(a.id.ne(u.a), and_ as any) : a.id.ne(u.a)))
      .select(({ a }: any) => ({ x: a.id }));
  const count = (query: any) =>
    db
      .from({ r: query })
      .select((_: unknown, fn: any) => ({ n: fn.count() }))
      .asValue();

  // SECURITY: each row once, where a join is run for each row outside.
  it('counts the rows of a query that joins twice for each row outside', async () => {
    const rows = await db
      .from({ u: 'oh' })
      .orderBy(({ u }: any) => u.id)
      .select(({ u }: any) => ({ id: u.id, n: count(twice(u)) }))
      .rows();

    expect(rows).toEqual([
      { id: 1, n: 1 },
      { id: 2, n: 2 },
    ]);
  });

  it('counts the rows of a query that joins a query with a name for each row outside', async () => {
    const named = () =>
      db
        .from({ b: 'oh' })
        .leftJoin({ d: 'oh' }, ({ b, d }: any) => d.a.eq(b.a))
        .select(({ b }: any) => ({ y: b.a }));
    const rows = await db
      .from({ u: 'oh' })
      .orderBy(({ u }: any) => u.id)
      .select(({ u }: any) => ({
        id: u.id,
        n: count(
          db
            .cte('n', named)
            .from({ a: 'oh' })
            .leftJoin({ q: 'n' }, ({ a, q }: any) => q.y.eq(a.a))
            .where(({ a }: any) => a.id.ne(u.a))
            .select(({ a }: any) => ({ x: a.id })),
        ),
      }))
      .rows();

    expect(rows).toEqual([
      { id: 1, n: 1 },
      { id: 2, n: 2 },
    ]);
  });

  it.runIf(driver === 'mysql')(
    'tells MySQL not to hash in the selects of a query that joins twice for each row outside',
    async () => {
      const sent = async (query: any) => {
        let text = '';
        const stop = connections.onQuery((event) => void (text = event.sql));

        await query.rows();
        stop();

        return text;
      };
      const hints = async (condition: (u: any) => unknown) =>
        (
          await sent(
            db
              .from({ u: 'oh' })
              .where(({ u }: any) => condition(u))
              .select(({ u }: any) => ({ id: u.id })),
          )
        ).split('NO_BNL()').length - 1;

      expect(await hints((u) => exists(twice(u)))).toBe(2);
      expect(await hints((u) => u.id.in(twice(u)))).toBe(2);
      expect(await hints((u) => count(twice(u)).gt(0))).toBe(3);
      // The app's SQL may name the row outside.
      expect(await hints(() => exists(twice({ a: 0 }, 'leftJoin', sql`u.id > 0`)))).toBe(2);
      // A query may run for each row also where it names none.
      expect(await hints((u) => u.id.in(twice({ a: 0 })))).toBe(2);
      // It writes a joined query of one table into the query around it.
      const one = () => db.from({ b: 'oh' }).select(({ b }: any) => ({ y: b.a }));

      expect(
        await hints((u) =>
          exists(
            db
              .from({ a: 'oh' })
              .leftJoin({ q: one() }, ({ a, q }: any) => q.y.eq(a.a))
              .leftJoin({ r: one() }, ({ q, r }: any) => r.y.eq(q.y))
              .where(({ a }: any) => a.id.ne(u.a))
              .select(({ a }: any) => ({ x: a.id })),
          ),
        ),
      ).toBe(3);
      // No outer join, or one join alone.
      expect(await hints((u) => exists(twice(u, 'innerJoin')))).toBe(0);
      expect(
        await hints((u) =>
          exists(
            db
              .from({ a: 'oh' })
              .leftJoin({ b: 'oh' }, ({ a, b }: any) => b.a.eq(a.a))
              .where(({ a }: any) => a.id.eq(u.id))
              .select(({ a }: any) => ({ x: a.id })),
          ),
        ),
      ).toBe(0);
      expect((await sent(twice({ a: 0 }))).includes('NO_BNL')).toBe(false);
      // One hint comment in a select, which is all that MySQL reads.
      const root = db.recursiveCte('t', {
        start: (e: any) => e.from({ a: 'oh' }).select(({ a }: any) => ({ id: a.id })),
        next: (e: any) => e.from({ t: 't' }).select(({ t }: any) => ({ id: t.id })),
      });
      const tree = root
        .from({ u: 'oh' })
        .where(({ u }: any) => and(exists(twice(u)), u.id.in(root.from({ t: 't' }).select(({ t }: any) => ({ id: t.id })))))
        .select(({ u }: any) => ({ id: u.id }));

      expect(await sent(tree)).not.toMatch(/\/\*\+[^*]*\*\/\s*\/\*\+/);
    },
  );

  // SECURITY: an `or` over a side that a left join can leave empty keeps its condition, also where the key of the row is known.
  const joined = () => db.from({ a: 'ou' }).leftJoin({ j: 'oj' }, ({ a, j }: any) => j.id.eq(a.id));
  const either = ({ a, j }: any) => or(a.n.eq(9), j.ref.eq(1));
  const ids = ({ a }: any) => ({ id: a.id });
  const flat = () => joined().select(({ a, j }: any) => ({ id: a.id, n: a.n, ref: j.ref }));
  const keyed = (query: any, key: number) => query.where(({ q }: any) => q.id.eq(key));
  const ofFlat = ({ q }: any) => or(q.n.eq(9), q.ref.eq(1));

  it.each<[string, (key: number) => any]>([
    [
      'in where()',
      (key) =>
        joined()
          .where(({ a }: any) => a.id.eq(key))
          .where(either)
          .select(ids),
    ],
    [
      'under not()',
      (key) =>
        joined()
          .where(({ a }: any) => a.id.eq(key))
          .where(({ a, j }: any) => not(and(a.n.eq(1), j.ref.ne(1))))
          .select(ids),
    ],
    [
      'in the SQL of the app',
      (key) =>
        joined()
          .where(({ a }: any) => a.id.eq(key))
          .where(({ a, j }: any) => sql`(${a.n} = ${9} or ${j.ref} = ${1})`)
          .select(ids),
    ],
    [
      'in the on of a later inner join',
      (key) =>
        joined()
          .innerJoin({ z: 'ou' }, ({ a, j, z }: any) => and(z.id.eq(a.id), either({ a, j })))
          .where(({ a }: any) => a.id.eq(key))
          .select(ids),
    ],
    [
      'beside a right join',
      (key) =>
        db
          .from({ j: 'oj' })
          .rightJoin({ a: 'ou' }, ({ a, j }: any) => j.id.eq(a.id))
          .where(({ a }: any) => a.id.eq(key))
          .where(either)
          .select(ids),
    ],
    [
      'over a query that joins so',
      (key) =>
        keyed(db.from({ q: flat() }), key)
          .where(ofFlat)
          .select(({ q }: any) => ({ id: q.id })),
    ],
    [
      'over a query with a name that joins so',
      (key) =>
        db
          .cte('q', flat)
          .from('q')
          .where((q: any) => and(q.id.eq(key), or(q.n.eq(9), q.ref.eq(1))))
          .select((q: any) => ({ id: q.id })),
    ],
    [
      'in a query put together',
      (key) =>
        joined()
          .where(({ a }: any) => a.id.eq(key))
          .where(either)
          .select(ids)
          .unionAll((d: any) =>
            d
              .from({ a: 'ou' })
              .where(({ a }: any) => a.id.eq(99))
              .select(ids),
          ),
    ],
    [
      'in a query inside a condition that asks the row outside',
      (key) =>
        joined()
          .where(({ a }: any) => a.id.eq(key))
          .where(({ j }: any) =>
            exists(
              db
                .from({ m: 'oh' })
                .where(({ m }: any) => or(m.a.eq(9), j.ref.eq(1)))
                .select(({ m }: any) => ({ id: m.id })),
            ),
          )
          .select(ids),
    ],
    [
      'where the on compares two values',
      (key) =>
        db
          .from({
            x: db.from({ a: 'ou' }).select(({ a }: any) => ({ id: a.id, n: a.n, c: constant(1), d: constant(2) })),
          })
          .leftJoin({ y: 'oj' }, ({ x, y }: any) => and(y.ref.eq(x.c), y.ref.eq(x.d)))
          .where(({ x }: any) => x.id.eq(key))
          .where(({ x, y }: any) => or(x.n.eq(key === 1 ? 5 : 9), y.ref.eq(1)))
          .select(({ x }: any) => ({ id: x.id })),
    ],
  ])('keeps an or() over a side that a join can leave empty, %s', async (_, query) => {
    expect(await query(1).rows()).toEqual([{ id: 1 }]);
    expect(await query(2).rows()).toEqual([]);
  });

  // A page goes on with an `or` over what the list is ordered by.
  it('goes on after a cursor that is ordered by a side a join can leave empty', async () => {
    const encrypter = testEncrypter();
    const list = (key: number) =>
      joined()
        .where(({ a }: any) => a.id.eq(key))
        .select(({ a, j }: any) => ({ x: j.ref, id: a.id }));
    // The row of key 2 has no `ref`, which comes after every value.
    const first = await cursorPaginate(
      joined().select(({ a, j }: any) => ({ x: j.ref, id: a.id })),
      {
        column: 'x',
        perPage: 1,
        encrypter,
      },
    );
    const next = await cursorPaginate(list(2), { column: 'x', cursor: first.meta.nextCursor!, encrypter });

    expect(next.data).toEqual([{ x: null, id: 2 }]);
  });

  // The comparison and not the `or` around it: one over the other side keeps its index.
  it.runIf(driver === 'mysql')('hides only what asks a side that a join can leave empty', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    await joined()
      .where(either)
      .where(({ a }: any) => or(a.n.eq(1), a.n.eq(2)))
      .select(ids)
      .rows();
    stop();

    expect(sent).toContain('where ((`a`.`n` = ? or if(rand() < 0, null, `j`.`ref` = ?)) and (`a`.`n` = ? or `a`.`n` = ?))');
  });

  // `rand()` stands only in a select that runs once, which the rows of an update need.
  it.runIf(driver === 'mysql')('hides with rand() only in a select that runs once', async () => {
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));
    const inner = () => joined().where(either).select(ids);

    await db
      .from({ d: inner() })
      .select(({ d }: any) => ({ id: d.id }))
      .rows();

    expect(sent).toContain('if(rand() < 0, null, `j`.`ref` = ?)');

    await db
      .from({ o: 'oa' })
      .where(({ o }: any) => o.id.in(inner()))
      .select(({ o }: any) => ({ id: o.id }))
      .rows();
    stop();

    expect(sent).toContain('if(connection_id() < 0, null, `j`.`ref` = ?)');
  });

  // SECURITY: a value in one `on` reaches a column that another `on` compares with its own.
  it('keeps the answer where a value of an on reaches a column that another on compares', async () => {
    const rows = await db
      .from({ a: 'ot' })
      .leftJoin({ x: 'ow' }, ({ a, x }: any) => x.id.eq(a.id))
      .leftJoin({ j: 'om' }, ({ x }: any) => x.id.eq(2))
      .where(({ a }: any) => a.id.eq(1))
      .select(({ j }: any) => ({ team: j.team }))
      .rows();

    expect(rows).toEqual([{ team: null }]);
  });

  // SECURITY: a write gets all of its rows, also where a comparison is hidden.
  it('writes every row where exists() asks an or() over a side that a join can leave empty', async () => {
    const root = databaseOf(connections.get<any>()) as any;
    // It reads the written table, of which MySQL has a copy.
    const found = root
      .from({ x: 'od' })
      .leftJoin({ y: 'ou' }, ({ x, y }: any) => y.id.eq(x.ref))
      .where(({ x, y }: any) => or(y.n.gt(x.id), y.n.gt(0)))
      .select(({ x }: any) => ({ id: x.id }));
    const written = await root
      .update('ou')
      .set((o: any) => ({ n: o.n }))
      .where((o: any) => and(o.id.ne(99), exists(found)))
      .run();

    expect(written).toBe(OU.length);
  });

  /** The query as it is, under a name, under one that another reads twice, and as the start of a recursion that finds nothing more. */
  const forms: Record<string, (query: () => any) => () => any> = {
    'as it is': (query) => query,
    'under a name': (query) => () =>
      db
        .cte('named', query)
        .from({ n: 'named' })
        .select(({ n }: any) => ({ x: n.x })),
    'under a name read by another': (query) => () =>
      db
        .cte('named', query)
        .cte('all', (d: any) => d.from('named').unionAll((e: any) => e.from('named')))
        .from('all'),
    'in a recursion': (query) => () =>
      db
        .recursiveCte('named', { start: query, next: (d: any) => d.from({ n: 'named' }).select(({ n }: any) => ({ x: n.x })) })
        .from('named'),
  };

  it.each(Object.keys(lists).flatMap((name) => Object.keys(forms).map((form) => [name, form] as const)))(
    'answers the same for %s wherever it is asked, %s',
    async (name, form) => {
      const [plain, values] = lists[name]!;
      const query = forms[form]!(plain);
      const among = (of: any) =>
        read(query())
          .where(({ q }: any) => q.x.eq(of))
          .select(({ q }: any) => ({ x: q.x }));
      const has = (value: Value) => values.some((one) => one !== null && one === value);
      const conditions: [string, (u: any) => any, (n: Value) => boolean | null][] = [
        ['in()', (u) => u.n.in(query()), (n) => isIn(n, values)],
        ['not(in())', (u) => not(u.n.in(query())), (n) => negated(isIn(n, values))],
        ['exists()', (u) => exists(among(u.n)), has],
        ['not(exists())', (u) => not(exists(among(u.n))), (n) => !has(n)],
      ];
      const got: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};

      for (const [label, condition, holds] of conditions) {
        const chosen = OU.filter(({ n }) => holds(n) === true).map(({ id }) => id);
        const matched = OU.map(({ id, n }) => (holds(n) === true ? id : null));
        const joined = (from: any) =>
          from
            .orderBy(({ u }: any) => u.id)
            .select(({ j }: any) => ({ id: j.id }))
            .rows();
        const on = ({ u, j }: any) => and(j.id.eq(u.id), condition(u));

        got[`${label} in where()`] = await db
          .from({ u: 'ou' })
          .where(({ u }: any) => condition(u))
          .orderBy(({ u }: any) => u.id)
          .select(({ u }: any) => ({ id: u.id }))
          .rows();
        expected[`${label} in where()`] = chosen.map((id) => ({ id }));
        got[`${label} in a left join`] = await joined(db.from({ u: 'ou' }).leftJoin({ j: 'ob' }, on));
        got[`${label} in a right join`] = await joined(db.from({ j: 'ob' }).rightJoin({ u: 'ou' }, on));
        expected[`${label} in a left join`] = expected[`${label} in a right join`] = matched.map((id) => ({ id }));
        got[`${label} in an inner join`] = await joined(db.from({ u: 'ou' }).innerJoin({ j: 'ob' }, on));
        expected[`${label} in an inner join`] = chosen.map((id) => ({ id }));
      }

      // The query itself on the side of a join that may have no row.
      got.joined = await db
        .from({ u: 'ou' })
        .leftJoin({ s: query() }, ({ u, s }: any) => s.x.eq(u.n))
        .where(({ s }: any) => s.x.isNull())
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ id: u.id }))
        .rows();
      expected.joined = OU.filter(({ n }) => !has(n)).map(({ id }) => ({ id }));

      expect(got).toEqual(expected);
    },
  );

  /** The keys of `vm`, each with what an outer join finds for it in `vj`: NULL for key 2. */
  const holding = (from: any = db) => from.from({ a: 'vm' }).leftJoin({ j: 'vj' }, ({ a, j }: any) => j.id.eq(a.ref));
  const owned = (from: any = db) => holding(from).select(({ a, j }: any) => ({ id: a.id, owner: j.ref }));
  const grouped = (from: any = db) =>
    from
      .from({ a: 'vm' })
      .leftJoin({ j: 'vj' }, ({ a, j }: any) => j.id.eq(a.ref))
      .groupBy(({ a, j }: any) => [a.id, j.ref])
      .select(({ a, j }: any) => ({ id: a.id, owner: j.ref }));
  const under = (query: (from: any) => any) => () => {
    const root = databaseOf(connections.get<any>()) as any;
    const named = root.cte('v', (from: any) => query(from));

    return named.from({ q: 'v' });
  };

  // SECURITY: a check of the key and the owner of a row holds outside a query with a name.
  it.each<[string, () => any]>([
    ['distinct()', () => db.from({ q: owned().distinct() })],
    ['union()', () => db.from({ q: owned().union(() => owned()) })],
    ['unionAll()', () => db.from({ q: owned().unionAll(() => owned()) })],
    ['groupBy()', () => db.from({ q: grouped() })],
    [
      'a distinct() in another',
      () =>
        db.from({
          q: db
            .from({ i: owned().distinct() })
            .select(({ i }: any) => ({ id: i.id, owner: i.owner }))
            .distinct(),
        }),
    ],
    ['a named distinct()', under((from) => owned(from).distinct())],
    ['a named union()', under((from) => owned(from).union(() => owned(from)))],
    ['a named groupBy()', under((from) => grouped(from))],
  ])('keeps a condition outside %s with an outer join inside', async (_name, read) => {
    const other = () => read().where(({ q }: any) => and(q.id.eq(2), q.owner.eq(7)));
    const chosen = () => other().select(({ q }: any) => ({ id: q.id, owner: q.owner }));

    expect(await chosen().rows()).toEqual([]);
    expect(
      await other()
        .select((_: unknown, fn: any) => ({ n: fn.count() }))
        .rows(),
    ).toEqual([{ n: 0 }]);
    expect(
      await db
        .from({ o: 'va' })
        .where(() => exists(chosen()))
        .select(({ o }: any) => ({ id: o.id }))
        .rows(),
    ).toEqual([]);
  });

  it.runIf(driver === 'mysql')('tells a tree and a query with an outer join what to do in one hint', async () => {
    const root = databaseOf(connections.get<any>()) as any;
    const tree = root.recursiveCte('t', {
      start: (from: any) => from.from({ p: 'va' }).select(({ p }: any) => ({ id: p.id })),
      next: (from: any) =>
        from
          .from({ t: 't' })
          .innerJoin({ p: 'va' }, ({ t, p }: any) => p.id.eq(t.id))
          .select(({ p }: any) => ({ id: p.id })),
    });
    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));
    const rows = await tree
      .from({ q: owned(tree).distinct() })
      .innerJoin({ t: 't' }, ({ q, t }: any) => t.id.eq(q.id))
      .where(({ q }: any) => and(q.id.eq(2), q.owner.eq(7)))
      .select(({ q }: any) => ({ id: q.id }))
      .rows();

    stop();

    expect(rows).toEqual([]);
    expect(sent).toContain('select /*+ SET_VAR(cte_max_recursion_depth = 4294967295) NO_DERIVED_CONDITION_PUSHDOWN() */ ');
  });

  it('finds the row of exists() over a named query that joins outer and compares a value', async () => {
    const root = databaseOf(connections.get<any>()) as any;
    const named = root.cte('v', (from: any) =>
      holding(from)
        .where(({ a }: any) => a.id.eq(6))
        .select(({ a, j }: any) => ({ id: a.id, owner: j.ref })),
    );
    const inner = () => named.from('v').select((q: any) => ({ id: q.id }));
    const rows = (condition: (row: any) => any) =>
      named
        .from({ o: 'vm' })
        .innerJoin({ y: 'va' }, ({ o, y }: any) => y.id.lte(o.id))
        .where(condition)
        .orderBy(({ o }: any) => o.id)
        .orderBy(({ y }: any) => y.id)
        .select(({ o }: any) => ({ id: o.id }))
        .rows();
    const all = await rows(({ o }: any) => o.id.gt(0));

    expect(all.length).toBeGreaterThan(0);
    expect(await rows(() => exists(inner()))).toEqual(all);
    expect(await rows(() => not(exists(inner())))).toEqual([]);
    expect(await rows(() => not(not(exists(inner()))))).toEqual(all);
    expect(await rows(() => sql<boolean>`exists ${inner()}`)).toEqual(all);
  });

  const askedWith: Record<string, (inner: any) => any> = {
    'exists()': (inner) => exists(inner),
    'not() of not() of exists()': (inner) => not(not(exists(inner))),
    'exists in sql': (inner) => sql<boolean>`exists ${inner}`,
  };

  // A named query is written once for every reader, also for one without an outer join.
  it.each(
    Object.keys(askedWith).flatMap((form) =>
      ['and()', 'or()'].flatMap((body) => ['where', 'on'].map((place) => [form, body, place] as const)),
    ),
  )('finds each row of %s over a named query with %s, in the %s of an inner join', async (form, body, place) => {
    const root = databaseOf(connections.get<any>()) as any;
    // The rows 1 and 2 of `ob`: `n` of the third is NULL.
    const named = root.cte('v', (from: any) =>
      from
        .from({ a: 'ob' })
        .where(({ a }: any) => (body === 'and()' ? and(a.id.gt(0), a.n.gt(0)) : or(a.id.eq(1), a.n.gt(0))))
        .select(({ a }: any) => ({ id: a.id })),
    );
    const asked = (o: any) =>
      askedWith[form]!(
        named
          .from({ q: 'v' })
          .where(({ q }: any) => and(q.id.gt(0), q.id.lte(o.id)))
          .select(({ q }: any) => ({ id: q.id })),
      );
    const joined = named
      .from({ o: 'ob' })
      .innerJoin({ y: 'ou' }, ({ o, y }: any) => (place === 'on' ? and(y.id.eq(o.id), asked(o)) : y.id.eq(o.id)));
    const rows = await (place === 'where' ? joined.where(({ o }: any) => asked(o)) : joined)
      .orderBy(({ o }: any) => o.id)
      .select(({ o }: any) => ({ id: o.id }))
      .rows();

    expect(rows.map(({ id }: any) => Number(id))).toEqual([1, 2, 3]);
  });

  describe('a query that reads a grouped one', () => {
    beforeAll(async () => {
      for (const text of [
        'create table hu (id integer primary key)',
        'create table hp (id integer primary key, owner integer not null, n integer)',
        'create table hc (id integer primary key, post integer not null)',
        'insert into hu values (1), (2), (3)',
        'insert into hp values (1, 1, 5), (2, 1, 6), (3, 2, 7), (4, 3, 8)',
        'insert into hc values (1, 1), (2, 1), (3, 2), (4, 3), (5, 4)',
      ])
        await kyselySql.raw(text).execute(connections.get() as any);
    });

    const last = (p: any) =>
      db
        .from({ c: 'hc' })
        .where(({ c }: any) => c.post.eq(p.id))
        .select(({ c }: any, fn: any) => ({ x: fn.max(c.id) }))
        .asValue();
    const same = (p: any) =>
      db
        .from({ s: 'hp' })
        .where(({ s }: any) => s.n.eq(p.n))
        .select(({ s }: any, fn: any) => ({ x: fn.max(s.id) }))
        .asValue();
    const postsOf = (u: any) => db.from({ p: 'hp' }).where(({ p }: any) => p.owner.eq(u.id));
    const joinedOf = (u: any) =>
      db
        .from({ p: 'hp' })
        .innerJoin({ j: 'hc' }, ({ j, p }: any) => j.post.eq(p.id))
        .where(({ p }: any) => p.owner.eq(u.id));
    const users = (read: (u: any) => unknown) =>
      db
        .from({ u: 'hu' })
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ id: u.id, r: read(u) }));
    const withLast = ({ p }: any) => ({ id: p.id, last: last(p) });
    const byId = (of: any, selects: (rows: any) => any = withLast) =>
      of
        .groupBy(({ p }: any) => p.id)
        .orderBy(({ p }: any) => p.id)
        .select(selects);
    const eachChild = (read: (g: any) => unknown) =>
      db
        .from({ g: 'hc' })
        .orderBy(({ g }: any) => g.id)
        .select(({ g }: any) => ({ id: g.id, r: read(g) }));
    const parentOf = (g: any) => db.from({ p: 'hp' }).where(({ p }: any) => p.id.eq(g.post));
    const byN = (of: any, selects: (rows: any, fn: any) => any = ({ p }) => ({ n: p.n, same: same(p) })) =>
      of
        .groupBy(({ p }: any) => p.n)
        .orderBy(({ p }: any) => p.n)
        .select(selects);
    const top = (of: (p: any) => unknown) =>
      db
        .from({ p: 'hp' })
        .groupBy(of)
        .orderBy(({ p }: any) => p.id)
        .select(({ p }: any) => ({ id: p.id, at: sql`row_number() over (order by ${p.id})`, last: last(p) }));
    const values = (rows: readonly any[]) => rows.map(({ r }) => r);

    const right = [
      [1, 1],
      [2, 1],
      [3, 2],
      [4, 3],
      [5, 4],
    ].map(([n, value]) => ({ n: n! < 3 ? 5 : value! + 4, same: value }));

    // SECURITY: a query in a group reads the row of that group, and not of the one before it.
    it.each<[string, () => any, (rows: any[]) => unknown, unknown]>([
      [
        'a list by the key',
        () => users((u) => many(byId(postsOf(u)))),
        (rows) => values(rows).map((list: any) => list.map((row: any) => row.last)),
        [[2, 3], [4], [5]],
      ],
      [
        'a list by a column that is no key',
        () => users((u) => many(byN(postsOf(u)))),
        (rows) => values(rows).map((list: any) => list.map((row: any) => row.same)),
        [[1, 2], [3], [4]],
      ],
      [
        'a sum over a derived query',
        () =>
          users((u) =>
            db
              .from({
                q: joinedOf(u)
                  .groupBy(({ p }: any) => p.id)
                  .select(withLast),
              })
              .select(({ q }: any, fn: any) => ({ x: fn.sum(q.last) }))
              .asValue(),
          ),
        (rows) => values(rows).map(Number),
        [5, 4, 5],
      ],
      [
        'the first of a joined query',
        () => users((u) => first(byId(joinedOf(u)))),
        (rows) => values(rows).map((row: any) => row.last),
        [2, 4, 5],
      ],
      [
        'a statement with a window of its own',
        () => top(({ p }: any) => [p.id, p.n]),
        (rows) => rows.map((row) => row.last),
        [2, 3, 4, 5],
      ],
      ['the first of the groups found by a key', () => eachChild((g) => first(byN(parentOf(g)))), (rows) => values(rows), right],
      [
        'the first of the groups found by a key, with a count',
        () => eachChild((g) => first(byN(parentOf(g), ({ p }, fn) => ({ n: p.n, k: fn.count(), same: same(p) })))),
        (rows) => values(rows).map((row: any) => ({ n: row.n, same: row.same })),
        right,
      ],
      [
        'the first of the groups that having() with a query leaves',
        () =>
          eachChild((g) =>
            first(
              parentOf(g)
                .innerJoin({ q: 'hp' }, ({ q, p }: any) => q.id.eq(p.id))
                .groupBy(({ p }: any) => p.n)
                .having(({ p }: any) => same(p).ne(3))
                .orderBy(({ p }: any) => p.n)
                .select(({ p }: any) => ({ n: p.n })),
            ),
          ),
        (rows) => values(rows).map((row: any) => row?.n ?? null),
        [5, 5, 6, null, 8],
      ],
      [
        'a having that MySQL folds an aggregate out of',
        () =>
          users((u) =>
            many(
              joinedOf(u)
                .groupBy(({ p }: any) => p.id)
                .having(({ p }: any, fn: any) => or(p.id.notIn([]), fn.count().gte(2)))
                .orderBy(({ p }: any) => p.id)
                .select(withLast),
            ),
          ),
        (rows) => values(rows).map((list: any) => list.map((row: any) => row.last)),
        [[2, 3], [4], [5]],
      ],
      [
        'a select in sql',
        () => users((u) => many(byId(postsOf(u), ({ p }) => ({ x: sql`(select max(c.id) from hc c where c.post = ${p.id})` })))),
        (rows) => values(rows).map((list: any) => list.map((row: any) => Number(row.x))),
        [[2, 3], [4], [5]],
      ],
      [
        'a select in sql inside a fallback',
        () =>
          users((u) =>
            many(
              byId(postsOf(u), ({ p }) => ({
                x: coalesce(sql`(select max(c.id) from hc c where c.post = ${p.id})`, 0),
              })),
            ),
          ),
        (rows) => values(rows).map((list: any) => list.map((row: any) => Number(row.x))),
        [[2, 3], [4], [5]],
      ],
      [
        'a list in the group',
        () =>
          users((u) =>
            many(
              byId(postsOf(u), ({ p }) => ({
                children: many(
                  db
                    .from({ c: 'hc' })
                    .where(({ c }: any) => c.post.eq(p.id))
                    .orderBy(({ c }: any) => c.id)
                    .select(({ c }: any) => ({ id: c.id })),
                ),
              })),
            ),
          ),
        (rows) => values(rows).map((list: any) => list.map((row: any) => row.children.map((child: any) => child.id))),
        [[[1, 2], [3]], [[4]], [[5]]],
      ],
      [
        'a statement whose window stands in other SQL',
        () =>
          db
            .from({ p: 'hp' })
            .groupBy(({ p }: any) => [p.id, p.n])
            .orderBy(({ p }: any) => p.id)
            .select(({ p }: any) => ({
              at: sql`coalesce(${sql`row_number() over (order by ${p.id})`}, 0)`,
              last: last(p),
            })),
        (rows) => rows.map((row) => row.last),
        [2, 3, 4, 5],
      ],
      [
        'the first of a distinct() query',
        () => users((u) => first(byId(joinedOf(u)).distinct())),
        (rows) => values(rows).map((row: any) => row.last),
        [2, 4, 5],
      ],
    ])('gives each group what a query in it reads: %s', async (_, query, read, expected) => {
      expect(read(await query().rows())).toEqual(expected);
    });

    // Only MySQL writes a row of `values` with `row()`.
    it.runIf(driver === 'mysql')('gives each group what a query in it reads: a values row in sql', async () => {
      const rows = await users((u) => many(byN(postsOf(u), ({ p }) => ({ x: sql`(values row(${p.n}))` })))).rows();

      expect(values(rows).map((list: any) => list.map((row: any) => Number(row.x)))).toEqual([[5, 6], [7], [8]]);
    });

    it('keeps what a grouped query of the app asks for beside a query in it', async () => {
      const grouped = (u: any) => postsOf(u).groupBy(({ p }: any) => p.id);
      const posts = (u: any) => grouped(u).select(withLast);
      const ordered = (u: any) => byId(postsOf(u));
      const each = async (read: (u: any) => unknown) => values(await users(read).rows());
      const all = [
        [
          { id: 1, last: 2 },
          { id: 2, last: 3 },
        ],
        [{ id: 3, last: 4 }],
        [{ id: 4, last: 5 }],
      ];
      const heads = all.map(([head]) => head);

      expect(await each((u) => many(ordered(u).limit(1).offset(1)))).toEqual([[all[0]![1]], [], []]);
      expect(await each((u) => many(ordered(u).distinct()))).toEqual(all);
      expect(
        await each((u) =>
          many(
            grouped(u)
              .orderBy(() => u.id)
              .orderBy(({ p }: any) => p.id)
              .select(withLast),
          ),
        ),
      ).toEqual(all);

      // MySQL takes no window function in the order of queries that are put together.
      for (const operator of ['union', 'unionAll', 'intersect', 'except'] as const) {
        const other = (u: any) =>
          operator === 'except'
            ? postsOf(u)
                .where(({ p }: any) => p.id.eq(0))
                .groupBy(({ p }: any) => p.id)
                .select(withLast)
            : posts(u);
        const set = (u: any) =>
          posts(u)
            [operator](() => other(u))
            .orderBy((row: any) => row.id);

        expect(await each((u) => first(set(u)))).toEqual(heads);
      }

      expect(
        await each((u) =>
          many(
            ordered(u)
              .limit(1)
              .unionAll(() => ordered(u).limit(1))
              .orderBy((row: any) => row.id),
          ),
        ),
      ).toEqual(heads.map((head) => [head, head]));
      expect(
        await each((u) =>
          first(
            ordered(u)
              .limit(1)
              .unionAll(() => ordered(u).limit(1))
              .orderBy((row: any) => row.id),
          ),
        ),
      ).toEqual(heads);
    });

    // The two parts of what keeps the groups apart, on the SQL that is sent.
    it.each<[string, () => any, boolean, boolean]>([
      // A list with an order says the place of each row by a window already.
      ['a list', () => users((u) => many(byId(postsOf(u)))), true, false],
      ['the first of a joined query', () => users((u) => first(byId(joinedOf(u)))), true, true],
      ['a list with a limit', () => users((u) => many(byId(postsOf(u)).limit(1))), true, false],
      [
        'a list with a query in its order only',
        () =>
          users((u) =>
            many(
              postsOf(u)
                .groupBy(({ p }: any) => p.id)
                .orderBy(({ p }: any) => last(p))
                .select(({ p }: any) => ({ id: p.id })),
            ),
          ),
        true,
        false,
      ],
      [
        'a list without a query in its groups',
        () =>
          users((u) =>
            many(
              postsOf(u)
                .groupBy(({ p }: any) => p.id)
                .orderBy(({ p }: any) => p.id)
                .select(({ p }: any) => ({ id: p.id })),
            ),
          ),
        false,
        false,
      ],
      [
        'a list with SQL that asks nothing',
        () =>
          users((u) =>
            many(
              postsOf(u)
                .groupBy(({ p }: any) => p.n)
                .orderBy(({ p }: any) => p.n)
                .select(({ p }: any) => ({ n: sql`abs(${p.n})` })),
            ),
          ),
        false,
        false,
      ],
      ['a list without groups', () => users((u) => many(postsOf(u).select(withLast))), false, false],
      ['a statement with a query and no window', () => byId(db.from({ p: 'hp' })), false, false],
    ])('tells MySQL to keep the groups apart, and only where a query reads one: %s', async (_, query, having, order) => {
      let sent = '';
      const stop = connections.onQuery((event) => void (sent = event.sql));

      await query().rows();
      stop();

      expect(sent.includes('count(*) >= 0')).toBe(having && driver === 'mysql');
      expect(sent.includes('row_number() over ()')).toBe(order && driver === 'mysql');
    });
  });
});
