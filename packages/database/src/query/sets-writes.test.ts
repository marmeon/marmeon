import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { and, coalesce, exists, not, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf } from './database.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

interface Post {
  id: number;
  user_id: number | null;
  title: string;
  views: number;
}
const POSTS: readonly Post[] = [
  { id: 1, user_id: 1, title: 'a', views: 10 },
  { id: 2, user_id: 1, title: 'b', views: 3 },
  { id: 3, user_id: 2, title: 'a', views: 0 },
  { id: 4, user_id: null, title: 'c', views: 5 },
  { id: 5, user_id: 99, title: 'b', views: 1 },
];
const EVERY_ROW = 'may hold for every row';

describe.each(drivers)('a write with queries put together, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const migrations = new URL('./__fixtures__/migrations/', import.meta.url);

    await new Migrator(
      appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-set-writes-')),
      connections,
    ).migrate();
    db = databaseOf(connections);
    await db
      .insertInto('twin_users')
      .values([
        { id: 1, name: 'ada' },
        { id: 2, name: 'bob' },
        { id: 3, name: 'c' },
      ])
      .run();
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.deleteFrom('twin_posts').all().run();
    await db.insertInto('twin_posts').values(POSTS).run();
  });

  const stored = (): Promise<Post[]> =>
    db
      .from('twin_posts')
      .orderBy((p: any) => p.id)
      .rows();
  const other = (condition: (o: any) => unknown, of: (o: any) => unknown = (o) => o.id) =>
    db
      .from({ o: 'twin_posts' })
      .where(({ o }: any) => condition(o))
      .select(({ o }: any) => ({ x: of(o) }));
  const users = (condition: (u: any) => unknown, of: (u: any) => unknown = (u) => u.id) =>
    db
      .from({ u: 'twin_users' })
      .where(({ u }: any) => condition(u))
      .select(({ u }: any) => ({ x: of(u) }));

  /** Queries that give at most one row, and one that gives none, with aliases of their own: they stand inside others. */
  const AT_MOST_ONE: Record<string, () => any> = {
    'after a row by its key': () =>
      db
        .from({ a: 'twin_users' })
        .where(({ a }: any) => a.id.eq(1))
        .select(({ a }: any) => ({ x: a.id })),
    'after limit(1)': () =>
      db
        .from({ a: 'twin_posts' })
        .orderBy(({ a }: any) => a.id)
        .select(({ a }: any) => ({ x: a.id }))
        .limit(1),
    'after max()': () => db.from({ a: 'twin_posts' }).select(({ a }: any, fn: any) => ({ x: fn.max(a.id) })),
    'after one row of a constant()': () =>
      db
        .from({ a: 'twin_users' })
        .where(({ a }: any) => a.id.eq(1))
        .select(() => ({ x: constant(1) })),
  };
  const none = () =>
    db
      .from({ n: 'twin_users' })
      .where(({ n }: any) => n.id.in([]))
      .select(({ n }: any) => ({ x: n.id }));
  /** Each condition beside what it says in JavaScript: written tables and others, in every operator, correlated and not. */
  const CONDITIONS: [string, (p: any) => unknown, (post: Post) => boolean][] = [
    [
      'in union()',
      (p) => p.id.in(other((o) => o.views.gt(4)).union(() => other((o) => o.id.eq(5)))),
      ({ id }) => [1, 4, 5].includes(id),
    ],
    ['in intersect()', (p) => p.id.in(other((o) => o.views.gt(0)).intersect(() => other((o) => o.id.lt(3)))), ({ id }) => id < 3],
    [
      'in except()',
      (p) => p.id.in(other((o) => o.id.gt(0)).except(() => other((o) => o.title.eq('a')))),
      ({ title }) => title !== 'a',
    ],
    [
      'in unionAll() of two tables',
      (p) =>
        p.user_id.in(
          users((u) => u.id.eq(2)).unionAll(() =>
            other(
              (o) => o.id.eq(1),
              (o) => o.user_id,
            ),
          ),
        ),
      ({ user_id }) => user_id === 1 || user_id === 2,
    ],
    [
      'exists() of union(), each about the row',
      (p) => exists(users((u) => u.id.eq(p.user_id)).union(() => users((u) => u.name.eq(p.title)))),
      ({ user_id, title }) => [1, 2].includes(user_id!) || title === 'c',
    ],
    [
      'not(exists()) of union()',
      (p) => not(exists(users((u) => u.id.eq(p.user_id)).union(() => users((u) => u.name.eq(p.title))))),
      ({ user_id, title }) => ![1, 2].includes(user_id!) && title !== 'c',
    ],
    [
      'exists() of intersect() with a value of the row',
      (p) =>
        exists(
          users((u) => u.id.gt(0)).intersect(() =>
            users(
              (u) => u.id.gt(0),
              () => p.user_id,
            ),
          ),
        ),
      ({ user_id }) => [1, 2, 3].includes(user_id!),
    ],
    [
      'exists() of except() with a value of the row',
      (p) =>
        exists(
          users(
            (u) => u.id.eq(1),
            () => p.id,
          ).except(() => other((o) => o.views.gt(1))),
        ),
      ({ views }) => views <= 1,
    ],
    ['a column behind one that can be NULL', (p) => coalesce(p.user_id, p.id).eq(4), ({ id }) => id === 4],
    [
      'a column behind a value of a query, which can be NULL',
      (p) =>
        coalesce(
          db
            .from({ u: 'twin_users' })
            .where(({ u }: any) => u.id.eq(9))
            .select(({ u }: any) => ({ x: u.id }))
            .limit(1)
            .asValue(),
          p.id,
        ).gt(3),
      ({ id }) => id > 3,
    ],
    [
      'a column beside a constant(), and the other way round',
      (p) => and(p.views.gte(constant(3)), constant(10).gte(p.views), not(p.views.lt(constant(3)))),
      ({ views }) => views >= 3,
    ],
    ...Object.entries(AT_MOST_ONE).flatMap(([name, first]): [string, (p: any) => unknown, (post: Post) => boolean][] => [
      [`exists() of except() ${name}`, (p) => and(p.views.gt(2), exists(first().except(none))), ({ views }) => views > 2],
      [
        `not(exists()) of a row and of except() ${name}`,
        (p) => not(exists(users((u) => and(u.id.eq(p.user_id), exists(first().except(none)))))),
        ({ user_id }) => ![1, 2].includes(user_id!),
      ],
      [
        `not(in()) of a list chosen by exists() of except() ${name}`,
        (p) => not(p.id.in(other((o) => and(o.views.gt(2), exists(first().except(none)))))),
        ({ views }) => views <= 2,
      ],
    ]),
    [
      'a value of the whole',
      (p) =>
        p.views.eq(
          other(
            (o) => o.user_id.eq(p.user_id),
            (o) => o.views,
          )
            .union(() =>
              users(
                (u) => u.id.eq(1),
                () => constant(-1),
              ),
            )
            .orderBy((r: any) => r.x, 'desc')
            .limit(1)
            .asValue(),
        ),
      ({ id, user_id, views }) =>
        views ===
          Math.max(-1, ...POSTS.filter((post) => post.user_id !== null && post.user_id === user_id).map((post) => post.views)) &&
        id > 0,
    ],
    [
      'every id but some',
      (p) =>
        p.id.in(
          db
            .from({ o: 'twin_posts' })
            .select(({ o }: any) => ({ x: o.id }))
            .except(() => other((o) => o.title.eq('a'))),
        ),
      ({ title }) => title !== 'a',
    ],
    [
      'a count of what is in both, with a value of the row',
      (p) =>
        db
          .from({
            q: users((u) => u.id.gt(0)).intersect(() =>
              users(
                (u) => u.id.gt(0),
                () => p.user_id,
              ),
            ),
          })
          .select((_: unknown, fn: any) => ({ n: fn.count() }))
          .asValue()
          .gt(0),
      ({ user_id }) => [1, 2, 3].includes(user_id!),
    ],
    [
      'the highest of what is put together, with a value of the row in the last one',
      (p) =>
        db
          .from({
            q: users(
              (u) => u.id.eq(1),
              () => constant(0),
            ).unionAll(() =>
              users(
                (u) => u.id.eq(1),
                () => p.views,
              ),
            ),
          })
          .select(({ q }: any, fn: any) => ({ x: fn.max(q.x) }))
          .asValue()
          .gt(4),
      ({ views }) => views > 4,
    ],
  ];

  CONDITIONS.push(
    [
      'a column of queries put together that every one of them takes from the row',
      (p) =>
        exists(
          db
            .from({
              q: users(
                (u) => u.id.eq(1),
                () => p.id,
              ).union(() =>
                users(
                  (u) => u.id.eq(2),
                  () => p.id,
                ),
              ),
            })
            .where(({ q }: any) => q.x.lt(3))
            .select(({ q }: any) => ({ x: q.x })),
        ),
      ({ id }) => id < 3,
    ],
    [
      'a column of queries put together inside others, every one of which takes it from the row',
      (p) =>
        exists(
          db
            .from({
              q: users(
                (u) => u.id.eq(1),
                () => p.id,
              ).union(() =>
                users(
                  (u) => u.id.eq(2),
                  () => p.id,
                ).union(() =>
                  users(
                    (u) => u.id.eq(3),
                    () => p.id,
                  ),
                ),
              ),
            })
            .where(({ q }: any) => q.x.lt(3))
            .select(({ q }: any) => ({ x: q.x })),
        ),
      ({ id }) => id < 3,
    ],
  );

  it.each(CONDITIONS)('deletes and changes what it finds: %s', async (_, condition, model) => {
    expect(await db.deleteFrom('twin_posts').where(condition).run()).toBe(POSTS.filter(model).length);
    expect(await stored()).toEqual(POSTS.filter((post) => !model(post)));

    await db.deleteFrom('twin_posts').all().run();
    await db.insertInto('twin_posts').values(POSTS).run();
    await db
      .update('twin_posts')
      .set(() => ({ title: constant('hit') }))
      .where(condition)
      .run();
    expect(await stored()).toEqual(POSTS.map((post) => (model(post) ? { ...post, title: 'hit' } : post)));
    expect(POSTS.filter(model).length).toBeGreaterThan(0);
    expect(POSTS.filter(model).length).toBeLessThan(POSTS.length);
  });

  const ids = () => db.from({ o: 'twin_posts' }).select(({ o }: any) => ({ x: o.id }));

  // Two literals that differ do not type, two values of a wide type do.
  const wide = constant as (value: number | string) => any;
  const REFUSED: [string, (p: any) => unknown][] = [
    ['two constant() values, one smaller', () => wide(5).lt(wide(6))],
    ['two constant() texts that differ', () => wide('a').ne(wide('b'))],
    ['the negation of two constant() values', () => not(wide(5).eq(wide(6)))],
    ['two constant() values beside sql', () => and(wide(1).lt(wide(2)), sql`1 = 1`)],
    ['a query chosen by two constant() values', () => exists(users(() => wide(1).lt(wide(2))))],
    ['a constant() and a coalesce() of one', () => wide(1).lt(coalesce(wide(2), 3))],
    ['a column behind a constant() that is never NULL', (p) => coalesce(wide(5), p.id).gt(1)],
    [
      'a column behind the count of another table',
      (p) =>
        coalesce(
          db
            .from({ u: 'twin_users' })
            .select((_: unknown, fn: any) => ({ x: fn.count() }))
            .asValue(),
          p.id,
        ).gte(0),
    ],
    ['the same, inside another coalesce()', (p) => coalesce(coalesce(wide(5), p.id), p.views).gt(1)],
    [
      'a count, but none of another query',
      (p) =>
        exists(
          db
            .from({ u: 'twin_users' })
            .where(({ u }: any) => u.id.eq(p.user_id))
            .select((_: unknown, fn: any) => ({ x: fn.count() }))
            .except(() => users((u) => u.id.gt(0)).limit(0)),
        ),
    ],
    [
      'what is in none, since the other query finds none',
      (p) => not(exists(users((u) => u.id.eq(p.user_id)).intersect(() => users((u) => u.id.gt(0)).limit(0)))),
    ],
    [
      'every post but those of none',
      (p) =>
        not(
          p.id.in(
            ids().intersect(() =>
              db
                .from({ o: 'twin_posts' })
                .where(() => sql`1 = 0`)
                .select(({ o }: any) => ({ x: o.id })),
            ),
          ),
        ),
    ],
    [
      'every id beside others',
      (p) => p.id.in(users((u) => u.id.eq(1)).union(() => db.from({ o: 'twin_posts' }).select(({ o }: any) => ({ x: o.id })))),
    ],
    [
      'every id twice',
      (p) =>
        p.id.in(
          db
            .from({ o: 'twin_posts' })
            .select(({ o }: any) => ({ x: o.id }))
            .intersect(() => db.from({ o: 'twin_posts' }).select(({ o }: any) => ({ x: o.id }))),
        ),
    ],
    [
      'every id but none',
      (p) =>
        p.id.in(
          db
            .from({ o: 'twin_posts' })
            .select(({ o }: any) => ({ x: o.id }))
            .except(() => users((u) => u.id.eq(1)).limit(0)),
        ),
    ],
    ['one of them does not name the row', (p) => exists(users((u) => u.id.eq(p.user_id)).union(() => users((u) => u.id.eq(1))))],
    [
      'the last one always finds a row',
      (p) =>
        exists(
          users((u) => u.id.eq(p.user_id)).unionAll(() =>
            db.from({ u: 'twin_users' }).select((_: unknown, fn: any) => ({ x: fn.count() })),
          ),
        ),
    ],
    // Its order and an offset of 0 leave out none of the ids.
    [
      'every id beside others, ordered',
      (p) =>
        p.id.in(
          ids()
            .union(() => ids())
            .orderBy((r: any) => r.x),
        ),
    ],
    [
      'every id beside others, with an offset of 0',
      (p) =>
        p.id.in(
          ids()
            .union(() => ids())
            .offset(0),
        ),
    ],
    [
      'every id put together twice, ordered',
      (p) =>
        p.id.in(
          ids()
            .union(() =>
              ids()
                .unionAll(() => ids())
                .orderBy((r: any) => r.x)
                .offset(0),
            )
            .offset(0),
        ),
    ],
    [
      'every id in one of them, ordered',
      (p) =>
        p.id.in(
          users((u) => u.id.eq(1))
            .union(() => ids())
            .orderBy((r: any) => r.x, 'desc'),
        ),
    ],
    // One query finds its rows whatever the row is.
    [
      'one of them does not name the row, limited',
      (p) =>
        exists(
          users((u) => u.id.gt(0))
            .union(() => users((u) => u.id.eq(p.user_id)))
            .limit(3),
        ),
    ],
    [
      'one of them does not name the row, before intersect()',
      (p) =>
        exists(
          users((u) => u.id.gt(0))
            .unionAll(() => users((u) => u.id.eq(p.user_id)))
            .intersect(() => users((u) => u.id.gt(0))),
        ),
    ],
    [
      'one of them does not name the row, in the other side of intersect()',
      (p) =>
        exists(users((u) => u.id.gt(0)).intersect(() => users((u) => u.id.gt(0)).union(() => users((u) => u.id.eq(p.user_id))))),
    ],
    [
      'one of them does not name the row, before except() of nothing',
      (p) =>
        exists(
          users((u) => u.id.gt(0))
            .union(() => users((u) => u.id.eq(p.user_id)))
            .except(() => users((u) => u.id.in([]))),
        ),
    ],
    [
      'a column that one of them takes from the row',
      (p) =>
        exists(
          db
            .from({
              q: users((u) => u.id.gt(0)).union(() =>
                users(
                  (u) => u.id.gt(0),
                  () => p.id,
                ),
              ),
            })
            .where(({ q }: any) => q.x.eq(1))
            .select(({ q }: any) => ({ x: q.x })),
        ),
    ],
    [
      'a join on a column of what one of them does not take from the row',
      (p) =>
        exists(
          db
            .from({
              q: users((u) => u.id.gt(0)).union(() => users((u) => u.id.eq(p.user_id))),
            })
            .innerJoin({ t: 'twin_users' }, ({ q, t }: any) => t.id.eq(q.x))
            .select(({ q }: any) => ({ x: q.x })),
        ),
    ],
    [
      'the same value of the row in both sides of intersect()',
      (p) =>
        exists(
          users(
            (u) => u.id.gt(0),
            () => p.id,
          ).intersect(() =>
            users(
              (u) => u.id.gt(0),
              () => p.id,
            ),
          ),
        ),
    ],
    [
      'a column of the row in what finds nothing, and so leaves out nothing',
      (p) =>
        users((u) => u.id.gt(0))
          .except(() =>
            users(
              (u) => u.id.gt(0),
              () => p.user_id,
            ).limit(0),
          )
          .limit(1)
          .asValue()
          .eq(1),
    ],
    ['every id, read through from()', (p) => p.id.in(db.from({ q: ids().union(ids) }).select(({ q }: any) => ({ x: q.x })))],
    [
      'the row itself, in both sides of intersect()',
      (p) => {
        const self = () =>
          users(
            (u) => u.id.gt(0),
            () => p.id,
          );

        return p.id.in(self().intersect(self));
      },
    ],
    ['none names the row', () => exists(users((u) => u.id.gt(0)).intersect(() => users((u) => u.id.eq(1))))],
    ['none names the row, in except()', () => exists(users((u) => u.id.gt(0)).except(() => users((u) => u.id.eq(1))))],
    ['what is left out does not name it', () => not(exists(users((u) => u.id.eq(77)).union(() => users((u) => u.id.eq(78)))))],
  ];

  it('allows a write that finds no row, by the negation of every id', async () => {
    const every = () => other(() => sql`1 = 0`).union(() => other((o) => o.id.isNotNull()));

    await expect(
      db
        .deleteFrom('twin_posts')
        .where((p: any) => not(p.id.in(every())))
        .run(),
    ).resolves.toBe(0);
  });

  it.each(REFUSED)('refuses a condition that may leave out no row: %s', async (_, condition) => {
    await expect(db.deleteFrom('twin_posts').where(condition).run()).rejects.toThrow(EVERY_ROW);
    await expect(db.update('twin_posts').set({ title: 'x' }).where(condition).run()).rejects.toThrow(EVERY_ROW);
    expect(await stored()).toEqual(POSTS);
  });

  /** What `in` gives of SQL: NULL where nobody can tell. */
  const among = (value: number | null, list: readonly (number | null)[]): boolean | null => {
    if (!list.length) return false;
    if (value === null) return null;

    return list.includes(value) || (list.includes(null) ? null : false);
  };
  const negated = (holds: boolean | null): boolean | null => (holds === null ? null : !holds);

  type List = readonly (number | null)[];
  const AUTHORS: List = POSTS.map(({ user_id }) => user_id);

  let aliases = 0;
  /** A query that gives the column `x` of one column of a table, under a name of its own. */
  const column = (table: string, name: string, condition?: (row: any) => unknown) => () => {
    const alias = `a${aliases++}`;
    let query = db.from({ [alias]: table });

    if (condition) query = query.where((v: any) => condition(v[alias]));

    return query.select((v: any) => ({ x: v[alias][name] }));
  };
  /** Each beside what it gives. */
  const LEAVES: Record<string, [() => any, List]> = {
    users: [column('twin_users', 'id'), [1, 2, 3]],
    authors: [column('twin_posts', 'user_id'), AUTHORS],
    nulls: [column('twin_posts', 'user_id', (p) => p.user_id.isNull()), [null]],
    nothing: [column('twin_users', 'id', (u) => u.id.in([])), []],
  };
  /** The query read with `from()`. */
  const read = (query: any) => {
    const alias = `a${aliases++}`;

    return db.from({ [alias]: query }).select((v: any) => ({ x: v[alias].x }));
  };
  const together = (operator: string, left: List, right: List): List => {
    if (operator === 'unionAll') return [...left, ...right];
    if (operator === 'union') return [...new Set([...left, ...right])];

    return [...new Set(left)].filter((value) => right.includes(value) === (operator === 'intersect'));
  };
  /** The same query read in every way a list is: its values stay. */
  const FORMS: Record<string, (whole: () => any, list: List) => [() => any, List]> = {
    bare: (whole, list) => [whole, list],
    'through from()': (whole, list) => [() => read(whole()), list],
    'through from() twice, with a limit': (whole, list) => [() => read(read(whole())).limit(50), list],
    'by a name': (whole, list) => [() => db.cte('w', () => whole()).from('w'), list],
    'by a name, with a limit': (whole, list) => [() => db.cte('w', () => whole().limit(50)).from('w'), list],
    'by a name through from()': (whole, list) => [() => read(db.cte('w', () => whole()).from('w')), list],
    ordered: (whole, list) => [() => whole().orderBy((r: any) => r.x), list],
    'as the other side of union()': (whole, list) => [
      () => LEAVES.nothing![0]().union(() => whole()),
      together('union', [], list),
    ],
    'joined on': (whole, list) => [
      () => {
        const [u, q] = [`a${aliases++}`, `a${aliases++}`];

        return db
          .from({ [u]: 'twin_users' })
          .leftJoin({ [q]: whole() }, (v: any) => v[u].id.eq(v[q].x))
          .select((v: any) => ({ x: v[q].x }));
      },
      [1, 2, 3].flatMap((id): List => {
        const found = list.filter((value) => value === id);

        return found.length ? found : [null];
      }),
    ],
  };

  it('finds what in() and its not() say of queries put together, with NULL on either side', async () => {
    const wrong: string[] = [];
    const pairs = [
      ['users', 'authors'],
      ['authors', 'users'],
      ['authors', 'authors'],
      ['users', 'nulls'],
      ['authors', 'nulls'],
      ['users', 'nothing'],
      ['nulls', 'nothing'],
    ] as const;

    for (const [left, right] of pairs)
      for (const operator of ['union', 'unionAll', 'intersect', 'except']) {
        const [build, list] = LEAVES[left]!;
        const [other, more] = LEAVES[right]!;

        for (const [form, readAs] of Object.entries(FORMS)) {
          const [query, values] = readAs(() => build()[operator](() => other()), together(operator, list, more));
          const rows = await db
            .from({ p: 'twin_posts' })
            .orderBy(({ p }: any) => p.id)
            .select(({ p }: any) => ({ id: p.id, in: p.user_id.in(query()), out: not(p.user_id.in(query())) }))
            .rows();
          const found = rows.map(({ id, in: is, out }: any) => [id, is, out]);
          const said = POSTS.map(({ id, user_id }) => [id, among(user_id, values), negated(among(user_id, values))]);

          if (JSON.stringify(found) !== JSON.stringify(said))
            wrong.push(`${left} ${operator} ${right}, ${form}: ${JSON.stringify(found)}, not ${JSON.stringify(said)}`);
        }
      }

    expect(wrong).toEqual([]);
  });

  it.each([
    ['users', 'except', 'authors'],
    ['authors', 'intersect', 'users'],
  ])('deletes what a not() of in() finds: %s %s %s', async (left, operator, right) => {
    const [build, list] = LEAVES[left]!;
    const [other, more] = LEAVES[right]!;
    const values = together(operator, list, more);
    const gone = POSTS.filter(({ user_id }) => negated(among(user_id, values)) === true);
    const condition = (p: any) => not(p.user_id.in(build()[operator](() => other())));

    expect(await db.deleteFrom('twin_posts').where(condition).run()).toBe(gone.length);
    expect(await stored()).toEqual(POSTS.filter((post) => !gone.includes(post)));
  });

  it('finds the same where the queries put together stand somewhere else in what is looked into', async () => {
    const every = LEAVES.users![0];
    const authors = LEAVES.authors![0];
    const nulls = LEAVES.nulls![0];
    /** The one row of NULL: a value of the whole, and a list of what holds one only where it stands. */
    const none = () => nulls().except(() => LEAVES.nothing![0]());
    const value = () =>
      nulls()
        .union(() => nulls())
        .limit(1)
        .asValue();
    const ids = (condition: (p: any) => unknown) =>
      db
        .from({ p: 'twin_posts' })
        .where(({ p }: any) => condition(p))
        .orderBy(({ p }: any) => p.id)
        .select(({ p }: any) => ({ id: p.id }))
        .rows()
        .then((rows: { id: number }[]) => rows.map(({ id }) => id));
    const own = (of: (v: any) => unknown, where: () => unknown) => () =>
      db
        .from({ o: 'twin_posts' })
        .where(where)
        .select(({ o }: any) => ({ x: of(o) }));
    const lists: [string, () => any, List][] = [
      [
        'only its where',
        own(
          (o) => o.user_id,
          () => exists(every().union(() => authors())),
        ),
        AUTHORS,
      ],
      [
        'only an in() of its where',
        own(
          (o) => o.user_id,
          () => constant(1).in(every().union(() => nulls())),
        ),
        AUTHORS,
      ],
      [
        'a value of a whole',
        own(
          () => value(),
          () => constant(true),
        ),
        POSTS.map(() => null),
      ],
    ];
    const wrong: string[] = [];

    for (const [name, query, values] of lists) {
      for (const [condition, model] of [
        [(p: any) => p.user_id.in(query()), (post: Post) => among(post.user_id, values) === true],
        [(p: any) => not(p.user_id.in(query())), (post: Post) => negated(among(post.user_id, values)) === true],
      ] as const) {
        const found = await ids(condition);
        const said = POSTS.filter(model).map(({ id }) => id);

        if (JSON.stringify(found) !== JSON.stringify(said)) wrong.push(`${name}: ${found}, not ${said}`);
      }
    }

    // A value of a whole that is NULL: neither it nor its opposite holds.
    expect(await ids((p) => p.user_id.eq(value()))).toEqual([]);
    expect(await ids((p) => not(p.user_id.eq(value())))).toEqual([]);
    expect(await ids((p) => not(p.user_id.ne(value())))).toEqual([]);
    expect(await ids((p) => p.user_id.in(none()))).toEqual([]);
    expect(await ids((p) => not(p.user_id.in(none())))).toEqual([]);
    expect(await ids((_p) => not(exists(none().limit(0))))).toEqual([1, 2, 3, 4, 5]);
    // A list whose query names the row around it.
    for (const operator of ['union', 'intersect', 'except']) {
      const correlated = (p: any) =>
        p.id.in(
          column('twin_users', 'id', (u) => u.id.lt(3))()[operator](() =>
            db
              .from({ u: 'twin_users' })
              .where(({ u }: any) => u.id.eq(1))
              .select(() => ({ x: p.user_id })),
          ),
        );
      const values = (post: Post) => together(operator, [1, 2], [post.user_id]);

      for (const [condition, model] of [
        [correlated, (post: Post) => among(post.id, values(post)) === true],
        [(p: any) => not(correlated(p)), (post: Post) => negated(among(post.id, values(post))) === true],
      ] as const) {
        const found = await ids(condition);
        const said = POSTS.filter(model).map(({ id }) => id);

        if (JSON.stringify(found) !== JSON.stringify(said)) wrong.push(`correlated ${operator}: ${found}, not ${said}`);
      }
    }

    // In the condition of a join, and of having().
    const joined = await db
      .from({ p: 'twin_posts' })
      .innerJoin({ u: 'twin_users' }, ({ p, u }: any) =>
        and(p.user_id.eq(u.id), not(p.user_id.in(authors().except(() => every())))),
      )
      .orderBy(({ p }: any) => p.id)
      .select(({ p }: any) => ({ id: p.id }))
      .rows();
    const grouped = await db
      .from({ p: 'twin_posts' })
      .groupBy(({ p }: any) => p.user_id)
      .having(({ p }: any) => not(p.user_id.in(every().except(() => authors()))))
      .orderBy(({ p }: any) => p.user_id)
      .select(({ p }: any) => ({ x: p.user_id }))
      .rows();

    // `authors` without `users` is 99 and NULL, and `users` without `authors` is 3.
    expect(joined).toEqual([]);
    expect(grouped.map(({ x }: any) => x)).toEqual([1, 2, 99]);
    expect(wrong).toEqual([]);
  });

  it('writes a value of the whole, and of a constant()', async () => {
    const highest = (p: any) =>
      other(
        (o) => o.user_id.eq(p.user_id),
        (o) => o.views,
      )
        .unionAll(() =>
          users(
            (u) => u.id.eq(p.user_id),
            (u) => u.id,
          ),
        )
        .orderBy((r: any) => r.x, 'desc')
        .limit(1)
        .asValue();

    await db
      .update('twin_posts')
      .set((p: any) => ({ user_id: highest(p) }))
      .where((p: any) => p.id.lt(5))
      .run();
    expect((await stored()).map(({ user_id }) => user_id)).toEqual([10, 10, 2, null, 99]);
    await db
      .insertInto('twin_posts')
      .values({
        id: 6,
        title: constant('six'),
        user_id: constant(null),
        views: users((u) => u.id.lt(3))
          .union(() => users((u) => u.id.eq(3)))
          .orderBy((r: any) => r.x, 'desc')
          .limit(1)
          .asValue(),
      })
      .run();
    expect((await stored()).at(-1)).toEqual({ id: 6, title: 'six', user_id: null, views: 3 });
    if (driver !== 'mysql')
      expect(
        await db
          .deleteFrom('twin_posts')
          .where((p: any) => p.id.eq(6))
          .returning((p: any) => ({ id: p.id, kind: constant('post'), none: constant(null) }))
          .rows(),
      ).toEqual([{ id: 6, kind: 'post', none: null }]);
  });

  it('changes what is there already, from a whole of another table', async () => {
    const highest = users((u) => u.id.eq(1))
      .union(() => users((u) => u.id.eq(3)))
      .orderBy((r: any) => r.x, 'desc')
      .limit(1);

    await db
      .insertInto('twin_posts')
      .values({ id: 1, user_id: 7, title: 'new', views: 0 })
      .onConflict((p: any) => p.id)
      .doUpdate(() => ({ views: highest.asValue(), title: constant('again') }))
      .run();
    expect((await stored())[0]).toEqual({ id: 1, user_id: 1, title: 'again', views: 3 });
  });
});
