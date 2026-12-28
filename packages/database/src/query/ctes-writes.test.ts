import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { and, coalesce, exists, not, or, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf } from './database.ts';
import { all } from './relations.ts';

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

/** `all()` over the columns of an untyped builder. */
const anyAll: any = all;

describe.each(drivers)('a write with queries that have a name, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const migrations = new URL('./__fixtures__/migrations/', import.meta.url);

    await new Migrator(
      appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-cte-writes-')),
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
  /** Two over the table that is written, one of the other, and the posts that each lead to by their views. */
  const root = () =>
    db
      .cte('seen', (d: any) => d.from('twin_posts').where((p: any) => p.views.gt(2)))
      .cte('twice', (d: any) =>
        d
          .from({ a: 'seen' })
          .innerJoin({ b: 'seen' }, ({ a, b }: any) => a.user_id.eq(b.user_id))
          .select(({ a }: any) => ({ id: a.id, user_id: a.user_id })),
      )
      .cte('users', (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id, name: u.name })))
      .recursiveCte('led', {
        start: (d: any) =>
          d
            .from('twin_posts')
            .where((p: any) => p.id.eq(4))
            .select((p: any) => ({ id: p.id, views: p.views })),
        next: (d: any) =>
          d
            .from({ l: 'led' })
            .innerJoin({ p: 'twin_posts' }, ({ l, p }: any) => p.id.eq(l.views))
            .select(({ p }: any) => ({ id: p.id, views: p.views })),
      });
  const ids = (name: string) =>
    root()
      .from(name)
      .select((one: any) => ({ id: one.id }));
  const about = (name: string, condition: (one: any) => unknown) =>
    root()
      .from({ o: name })
      .where(({ o }: any) => condition(o))
      .select(({ o }: any) => ({ id: o.id }));

  /** Each condition beside what it says in JavaScript: of the table that is written and of another, about the row and not. */
  const CONDITIONS: [string, (p: any) => unknown, (post: Post) => boolean][] = [
    ['in one', (p) => p.id.in(ids('seen')), ({ views }) => views > 2],
    ['not in one', (p) => not(p.id.in(ids('seen'))), ({ views }) => views <= 2],
    ['in one that reads another twice', (p) => p.id.in(ids('twice')), ({ id }) => id < 3],
    [
      'not in one, for a column that can be NULL',
      (p) =>
        not(
          p.user_id.in(
            root()
              .from('seen')
              .where((s: any) => s.user_id.isNotNull())
              .select((s: any) => ({ x: s.user_id })),
          ),
        ),
      ({ user_id }) => user_id !== null && user_id !== 1,
    ],
    [
      'exists() about the row',
      (p) => exists(about('twice', (t) => and(t.user_id.eq(p.user_id), t.id.ne(p.id)))),
      ({ user_id }) => user_id === 1,
    ],
    [
      'not(exists()) about the row',
      (p) => not(exists(about('users', (u) => u.id.eq(p.user_id)))),
      ({ user_id }) => user_id === null || user_id === 99,
    ],
    [
      'a value of one',
      (p) =>
        p.views.eq(
          root()
            .from({ s: 'seen' })
            .select(({ s }: any, fn: any) => ({ x: fn.max(s.views) }))
            .asValue(),
        ),
      ({ views }) => views === 10,
    ],
    [
      'a value of one, about the row',
      (p) =>
        coalesce(
          about('users', (u) => u.id.eq(p.user_id))
            .limit(1)
            .asValue(),
          0,
        ).gt(1),
      ({ user_id }) => user_id === 2,
    ],
    ['two of them', (p) => and(p.id.in(ids('seen')), not(p.id.in(ids('twice')))), ({ id }) => id === 4],
    ['in a recursion', (p) => p.id.in(ids('led')), ({ id }) => id === 4 || id === 5 || id === 1],
    ['not in a recursion', (p) => not(p.id.in(ids('led'))), ({ id }) => id === 2 || id === 3],
    [
      'in one put together with a query about the row',
      (p) =>
        p.id.in(
          ids('twice').union((d: any) =>
            d
              .from({ t: 'twin_posts' })
              .where(({ t }: any) => t.id.eq(p.id))
              .where(({ t }: any) => t.views.eq(0))
              .select(({ t }: any) => ({ id: t.id })),
          ),
        ),
      ({ id }) => id < 4,
    ],
  ];

  it.each(CONDITIONS)('deletes and changes what it finds: %s', async (_, condition, model) => {
    expect(await db.deleteFrom('twin_posts').where(condition).run()).toBe(POSTS.filter(model).length);
    expect(await stored()).toEqual(POSTS.filter((post) => !model(post)));

    await db.deleteFrom('twin_posts').all().run();
    await db.insertInto('twin_posts').values(POSTS).run();
    await db.update('twin_posts').set({ title: 'hit' }).where(condition).run();
    expect(await stored()).toEqual(POSTS.map((post) => (model(post) ? { ...post, title: 'hit' } : post)));
    expect(POSTS.filter(model).length).toBeGreaterThan(0);
    expect(POSTS.filter(model).length).toBeLessThan(POSTS.length);
  });

  it('writes a value of one, also of the table that is written, and into a new row', async () => {
    const most = (name: string) =>
      root()
        .from({ s: name })
        .select(({ s }: any, fn: any) => ({ x: fn.max(s.views) }))
        .asValue();
    const own = (p: any) =>
      root()
        .from({ s: 'seen' })
        .where(({ s }: any) => s.id.eq(p.id))
        .select(({ s }: any) => ({ x: s.views }))
        .limit(1)
        .asValue();

    await db
      .update('twin_posts')
      .set((p: any) => ({ views: coalesce(own(p), most('led')) }))
      .where((p: any) => p.id.gt(1))
      .run();
    expect((await stored()).map(({ views }) => views)).toEqual([10, 3, 10, 5, 10]);
    await db
      .insertInto('twin_posts')
      .values({
        id: 6,
        title: 'n',
        views: root()
          .from({ s: 'users' })
          .select((_: unknown, fn: any) => ({ x: fn.count() }))
          .asValue(),
      })
      .run();
    expect((await stored()).at(-1)).toMatchObject({ id: 6, views: 3 });
    // MySQL takes no query over the written table here, also not under a name.
    const users = () =>
      db
        .cte('users', (d: any) => d.from('twin_users'))
        .from({ s: 'users' })
        .select(({ s }: any, fn: any) => ({ x: fn.max(s.id) }))
        .asValue();

    await db
      .insertInto('twin_posts')
      .values({ id: 6, title: 'n', views: 0 })
      .onConflict((p: any) => p.id)
      .doUpdate((p: any, fresh: any) => ({ title: fresh.title, views: coalesce(users(), p.views) }))
      .run();
    expect((await stored()).at(-1)).toMatchObject({ id: 6, title: 'n', views: 3 });
  });

  it.runIf(driver !== 'mysql')('gives back the rows it found', async () => {
    expect(
      await db
        .deleteFrom('twin_posts')
        .where((p: any) => p.id.in(ids('twice')))
        .returning((p: any) => ({ id: p.id }))
        .rows(),
    ).toHaveLength(2);
  });

  /** The posts with more than two views, each with a value that is computed where the body reads it, not where the query selects it. */
  const marks = () =>
    db.cte('marks', (d: any) =>
      d
        .from({
          q: d
            .from('twin_posts')
            .where((p: any) => p.views.gt(2))
            .select((p: any) => ({ uid: p.id, mark: constant('yes') })),
        })
        .select(({ q }: any) => ({ uid: q.uid, mark: q.mark })),
    );
  const unmarked = () =>
    marks()
      .from({ u: 'twin_posts' })
      .leftJoin({ a: 'marks' }, ({ u, a }: any) => a.uid.eq(u.id))
      .where(({ a }: any) => a.mark.isNull())
      .select(({ u }: any) => ({ id: u.id }));

  it('gives NULL for a computed value of a named query where the outer join finds no row', async () => {
    expect((await unmarked().rows()).map((row: any) => row.id).sort()).toEqual([3, 5]);
    expect(
      await marks()
        .from({ b: 'marks' })
        .leftJoin({ a: 'marks' }, ({ a, b }: any) => and(a.uid.eq(b.uid), b.uid.eq(1)))
        .orderBy(({ b }: any) => b.uid)
        .select(({ a, b }: any) => ({ own: b.mark, other: a.mark }))
        .rows(),
    ).toEqual([
      { own: 'yes', other: 'yes' },
      { own: 'yes', other: null },
      { own: 'yes', other: null },
    ]);
  });

  it('writes by an anti-join over a named query as it reads it', async () => {
    const condition = (p: any) => not(p.id.in(unmarked()));

    expect(await db.deleteFrom('twin_posts').where(condition).run()).toBe(3);
    expect((await stored()).map(({ id }) => id)).toEqual([3, 5]);
    await db.deleteFrom('twin_posts').all().run();
    await db.insertInto('twin_posts').values(POSTS).run();
    await db.update('twin_posts').set({ title: 'hit' }).where(condition).run();
    expect((await stored()).filter((post) => post.title === 'hit').map(({ id }) => id)).toEqual([1, 2, 4]);
  });

  it('never cuts a long value of sql in a named query: MySQL refuses it', async () => {
    const long = 'a'.repeat(200_000);
    const own = () => db.cte('long', (d: any) => d.from('twin_users').select(() => ({ x: sql`${long}` })));
    const inner = () =>
      db.cte('long', (d: any) =>
        d.from({ q: d.from('twin_users').select(() => ({ x: sql`${long}` })) }).select(({ q }: any) => ({ x: q.x })),
      );

    for (const query of [own, inner]) {
      const read = async () => query().from('long').rows();

      if (driver === 'mysql') await expect(read()).rejects.toThrow('too long for `sql`');
      else expect((await read())[0].x).toHaveLength(200_000);
    }
  });

  /** The posts under names, each of them a way to read every id of the table the write is about. */
  const whole = () => {
    const posts = (d: any) => d.from({ o: 'twin_posts' }).select(({ o }: any) => ({ id: o.id, user_id: o.user_id }));

    return db
      .cte('renamed', (d: any) => d.from({ g: 'twin_posts' }).select(({ g }: any) => ({ key: g.id })))
      .cte('again', (d: any) => d.from('renamed'))
      .recursiveCte('tree', {
        start: (d: any) => d.from({ g: 'twin_posts' }).select(({ g }: any) => ({ key: g.id })),
        next: (d: any) => d.from({ t: 'tree' }).select(({ t }: any) => ({ key: t.key })),
      })
      .cte('put', (d: any) => posts(d).union(posts))
      .cte('every', (d: any) => d.from('twin_posts'))
      .cte('flagged', (d: any) =>
        d.from('twin_posts').select((p: any) => ({ id: p.id, mark: constant('yes'), here: p.id.isNotNull() })),
      );
  };

  const same = (name: string) =>
    whole()
      .from(name)
      .select((q: any) => ({ id: q.id }));
  const filtered = (where: (q: any) => unknown) => (p: any) =>
    p.id.in(
      whole()
        .from('every')
        .where(where)
        .select((q: any) => ({ id: q.id })),
    );
  const marked = (where: (q: any) => unknown) => (p: any) =>
    p.id.in(
      whole()
        .from('flagged')
        .where(where)
        .select((q: any) => ({ id: q.id })),
    );
  const every = () => db.from({ o: 'twin_posts' }).select(({ o }: any) => ({ id: o.id }));
  /** Trees that start with every post, and names over them and over computed columns. */
  const trees = () =>
    db
      .recursiveCte('tree', {
        start: (d: any) => d.from({ g: 'twin_posts' }).select(({ g }: any) => ({ key: g.id, zero: constant(0) })),
        next: (d: any) =>
          d
            .from({ t: 'tree' })
            .where(({ t }: any) => t.key.eq(0))
            .select(({ t }: any) => ({ key: t.key, zero: t.zero })),
      })
      .recursiveCte('deep', {
        start: (d: any) => d.from({ g: 'twin_posts' }).select(({ g }: any) => ({ key: g.id })),
        next: (d: any) => d.from({ t: 'deep' }).select(({ t }: any) => ({ key: t.key })),
        maxDepth: 2,
      })
      .cte('over', (d: any) => d.from({ y: 'tree' }).select(({ y }: any) => all(y)))
      .cte('levels', (d: any) => d.from({ y: 'deep' }).select(({ y }: any) => ({ key: y.key, level: y.depth })))
      .cte('computed', (d: any) =>
        d.from('twin_posts').select((p: any) => ({ key: p.id, owner: coalesce(p.user_id, 0), late: p.id.gt(2) })),
      );
  const over = (name: string, where: (x: any) => unknown) => (p: any) =>
    p.id.in(
      trees()
        .from({ x: name })
        .where(({ x }: any) => where(x))
        .select(({ x }: any) => ({ key: x.key })),
    );
  const likeATable = (name: string, where: (x: any) => unknown) => (p: any) =>
    p.id.in(
      db
        .from({ x: trees().from(name) })
        .where(({ x }: any) => where(x))
        .select(({ x }: any) => ({ key: x.key })),
    );
  /** Two that differ in a column beside the key: `except()` takes no row away, although their keys are the same. */
  const apart = (d: any) => posts(d, (o) => o.views).except((e: any) => posts(e, () => constant(null)));
  const keyOf = (query: any, key = 'id') => query.select((x: any) => ({ id: x[key] }));
  const keyInside = (query: any) => db.from({ x: query }).select(({ x }: any) => ({ id: x.id }));
  const none = (d: any) =>
    d
      .from({ o: 'twin_posts' })
      .where(({ o }: any) => o.id.in([]))
      .select(({ o }: any) => ({ id: o.id, c: o.views }));
  const EVERY: [string, (p: any) => unknown][] = [
    ['except() of two that differ in a column beside the key, under a name', (p) => p.id.in(keyOf(db.cte('a', apart).from('a')))],
    ['the same read like a table', (p) => p.id.in(keyInside(apart(db)))],
    [
      'the same where a tree starts',
      (p) =>
        p.id.in(
          keyOf(
            db
              .recursiveCte('a', {
                start: apart,
                next: (d: any) =>
                  d
                    .from({ t: 'a' })
                    .where(({ t }: any) => t.id.eq(0))
                    .select(({ t }: any) => ({ id: t.id, c: t.c })),
              })
              .from('a'),
          ),
        ),
    ],
    ['the same put together with a third', (p) => p.id.in(keyOf(db.cte('a', (d: any) => apart(d).union(none)).from('a')))],
    ['the same inside one of two put together, read like a table', (p) => p.id.in(keyInside(none(db).union(apart)))],
    [
      'the same under a second name, with the key twice',
      (p) =>
        p.id.in(
          keyOf(
            db
              .cte('a', apart)
              .cte('b', (d: any) => d.from({ y: 'a' }).select(({ y }: any) => ({ key: y.id, twin: y.id })))
              .from('b'),
            'key',
          ),
        ),
    ],
    ['a tree under one more name: not NULL', over('over', (x) => x.key.isNotNull())],
    ['a tree read like a table: not NULL', likeATable('tree', (x) => x.key.isNotNull())],
    ['a tree under one more name: what start gives as constant()', over('over', (x) => x.zero.eq(0))],
    ['a computed column that is never NULL: coalesce()', over('computed', (x) => x.owner.isNotNull())],
    ['a computed column that is never NULL: a condition', over('computed', (x) => x.late.isNotNull())],
    ['the depth of a tree', over('deep', (x) => x.depth.gte(1))],
    [
      'the depth of a tree that starts without select()',
      (p) =>
        p.id.in(
          db
            .recursiveCte('plain', {
              start: (d: any) => d.from('twin_posts'),
              next: (d: any) =>
                d.from({ t: 'plain' }).select(({ t }: any) => ({ id: t.id, user_id: t.user_id, title: t.title, views: t.views })),
              maxDepth: 2,
            })
            .from('plain')
            .where((t: any) => t.depth.gte(1))
            .select((t: any) => ({ id: t.id })),
        ),
    ],
    ['the depth of a tree, under another name', over('levels', (x) => x.level.gte(1))],
    ['the depth of a tree read like a table', likeATable('deep', (x) => x.depth.gte(1))],
    [
      'the depth of a tree without select(), renamed under a second name',
      (p) =>
        p.id.in(
          db
            .recursiveCte('plain', {
              start: (d: any) => d.from('twin_posts'),
              next: (d: any) =>
                d.from({ t: 'plain' }).select(({ t }: any) => ({ id: t.id, user_id: t.user_id, title: t.title, views: t.views })),
              maxDepth: 2,
            })
            .cte('v', (d: any) => d.from({ y: 'plain' }).select(({ y }: any) => ({ id: y.id, level: y.depth })))
            .from({ x: 'v' })
            .where(({ x }: any) => x.level.gte(0))
            .select(({ x }: any) => ({ id: x.id })),
        ),
    ],
    [
      'not in the rows that two queries both give',
      (p) => {
        const posts = (n: string) => (d: any) => d.from({ o: 'twin_posts' }).select(({ o }: any) => ({ id: o.id, n: o[n] }));

        return not(
          p.id.in(
            db
              .cte('both', (d: any) => posts('id')(d).intersect(posts('views')))
              .from('both')
              .select((b: any) => ({ id: b.id })),
          ),
        );
      },
    ],
    [
      'not in one other column that all() leaves',
      (p) =>
        not(
          p.id.in(
            db
              .cte('one', (d: any) =>
                d.from({ o: 'twin_posts' }).select(({ o }: any) => anyAll(o, { except: ['id', 'user_id', 'title'] })),
              )
              .from('one'),
          ),
        ),
    ],
    [
      'a name that the second of two all() gives',
      (p) =>
        p.id.in(
          db
            .from({
              q: db.from({ i: 'twin_posts' }).select(({ i }: any) => ({
                ...anyAll(p, { except: ['id'] }),
                ...anyAll(i, { except: ['user_id', 'title', 'views'] }),
              })),
            })
            .select(({ q }: any) => ({ id: q.id })),
        ),
    ],
    ['another name, without select()', (p) => p.id.in(whole().from('renamed'))],
    [
      'another name, with all()',
      (p) =>
        p.id.in(
          whole()
            .from('renamed')
            .select((r: any) => all(r)),
        ),
    ],
    ['another name, through two', (p) => p.id.in(whole().from('again'))],
    ['another name, out of a recursion', (p) => p.id.in(whole().from('tree'))],
    [
      'another name, put together',
      (p) =>
        p.id.in(
          whole()
            .from('renamed')
            .union((d: any) => d.from('again')),
        ),
    ],
    [
      'another name, read like a table',
      (p) => p.id.in(db.from({ q: whole().from('renamed') }).select(({ q }: any) => ({ key: q.key }))),
    ],
    ['one column of two put together, under a name', (p) => p.id.in(same('put'))],
    [
      'one column of two put together, read like a table',
      (p) => {
        const both = (d: any) => d.from({ o: 'twin_posts' }).select(({ o }: any) => ({ id: o.id, user_id: o.user_id }));

        return p.id.in(db.from({ q: both(db).union(both) }).select(({ q }: any) => ({ id: q.id })));
      },
    ],
    ['every id read like a table', (p) => p.id.in(db.from({ q: every() }).select(({ q }: any) => ({ id: q.id })))],
    ['a filter that holds for each: contains()', filtered((q) => q.title.contains(''))],
    ['a filter that holds for each: an empty list', filtered((q) => q.id.notIn([]))],
    ['a filter that holds for each: not NULL', filtered((q) => q.id.isNotNull())],
    ['a filter that holds for each: beside itself', filtered((q) => q.id.eq(q.id))],
    ['a filter that holds for each: sql', filtered(() => sql`1 = 1`)],
    ['a filter that holds for each: or true', filtered((q) => or(q.views.eq(1), constant(true)))],
    ['a filter that holds for each: a constant column', marked((q) => q.mark.eq('yes'))],
    ['a filter that holds for each: a condition column', marked((q) => q.here)],
  ];

  /** A body beside a condition of its reader that keeps every post, though no one column of the body says so. */
  const posts = (d: any, c: (p: any) => unknown) => d.from({ o: 'twin_posts' }).select(({ o }: any) => ({ id: o.id, c: c(o) }));
  const either = (one: (p: any) => unknown, other: (p: any) => unknown) => (d: any) =>
    posts(d, one).unionAll((e: any) => posts(e, other));
  const BODIES: [string, (d: any) => any, (x: any) => unknown][] = [
    [
      'a column beside NULL, not NULL',
      either(
        (o) => o.views,
        () => constant(null),
      ),
      (x) => x.c.isNotNull(),
    ],
    [
      'a column beside NULL, NULL',
      either(
        (o) => o.views,
        () => constant(null),
      ),
      (x) => x.c.isNull(),
    ],
    [
      'a column beside a value of its own',
      either(
        (o) => o.title,
        () => constant('own'),
      ),
      (x) => x.c.eq('own'),
    ],
    ['a condition that never holds, not()', (d) => posts(d, (o) => o.id.isNull()), (x) => not(x.c)],
    ['a condition that never holds, eq(false)', (d) => posts(d, (o) => o.id.isNull()), (x) => x.c.eq(false)],
    ['an empty list, not()', (d) => posts(d, (o) => o.id.in([])), (x) => not(x.c)],
    ['two columns of one value, compared', (d) => posts(d, (o) => o.id), (x) => x.c.eq(x.id)],
  ];
  /** The same body under a name, two names, a derived table and a tree. */
  const READERS: [string, (body: (d: any) => any) => any][] = [
    ['under a name', (body) => db.cte('a', body).from({ x: 'a' })],
    [
      'under two names',
      (body) =>
        db
          .cte('a', body)
          .cte('b', (d: any) => d.from({ y: 'a' }).select(({ y }: any) => ({ id: y.id, c: y.c })))
          .from({ x: 'b' }),
    ],
    ['read like a table', (body) => db.from({ x: body(db) })],
    [
      'where a tree starts',
      (body) =>
        db
          .recursiveCte('a', {
            start: body,
            next: (d: any) =>
              d
                .from({ t: 'a' })
                .where(({ t }: any) => t.id.eq(0))
                .select(({ t }: any) => ({ id: t.id, c: t.c })),
          })
          .from({ x: 'a' }),
    ],
  ];

  it.each(BODIES.flatMap(([what, body, where]) => READERS.map(([how, read]) => [`${what}, ${how}`, body, where, read] as const)))(
    'refuses a write by every row: %s',
    async (_, body, where, read) => {
      const condition = (p: any) =>
        p.id.in(
          read(body)
            .where(({ x }: any) => where(x))
            .select(({ x }: any) => ({ id: x.id })),
        );

      for (const write of [
        () => db.deleteFrom('twin_posts').where(condition),
        () => db.update('twin_posts').set({ title: 'x' }).where(condition),
      ])
        await expect((async () => write().run())()).rejects.toThrow('may hold for every row');
      expect(await stored()).toEqual(POSTS);
    },
  );

  /** One group for each post, so what is computed of a group is never NULL. */
  const groups = (d: any) =>
    d
      .from({ o: 'twin_posts' })
      .groupBy(({ o }: any) => o.id)
      .select(({ o }: any, fn: any) => ({
        id: o.id,
        n: fn.count(),
        low: fn.min(o.views),
        top: fn.max(o.views),
        many: fn.count().gt(3),
      }));
  /** A derived table inside the condition that reads the row of the reader: it holds rows where `about` does. */
  const readingRow = (about: () => unknown) =>
    db.from({
      z: db
        .from({ u: 'twin_users' })
        .where(about)
        .select(({ u }: any) => ({ id: u.id })),
    });
  const zid = ({ z }: any) => ({ id: z.id });
  const KEEPS_ALL: [string, (d: any) => any, (x: any) => unknown][] = [
    ['an empty list beside count()', groups, (x) => x.n.notIn([])],
    ['count() is not NULL', groups, (x) => x.n.isNotNull()],
    ['what always holds beside a count', groups, (x) => or(x.id.isNotNull(), x.n.gt(5))],
    ['min() is not NULL', groups, (x) => x.low.isNotNull()],
    ['max() is not NULL', groups, (x) => coalesce(x.top, 0).isNotNull()],
    ['a condition on count() is not NULL', groups, (x) => x.many.isNotNull()],
    [
      'a derived table in exists()',
      (d) => posts(d, (o) => o.views),
      (x) => exists(readingRow(() => x.id.isNotNull()).select(zid)),
    ],
    [
      'two derived tables put together in exists()',
      (d) => posts(d, (o) => o.views),
      (x) =>
        exists(
          db
            .from({
              q: readingRow(() => x.id.isNotNull())
                .select(zid)
                .union(() => readingRow(() => x.id.isNotNull()).select(zid)),
            })
            .select(({ q }: any) => ({ id: q.id })),
        ),
    ],
  ];

  it.each(
    KEEPS_ALL.flatMap(([what, body, where]) =>
      READERS.slice(0, 3).map(([how, read]) => [`${what}, ${how}`, body, where, read] as const),
    ),
  )('refuses a write by every row: %s', async (_, body, where, read) => {
    const own = read === READERS[1]![1] ? READERS[0]![1] : read;
    const condition = (p: any) =>
      p.id.in(
        (read === READERS[1]![1]
          ? db
              .cte('a', body)
              .cte('b', (d: any) => d.from({ y: 'a' }).select(({ y }: any) => all(y)))
              .from({ x: 'b' })
          : own(body)
        )
          .where(({ x }: any) => where(x))
          .select(({ x }: any) => ({ id: x.id })),
      );

    await expect((async () => db.deleteFrom('twin_posts').where(condition).run())()).rejects.toThrow('may hold for every row');
    expect(await stored()).toEqual(POSTS);
  });

  it.each(EVERY)('refuses a write by every row: %s', async (_, condition) => {
    for (const write of [
      () => db.deleteFrom('twin_posts').where(condition),
      () => db.update('twin_posts').set({ title: 'x' }).where(condition),
    ])
      await expect((async () => write().run())()).rejects.toThrow('may hold for every row');
    expect(await stored()).toEqual(POSTS);
  });

  it('takes a filter on a query with a name, or on one read like a table, that leaves rows out', async () => {
    const root = () =>
      db
        .cte('every', (d: any) => d.from('twin_posts'))
        .cte('flat', (d: any) =>
          d.from('twin_posts').select((p: any) => ({ key: p.id, owner: coalesce(p.user_id, 0), title: p.title, views: p.views })),
        );
    const every = (where: (q: any) => unknown) => (p: any) =>
      p.id.in(
        root()
          .from('every')
          .where(where)
          .select((q: any) => ({ id: q.id })),
      );
    const flat = (where: (q: any) => unknown) => (p: any) =>
      p.id.in(
        root()
          .from('flat')
          .where(where)
          .select((q: any) => ({ key: q.key })),
      );
    const chosen = (query: any, where: (q: any) => unknown) => (p: any) =>
      p.id.in(query.where(where).select((q: any) => ({ key: q.key })));
    const plain = (d: any) => d.from('twin_posts').select((p: any) => ({ key: p.id }));
    const lateOf = (query: any) => query.select(({ y }: any) => ({ key: y.key, late: y.key.gt(2) }));
    const down = (where: (q: any) => unknown) =>
      chosen(
        db
          .cte('a', plain)
          .cte('b', (d: any) => lateOf(d.from({ y: 'a' })))
          .from('b'),
        where,
      );
    const inside = (where: (q: any) => unknown) =>
      chosen(db.cte('b', (d: any) => lateOf(d.from({ y: plain(d) }))).from('b'), where);
    const outside = (where: (q: any) => unknown) => (p: any) =>
      p.id.in(
        db
          .from({ q: lateOf(db.from({ y: db.cte('a', plain).from('a') })) })
          .where(({ q }: any) => where(q))
          .select(({ q }: any) => ({ key: q.key })),
      );
    const keys = (d: any) =>
      d
        .from({ o: 'twin_posts' })
        .select(({ o }: any) => ({ id: o.id }))
        .except((e: any) =>
          e
            .from({ o: 'twin_posts' })
            .where(({ o }: any) => o.views.gt(2))
            .select(({ o }: any) => ({ id: o.id })),
        );
    const top = (where: (q: any) => unknown) =>
      chosen(
        db
          .cte('g', (d: any) =>
            d
              .from({ o: 'twin_posts' })
              .groupBy(({ o }: any) => o.id)
              .select(({ o }: any, fn: any) => ({ key: o.id, top: fn.max(o.views) })),
          )
          .from('g'),
        where,
      );
    const own = (where: (q: any) => unknown) =>
      chosen(db.cte('g', (d: any) => d.from('twin_posts').select((p: any) => ({ key: p.id }))).from('g'), where);
    const counted = (where: (q: any) => unknown) =>
      chosen(
        db
          .cte('g', (d: any) =>
            d
              .from({ o: 'twin_posts' })
              .groupBy(({ o }: any) => o.id)
              .select(({ o }: any, fn: any) => ({ key: o.id, n: fn.count() })),
          )
          .from('g'),
        where,
      );
    const some = (where: (q: any) => unknown) =>
      chosen(
        db
          .recursiveCte('tree', {
            start: (d: any) =>
              d
                .from('twin_posts')
                .where((p: any) => p.id.gt(2))
                .select((p: any) => ({ key: p.id })),
            next: (d: any) => d.from({ t: 'tree' }).select(({ t }: any) => ({ key: t.key })),
            maxDepth: 2,
          })
          .from('tree'),
        where,
      );
    const conditions: [string, (p: any) => unknown, (post: Post) => boolean][] = [
      ['more', every((q) => q.views.gt(2)), ({ views }) => views > 2],
      ['equal', every((q) => q.views.eq(0)), ({ views }) => views === 0],
      ['text', every((q) => q.title.eq('a')), ({ title }) => title === 'a'],
      ['NULL', every((q) => q.user_id.isNull()), ({ user_id }) => user_id === null],
      ['not NULL', every((q) => q.user_id.isNotNull()), ({ user_id }) => user_id !== null],
      ['contains()', every((q) => q.title.contains('b')), ({ title }) => title === 'b'],
      ['a list', every((q) => q.id.in([1, 2])), ({ id }) => id < 3],
      ['a computed column', flat((q) => q.owner.eq(0)), ({ user_id }) => user_id === null],
      ['another name', flat((q) => q.key.lt(3)), ({ id }) => id < 3],
      ['a computed condition, two names down', down((q) => q.late), ({ id }) => id > 2],
      ['a computed condition under a derived table', inside((q) => q.late), ({ id }) => id > 2],
      ['a computed condition read like a table', outside((q) => q.late), ({ id }) => id > 2],
      ['except() of the keys alone', (p) => p.id.in(keyOf(db.cte('a', keys).from('a'))), ({ views }) => views <= 2],
      ['except() of the keys alone, read like a table', (p) => p.id.in(keyInside(keys(db))), ({ views }) => views <= 2],
      ['max() of its groups', top((q) => q.top.gt(3)), ({ views }) => views > 3],
      [
        'a derived table in the condition of a reader',
        own((q) => exists(readingRow(() => q.key.gt(2)).select(zid))),
        ({ id }) => id > 2,
      ],
      [
        'a derived table in the condition that names the row of the reader',
        own((q) =>
          exists(
            readingRow(() => q.key.lt(3))
              .where(({ z }: any) => z.id.eq(q.key))
              .select(zid),
          ),
        ),
        ({ id }) => id < 3,
      ],
      ['a count of its groups', counted((q) => q.n.gt(1)), () => false],
      ['the depth of a tree that starts with some', some((t) => t.depth.gte(1)), ({ id }) => id > 2],
    ];

    for (const [what, condition, model] of conditions) {
      expect(await db.deleteFrom('twin_posts').where(condition).run(), what).toBe(POSTS.filter(model).length);
      expect(await stored(), what).toEqual(POSTS.filter((post) => !model(post)));
      await db.deleteFrom('twin_posts').all().run();
      await db.insertInto('twin_posts').values(POSTS).run();
    }
  });

  it('refuses a condition that may hold for every row, as it does for a query on the spot', async () => {
    const all = (d: any) => d.from('twin_posts').select((p: any) => ({ id: p.id }));
    const reading = (name: string) =>
      db
        .cte('all', all)
        .cte('again', (d: any) => d.from('all'))
        .recursiveCte('tree', { start: all, next: (d: any) => d.from({ t: 'tree' }).select(({ t }: any) => ({ id: t.id })) })
        .from(name);
    const conditions: Record<string, (p: any) => unknown> = {
      'every id': (p) => p.id.in(reading('all')),
      'every id of a table without select()': (p) =>
        p.id.in(
          db
            .cte('t', (d: any) => d.from('twin_posts'))
            .from('t')
            .select((t: any) => ({ id: t.id })),
        ),
      'every id through two': (p) => p.id.in(reading('again').select((a: any) => ({ id: a.id }))),
      'every id of a recursion': (p) => p.id.in(reading('tree').select((t: any) => ({ id: t.id }))),
      'a query that says nothing of the row': () => exists(ids('users')),
      'one that holds nothing, negated': () =>
        not(
          exists(
            root()
              .from('users')
              .where((u: any) => u.id.in([]))
              .select((u: any) => ({ id: u.id })),
          ),
        ),
      'a value that says nothing of the row': () =>
        root()
          .from({ u: 'users' })
          .select((_: unknown, fn: any) => ({ n: fn.count() }))
          .asValue()
          .gt(0),
    };

    for (const [what, condition] of Object.entries(conditions))
      for (const write of [
        () => db.deleteFrom('twin_posts').where(condition),
        () => db.update('twin_posts').set({ title: 'x' }).where(condition),
      ])
        await expect((async () => write().run())(), what).rejects.toThrow('may hold for every row');
    expect(await stored()).toEqual(POSTS);
  });
});
