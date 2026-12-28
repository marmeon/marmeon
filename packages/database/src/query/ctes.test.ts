import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql as kyselySql } from 'kysely';
import { drivers, freshConnections, unfresh } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import { kin, SECRET, type KinTables } from './__fixtures__/kin.ts';
import { coalesce, exists, not, or, readsOn, selecting, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf, type QueryRoot } from './database.ts';
import { leavesOut, rowOf } from './effective.ts';
import { column, inQuery, source } from './nodes.ts';
import { cursorPaginate, paginate } from './pages.ts';
import { all, countOf, has, many, one, related } from './relations.ts';
import { render } from './render.ts';
import { checkSeekable } from './seek.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

describe.each(drivers)('queries with a name, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  let writable: QueryRoot<KinTables, KinTables>;
  const db = readsOn<KinTables>(() => connections.get());
  /** What a caller without types can write. */
  const untyped = db as any;

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'ctes'));
    writable = databaseOf(connections.get<KinTables>()) as never;
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(query: () => unknown, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect((async () => (query() as { rows(): Promise<unknown> }).rows())()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  /** Users with how many posts they have. */
  const counted = () =>
    db.cte('counted', (db) =>
      db
        .from({ p: 'twin_posts' })
        .where(({ p }) => p.user_id.isNotNull())
        .groupBy(({ p }) => p.user_id)
        .select(({ p }, fn) => ({ user_id: p.user_id, posts: fn.count(), last: fn.max(p.id) })),
    );

  describe('reading one', () => {
    it('by its name, by an alias and by a join', async () => {
      expect(
        await counted()
          .from('counted')
          .orderBy((c) => c.user_id)
          .rows(),
      ).toEqual([
        { user_id: 1, posts: 2, last: 2 },
        { user_id: 2, posts: 1, last: 3 },
        { user_id: 99, posts: 1, last: 5 },
      ]);
      expect(
        await counted()
          .from({ u: 'twin_users' })
          .leftJoin({ c: 'counted' }, ({ u, c }) => c.user_id.eq(u.id))
          .where(({ u }) => u.id.lte(3))
          .orderBy(({ u }) => u.id)
          .select(({ u, c }) => ({ name: u.name, posts: c.posts }))
          .rows(),
      ).toEqual([
        { name: 'ada', posts: 2 },
        { name: 'bob', posts: 1 },
        { name: 'cid', posts: null },
      ]);
      expect(log.map(({ sql: text }) => text.match(/ as \(/g)?.length)).toEqual([1, 1]);
      expect(log[0]!.sql).toMatch(/^with ["`]__marmeon_cte_1["`] as \(select /);
    });

    it('twice in one query, which writes it once', async () => {
      const rows = await counted()
        .from({ a: 'counted' })
        .innerJoin({ b: 'counted' }, ({ a, b }) => b.posts.lt(a.posts))
        .orderBy(({ b }) => b.user_id)
        .select(({ a, b }) => ({ a: a.user_id, b: b.user_id }))
        .rows();

      expect(rows).toEqual([
        { a: 1, b: 2 },
        { a: 1, b: 99 },
      ]);
      expect(log[0]!.sql.match(/group by/g)).toHaveLength(1);
    });

    it('stands in the text once where more is computed than the columns of tables, and on MySQL only there', async () => {
      const posts = (d: any) => d.from({ p: 'twin_posts' });
      const columns = ({ p }: any) => ({ id: p.id, user_id: p.user_id });
      const bodies: Record<string, [build: (d: any) => any, apart: boolean]> = {
        columns: [(d) => posts(d).select(columns), true],
        joined: [
          (d) =>
            posts(d)
              .innerJoin({ u: 'twin_users' }, ({ p, u }: any) => u.id.eq(p.user_id))
              .select(columns),
          true,
        ],
        computed: [(d) => posts(d).select(({ p }: any) => ({ id: p.id, user_id: coalesce(p.user_id, 0) })), false],
        distinct: [(d) => posts(d).select(columns).distinct(), false],
        limited: [
          (d) =>
            posts(d)
              .orderBy(({ p }: any) => p.id)
              .select(columns)
              .limit(3),
          false,
        ],
        skipping: [
          (d) =>
            posts(d)
              .orderBy(({ p }: any) => p.id)
              .select(columns)
              .offset(1),
          false,
        ],
        grouped: [
          (d) =>
            posts(d)
              .groupBy(({ p }: any) => [p.id, p.user_id])
              .select(columns),
          false,
        ],
        named: [(d) => d.from({ p: 'columns' }).select(columns), false],
      };
      let root = untyped;

      for (const [name, [build]] of Object.entries(bodies)) root = root.cte(name, build);
      for (const [name, [, apart]] of Object.entries(bodies)) {
        await root
          .from({ a: name })
          .innerJoin({ b: name }, ({ a, b }: any) => b.id.eq(a.id))
          .select(({ a, b }: any) => ({ a: a.id, b: b.id }))
          .rows();
        const read =
          driver === 'mysql'
            ? /\(select \* from `__marmeon_cte_\d+` limit 18446744073709551615\) as `[ab]`/g
            : /"__marmeon_cte_\d+" as "[ab]"/g;

        expect([name, [...log.at(-1)!.sql.matchAll(read)].length]).toEqual([name, driver === 'mysql' && apart ? 0 : 2]);
      }
    });

    it('from another one, and a value in both in the order of the text', async () => {
      const rows = await db
        .cte('old', (db) =>
          db
            .from('twin_posts')
            .where((p) => p.id.lte(4))
            .select((p) => ({ id: p.id, title: p.title })),
        )
        .cte('some', (db) =>
          db
            .from('old')
            .where((o) => o.title.eq('a'))
            .select((o) => ({ id: o.id })),
        )
        .from({ s: 'some' })
        .innerJoin({ o: 'old' }, ({ s, o }) => o.id.gte(s.id))
        .where(({ s }) => s.id.eq(3))
        .orderBy(({ o }) => o.id)
        .select(({ s, o }) => ({ s: s.id, o: o.id, title: coalesce(o.title, 'none') }))
        .rows();

      expect(rows).toEqual([
        { s: 3, o: 3, title: 'a' },
        { s: 3, o: 4, title: 'c' },
      ]);
    });

    it('in every place a query can stand, under one name each', async () => {
      const root = counted();
      const busy = root
        .from('counted')
        .where((c) => c.posts.gt(1))
        .select((c) => ({ user_id: c.user_id }));
      const users = () => db.from('twin_users').orderBy((u) => u.id);
      const ids = async (query: { rows(): Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id);

      expect(await ids(users().where((u) => u.id.in(busy)))).toEqual([1]);
      expect(await ids(users().where((u) => not(u.id.in(busy))))).toEqual([2, 3, 4, 5]);
      expect(
        await ids(
          users().where((u) =>
            exists(
              root
                .from('counted')
                .where((c) => c.user_id.eq(u.id))
                .select((c) => ({ x: c.posts })),
            ),
          ),
        ),
      ).toEqual([1, 2]);
      expect(
        await db
          .from({ q: busy })
          .innerJoin({ u: 'twin_users' }, ({ q, u }) => u.id.eq(q.user_id))
          .select(({ u }) => ({ name: u.name }))
          .rows(),
      ).toEqual([{ name: 'ada' }]);
      expect(
        await users()
          .where((u) => u.id.lte(3))
          .select((u) => ({
            id: u.id,
            posts: root
              .from({ c: 'counted' })
              .where(({ c }) => c.user_id.eq(u.id))
              .select((_, fn) => ({ n: fn.count() }))
              .asValue(),
            rows: many(
              root
                .from('counted')
                .where((c) => c.user_id.eq(u.id))
                .select((c) => ({ last: c.last })),
            ),
            first: one(
              root
                .from('counted')
                .where((c) => c.user_id.gte(u.id))
                .orderBy((c) => c.user_id)
                .select((c) => ({ last: c.last })),
            ),
          }))
          .rows(),
      ).toEqual([
        { id: 1, posts: 1, rows: [{ last: 2 }], first: { last: 2 } },
        { id: 2, posts: 1, rows: [{ last: 3 }], first: { last: 3 } },
        { id: 3, posts: 0, rows: [], first: { last: 5 } },
      ]);
      // One name in one statement, also where three queries read it.
      expect(log.at(-1)!.sql.match(/group by/g)).toHaveLength(1);
    });

    it('in queries put together, on either side and before the first', async () => {
      const both = await counted()
        .from('counted')
        .select((c) => ({ id: c.user_id }))
        .except((db) =>
          db
            .from({ c: 'counted' })
            .where(({ c }) => c.posts.eq(1))
            .select(({ c }) => ({ id: c.user_id })),
        )
        .unionAll((db) =>
          db
            .from({ c: 'counted' })
            .where(({ c }) => c.user_id.eq(2))
            .select(({ c }) => ({ id: c.user_id })),
        )
        .orderBy((r) => r.id)
        .rows();

      expect(both).toEqual([{ id: 1 }, { id: 2 }]);
      const inside = await db
        .cte('either', (db) =>
          db
            .from('twin_users')
            .select((u) => ({ text: u.name }))
            .union((db) => db.from('twin_posts').select((p) => ({ text: p.title }))),
        )
        .from('either')
        .orderBy((e) => e.text)
        .rows();

      expect(inside.map(({ text }) => text)).toEqual(['a', 'ada', 'b', 'bob', 'c', 'cid', 'eve']);
    });

    it('with an order and a limit of its own', async () => {
      const newest = db.cte('newest', (db) =>
        db
          .from('twin_posts')
          .orderBy((p) => p.id, 'desc')
          .limit(2),
      );

      expect(
        await newest
          .from({ n: 'newest' })
          .orderBy(({ n }) => n.id)
          .select(({ n }) => ({ id: n.id }))
          .rows(),
      ).toEqual([{ id: 4 }, { id: 5 }]);
      expect(
        (
          await db
            .from('twin_posts')
            .where((p) => p.id.in(newest.from('newest').select((n) => ({ id: n.id }))))
            .rows()
        ).length,
      ).toBe(2);
    });

    it('keeps what a column is: a time, a decimal, JSON, rows of a relation', async () => {
      const root = db.cte('one', (db) =>
        db
          .from({ u: 'twin_users' })
          .where(({ u }) => u.id.eq(1))
          .select(({ u }) => ({
            seen_at: u.seen_at,
            price: u.price,
            data: u.data,
            active: u.active,
            ref: u.ref,
            posts: related(u, 'notes', (notes) => notes.select((n) => ({ id: n.id }))),
            kind: constant('user'),
          })),
      );

      expect(
        await root
          .from('one')
          .where((o) => o.seen_at.eq(new Date('2026-10-01T12:00:00Z')))
          .where((o) => o.price.gt('12.4'))
          .rows(),
      ).toEqual([
        {
          seen_at: '2026-10-01T12:00:00.000Z',
          price: '12.50',
          data: { a: 1 },
          active: true,
          ref: '019a0000-0000-7000-8000-00000000000a',
          posts: [{ id: 1 }, { id: 2 }],
          kind: 'user',
        },
      ]);
    });

    it('takes all() of it, and leaves out a column by name', async () => {
      const rows = await counted()
        .from({ c: 'counted' })
        .where(({ c }) => c.user_id.eq(1))
        .select(({ c }) => ({ ...all(c, { except: ['last'] }), more: sql<number>`${c.posts} + 1` }))
        .rows();

      expect(rows.map((row) => ({ ...row, more: Number(row.more) }))).toEqual([{ user_id: 1, posts: 2, more: 3 }]);
      await refuses(
        () =>
          untyped
            .cte('x', (d: any) => d.from('twin_posts'))
            .from({ c: 'x' })
            .select(({ c }: any) => all(c, { except: ['nope'] as never })),
        'The query "c" selects no column "nope" that all() could leave out, so the query was not sent.',
      );
    });

    it('is NULL on the side of a join that finds nothing, also a value made in it', async () => {
      const rows = await db
        .cte('marked', (db) =>
          db
            .from('twin_posts')
            .where((p) => p.id.eq(3))
            .select((p) => ({ user_id: p.user_id, mark: constant('yes'), n: coalesce(p.views, 7) })),
        )
        .from({ u: 'twin_users' })
        .leftJoin({ m: 'marked' }, ({ u, m }) => m.user_id.eq(u.id))
        .where(({ u }) => u.id.lte(2))
        .orderBy(({ u }) => u.id)
        .select(({ u, m }) => ({ id: u.id, mark: m.mark, n: m.n, none: m.mark.isNull() }))
        .rows();

      expect(rows).toEqual([
        { id: 1, mark: null, n: null, none: true },
        { id: 2, mark: 'yes', n: 0, none: false },
      ]);
    });

    it('as a page, by cursor, one by one and as the first row', async () => {
      const root = counted();
      const list = () => root.from('counted').orderBy((c) => c.user_id);

      expect(await paginate(writable, list(), { perPage: 2, page: 2 })).toMatchObject({
        data: [{ user_id: 99 }],
        meta: { total: 3, lastPage: 2 },
      });
      // The count reads the tables, and not what only the rows need.
      const encrypter = testEncrypter();
      const first = await cursorPaginate(list(), { column: 'posts', key: 'user_id', direction: 'desc', perPage: 2, encrypter });

      expect(first.data.map(({ user_id }) => user_id)).toEqual([1, 99]);
      const second = await cursorPaginate(list(), {
        column: 'posts',
        key: 'user_id',
        direction: 'desc',
        perPage: 2,
        encrypter,
        cursor: first.meta.nextCursor!,
      });

      expect(second).toMatchObject({ data: [{ user_id: 2 }], meta: { nextCursor: null } });
      expect(await list().first()).toEqual({ user_id: 1, posts: 2, last: 2 });
      expect(await list().firstOrThrow({ signal: new AbortController().signal })).toEqual({ user_id: 1, posts: 2, last: 2 });
      if (driver === 'pgsql') return;
      const streamed = [];

      for await (const row of list().stream()) streamed.push(row.user_id);
      expect(streamed).toEqual([1, 2, 99]);
    });

    it('not by a cursor over what SQL of the app gives in it', async () => {
      const made = untyped
        .cte('made', (d: any) =>
          d.from('twin_posts').select((p: any) => ({ id: p.id, x: coalesce(p.title, sql<string>`lower('A')`) })),
        )
        .cte('put', (d: any) => d.from('made'));

      for (const name of ['made', 'put'])
        await expect(
          (async () =>
            cursorPaginate(
              made.from(name).orderBy((m: any) => m.id),
              { column: 'x', key: 'id', perPage: 2, encrypter: testEncrypter() } as never,
            ))(),
          name,
        ).rejects.toThrow('cursorPaginate() cannot order by "x": SQL of your own has a part in it');
    });

    it('as the first query of a process, and in a transaction that rolls back', async () => {
      const fresh = unfresh(connections);

      try {
        expect(
          await counted()
            .from('counted')
            .where((c) => c.posts.gt(1))
            .select((c) => ({ id: c.user_id }))
            .rows(),
        ).toEqual([{ id: 1 }]);
      } finally {
        fresh();
      }

      await expect(
        connections.transaction(async (trx) => {
          const inside = databaseOf(trx as never) as unknown as QueryRoot<KinTables, KinTables>;

          await inside.insertInto('twin_posts').values({ id: 50, user_id: 3, title: 'new', views: 0 }).run();
          expect(
            await inside
              .cte('mine', (db) => db.from('twin_posts').where((p) => p.user_id.eq(3)))
              .from('mine')
              .select((m) => ({ id: m.id }))
              .rows(),
          ).toEqual([{ id: 50 }]);
          throw new Error('back');
        }),
      ).rejects.toThrow('back');
      expect(
        await db
          .from('twin_posts')
          .where((p) => p.id.eq(50))
          .rows(),
      ).toEqual([]);
    });

    it('tells the log the tables it reads, not its name, and also of one that nobody reads', () => {
      const tables = (query: unknown) => render(selecting(query as never, 'test'), connections.metadata()).tables.toSorted();

      expect(tables(counted().from('counted'))).toEqual(['twin_posts']);
      expect(tables(counted().from('twin_users'))).toEqual(['twin_posts', 'twin_users']);
    });

    it('is written into SQL of the app as a part', async () => {
      const root = counted();
      const busy = root
        .from('counted')
        .where((c) => c.posts.gt(1))
        .select((c) => ({ user_id: c.user_id }));

      expect(
        await db
          .from('twin_users')
          .where((u) => sql<boolean>`${u.id} in ${busy}`)
          .select((u) => ({ id: u.id }))
          .rows(),
      ).toEqual([{ id: 1 }]);
      expect(await writable.rows(sql<{ n: number }>`select q.user_id as n from ${busy} as q`)).toEqual([{ n: 1 }]);
      for (const method of ['rows', 'first', 'run'] as const)
        await expect((root as any)[method](sql`select 1`)).rejects.toThrow(
          `${method}() sends a statement as you wrote it, which knows none of the names of cte(): call it on the database itself, and write such a query into the statement as a part, sql\`… \${named.from('recent')}\`, where named is what cte() returned.`,
        );
    });
  });

  describe('the name', () => {
    it('is that of a table for whoever writes no types, and the table is read where it is named', async () => {
      const root = untyped.cte('twin_users', (d: any) =>
        d
          .from('twin_users')
          .where((u: any) => u.id.eq(2))
          .select((u: any) => ({ id: u.id })),
      );

      expect(await root.from('twin_users').rows()).toEqual([{ id: 2 }]);
      // A table the schema does not know is not hidden either: the query has another name in the text, or none.
      expect(log[0]!.sql).toContain(driver === 'mysql' ? ' from (select ' : 'with "__marmeon_cte_1" as (');
      expect(log[0]!.sql).not.toMatch(/with ["`]twin_users/);
      expect(
        await untyped
          .from({ u: 'twin_users' })
          .where(({ u }: any) => u.id.in(root.from('twin_users')))
          .select(({ u }: any) => ({ id: u.id }))
          .rows(),
      ).toEqual([{ id: 2 }]);
    });

    it('is refused where it is no alias, or taken', () => {
      const build = (d: any) => d.from('twin_users');

      for (const name of ['', '1a', 'a b', 'a"b', 'ä', '__marmeon_x', '__proto__', 'x'.repeat(64)])
        expect(() => untyped.cte(name, build), name).toThrow('cannot be an alias');
      for (const name of [undefined, 1, null, {}])
        expect(() => untyped.cte(name, build)).toThrow("cte() takes a name first, as text: cte('recent', …).");
      const named = untyped.cte('Recent', build);

      expect(() => named.cte('recent', build)).toThrow(
        'cte("recent") has the name of an earlier query ("Recent"), in any letter case: give one of them another name.',
      );
      expect(() => named.recursiveCte('RECENT', { start: build, next: build })).toThrow('has the name of an earlier query');
      let many = untyped;

      for (let index = 0; index < 100; index++) many = many.cte(`q${index}`, build);
      expect(() => many.cte('more', build)).toThrow('would be one more than the 100 queries with a name');
    });

    it('takes a function that gives a query', async () => {
      const query = db.from('twin_users');

      expect(() => untyped.cte('x', query)).toThrow(
        `cte() takes a function that gives the query, cte("x", (db) => db.from('users')), not the query itself.`,
      );
      expect(() => untyped.cte('x')).toThrow('not undefined');
      expect(() => untyped.cte('x', () => 1)).toThrow('The function of cte("x", …) gives the query: it returned number.');
      expect(() => untyped.cte('x', async () => 1)).toThrow('The function of cte("x", …) is async, or runs its query');
      expect(() => untyped.cte('x', (d: any) => d.from({ u: 'twin_users' }))).toThrow('call select() first');
    });
  });

  describe('what it sees', () => {
    it('the ones before it, and neither itself nor a later one', async () => {
      await refuses(() => untyped.cte('x', (d: any) => d.from('x')).from('x'), 'There is no table "x" in the schema');
      await refuses(
        () =>
          untyped
            .cte('x', (d: any) => d.from('y'))
            .cte('y', (d: any) => d.from('twin_users'))
            .from('y'),
        'There is no table "y" in the schema',
      );
      await refuses(
        () => untyped.cte('Recent', (d: any) => d.from('twin_users')).from('recent'),
        'There is no table "recent" in the schema',
      );
    });

    it('no source around it, also where the whole query stands in one', async () => {
      const outside = 'belongs to a source that is not part of this query';

      await refuses(
        () =>
          untyped.from('twin_users').where((u: any) =>
            exists(
              untyped
                .cte('mine', (d: any) => d.from('twin_posts').where((p: any) => p.user_id.eq(u.id)))
                .from('mine')
                .select((m: any) => ({ id: m.id })),
            ),
          ),
        outside,
      );
      await refuses(
        () =>
          untyped.from({ g: 'kin_groups' }).select(({ g }: any) => ({
            n: related(g, 'notes' as never, (notes: any) =>
              notes.where((n: any) =>
                n.id.in(
                  untyped
                    .cte('mine', (d: any) => d.from('kin_notes').where((m: any) => m.rank.eq(n.rank)))
                    .from('mine')
                    .select((m: any) => ({ id: m.id })),
                ),
              ),
            ),
          })),
        outside,
      );
    });

    it('a query on another connection is refused', async () => {
      const other = await kin(driver, 'ctes-other');

      try {
        const elsewhere = databaseOf(other.connections.get<any>()) as any;

        await refuses(
          () => untyped.cte('x', () => elsewhere.from('twin_users')).from('x'),
          'A query built on another connection cannot be a part of this one',
        );
        const named = elsewhere.cte('x', (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id })));

        await refuses(
          () => untyped.from('twin_users').where((u: any) => u.id.in(named.from('x'))),
          'A query built on another connection cannot be a part of this one',
        );
        const foreign = () => elsewhere.from({ o: 'twin_users' }).select(({ o }: any) => ({ id: o.id }));
        const own = (d: any) => d.from({ u: 'twin_users' }).select(({ u }: any) => ({ id: u.id }));
        const joined = (d: any) => d.from({ t: 't' }).innerJoin({ u: 'twin_users' }, ({ t, u }: any) => t.id.eq(u.id));

        await refuses(
          () =>
            untyped
              .recursiveCte('t', { start: foreign, next: (d: any) => joined(d).select(({ u }: any) => ({ id: u.id })) })
              .from('t'),
          'A query built on another connection',
        );
        await refuses(
          () =>
            untyped
              .recursiveCte('t', {
                start: own,
                next: (d: any) =>
                  joined(d)
                    .where(({ u }: any) => u.id.in(foreign()))
                    .select(({ u }: any) => ({ id: u.id })),
              })
              .from('t'),
          'A query built on another connection',
        );
      } finally {
        await other.close();
      }
    });

    it('gives names of its own, in a scope of its own', async () => {
      const inner = db
        .cte('q', (db) =>
          db
            .from('twin_posts')
            .where((p) => p.id.eq(1))
            .select((p) => ({ id: p.id })),
        )
        .from('q');
      const outer = db.cte('q', (db) =>
        db
          .from('twin_posts')
          .where((p) => p.id.lte(2))
          .select((p) => ({ id: p.id })),
      );

      expect(
        await outer
          .from({ o: 'q' })
          .where(({ o }) => not(o.id.in(inner)))
          .select(({ o }) => ({ id: o.id }))
          .rows(),
      ).toEqual([{ id: 2 }]);
    });
  });

  describe('what a secret does in it', () => {
    const kept = () =>
      db.cte('kept', (db) => db.from({ u: 'twin_users' }).select(({ u }) => ({ id: u.id, token: u.token.reveal() })));

    it('is secret again, through any number of them', async () => {
      const again = kept().cte('again', (db) => db.from('kept').select((k) => ({ id: k.id, token: k.token.reveal() })));

      await refuses(
        () => (kept() as any).from('kept').select((k: any) => ({ t: k.token })),
        '[marmeon:D9] kept.token is a secret column, and this query selects it without asking.',
      );
      await refuses(() => (again as any).from('again').select((k: any) => ({ t: k.token })), 'again.token is a secret column');
      await refuses(() => (again as any).from('again').where((k: any) => k.token.eq('x')), 'again.token is a secret column');
      expect(
        await again
          .from('again')
          .where((k) => k.token.equalsHash(SECRET))
          .select((k) => ({ id: k.id, token: k.token.reveal() }))
          .rows(),
      ).toEqual([{ id: 5, token: SECRET }]);
      // Neither all() nor a query without select() gives it, as with the column of a table.
      expect(
        await again
          .from('again')
          .where((k) => k.id.eq(5))
          .rows(),
      ).toEqual([{ id: 5 }]);
      expect(
        await again
          .from({ k: 'again' })
          .where(({ k }) => k.id.eq(5))
          .select(({ k }) => all(k))
          .rows(),
      ).toEqual([{ id: 5 }]);
      await refuses(
        () => (db.cte('only', (db) => db.from('twin_users').select((u) => ({ t: u.token.reveal() }))) as any).from('only'),
        'The query "only" gives no column that can be read without reveal(): name what to select.',
      );
    });

    it('stays one in what is computed from it, also where the types do not say so', async () => {
      const computed = (of: (u: any) => unknown) =>
        untyped.cte('c', (d: any) => d.from('twin_users').select((u: any) => ({ id: u.id, x: of(u) })));

      for (const [what, of] of Object.entries<(u: any) => unknown>({
        sql: (u) => sql`lower(${u.token.reveal()})`,
        coalesce: (u) => coalesce(u.token.reveal(), 'none'),
        condition: (u) => u.token.reveal().isNull(),
        query: () =>
          db
            .from({ o: 'twin_users' })
            .where(({ o }) => o.id.eq(5))
            .select(({ o }) => ({ t: o.token.reveal() }))
            .limit(1)
            .asValue(),
        count: () =>
          db
            .from({ o: 'twin_users' })
            .where(({ o }) => o.token.reveal().contains('a'))
            .select((_, fn) => ({ n: fn.count() }))
            .asValue(),
      }))
        await refuses(
          () =>
            computed(of)
              .from('c')
              .select((c: any) => ({ x: c.x })),
          `c.x is a secret column`,
        ).catch((error: unknown) => {
          throw new Error(what, { cause: error });
        });
      // Without select() the types promise it, so it is not left out without a word.
      await refuses(() => computed((u) => u.token.reveal().isNull()).from('c'), 'c.x is a secret column');
    });

    it('decides what is computed over rows it chose', async () => {
      const chosen = db.cte('chosen', (db) =>
        db
          .from('twin_users')
          .where((u) => u.token.reveal().contains('b'))
          .select((u) => ({ id: u.id })),
      );
      const counting = () => chosen.from({ c: 'chosen' }).select((_, fn) => ({ n: fn.count() }));

      await refuses(() => counting().distinct(), 'distinct() compares an aggregate of rows that a reveal() chose');
      await refuses(() => counting().union(() => counting()), 'holds an aggregate of rows that a reveal() chose');
      await refuses(() => (db.cte('n', () => counting()) as any).from('n'), 'n.n is a secret column');
      // Where it is read, and not only where it is written: the second reads it too.
      await refuses(
        () =>
          chosen
            .from({ u: 'twin_users' })
            .where(({ u }) => u.id.in(chosen.from('chosen')))
            .select((_, fn) => ({ n: fn.count() }))
            .distinct(),
        'distinct() compares an aggregate of rows that a reveal() chose',
      );
      expect(await counting().rows()).toEqual([{ n: 1 }]);
    });

    it('is refused where a query on the spot could not ask for it either', async () => {
      const root = kept().cte('hashed', (db) =>
        db
          .from('twin_users')
          .where((u) => u.token.equalsHash(SECRET))
          .select((u) => ({ id: u.id })),
      );
      const users = () => db.from({ u: 'twin_users' });
      const ids = (name: 'kept' | 'hashed') => (root as any).from(name).select((k: any) => ({ id: k.id }));

      for (const [name, asked] of [
        ['kept', 'reveal()'],
        ['hashed', 'equalsHash()'],
      ] as const) {
        const start = `[marmeon:D9] The query "${name}" asks for a secret with ${asked}, in what it gives or to choose its rows, and `;

        await refuses(
          () =>
            users()
              .orderBy(({ u }) => u.id.in(ids(name)))
              .select(({ u }) => ({ id: u.id })),
          `${start}this query sorts by it`,
        );
        await refuses(() => users().select(({ u }) => ({ id: u.id, x: many(ids(name)) })), `${start}a relation`);
        await refuses(
          () => users().select((_, fn) => ({ n: fn.max(coalesce(ids(name).limit(1).asValue(), 0) as never) })),
          `${start}an aggregate of this query reads it.`,
        );
        await refuses(
          () =>
            users()
              .select(() => ({ n: ids(name).limit(1).asValue() }))
              .distinct(),
          `${start}distinct() compares`,
        );
        // The control: where a reveal() can stand, it stands.
        expect(
          (
            await users()
              .where(({ u }) => u.id.in(ids(name)))
              .select(({ u }) => ({ id: u.id }))
              .rows()
          ).length,
        ).toBeGreaterThan(0);
      }
    });

    it('is checked in one that nobody reads', async () => {
      await refuses(
        () => untyped.cte('x', (d: any) => d.from('twin_users').select((u: any) => ({ t: u.token }))).from('twin_posts'),
        '[marmeon:D9] twin_users.token is a secret column',
      );
      await refuses(
        () =>
          untyped.from('twin_users').where((u: any) =>
            u.id.in(
              untyped
                .cte('x', (d: any) => d.from('twin_users').orderBy((o: any) => o.token))
                .from('twin_posts')
                .select((p: any) => ({ id: p.user_id })),
            ),
          ),
        '[marmeon:D9] twin_users.token is a secret column',
      );
      // Asked for in one that nobody reads, it decides nothing.
      expect(
        await kept()
          .from({ u: 'twin_users' })
          .select((_, fn) => ({ n: fn.count() }))
          .distinct()
          .rows(),
      ).toEqual([{ n: 5 }]);
      expect(log.at(-1)!.sql).toContain('token');
      expect(
        await untyped
          .from({ q: (kept() as any).from('twin_users').select((u: any) => ({ id: u.id })) })
          .select((_: unknown, fn: any) => ({ n: fn.count() }))
          .distinct()
          .rows(),
      ).toEqual([{ n: 5 }]);
    });
  });

  describe('refused', () => {
    it('a lock over one and in one', async () => {
      await refuses(
        () => counted().from('counted').forUpdate(),
        'forUpdate() locks the rows of tables, and this query reads another query',
      );
      await refuses(
        () => db.cte('x', (db) => db.from('twin_users').forShare()).from('x'),
        'forShare() stands in a query that is a part of another one',
      );
    });

    it('the relations of what it reads', async () => {
      const root = untyped.cte('u', (d: any) => d.from('twin_users'));

      for (const [call, of] of [
        ['related("notes")', (u: any) => related(u as never, 'notes' as never)],
        ['countOf("notes")', (u: any) => countOf(u as never, 'notes' as never)],
        ['has("notes")', (u: any) => has(u as never, 'notes' as never)],
      ] as const)
        await refuses(
          () => root.from('u').select((u: any) => ({ x: of(u) })),
          `${call} takes the columns of a table, and "u" is a query, which has no relations`,
        );
    });

    it('a column it does not select, and two that a database takes for one', async () => {
      await refuses(
        () =>
          untyped
            .cte('x', (d: any) => d.from('twin_posts').select((p: any) => ({ id: p.id })))
            .from('x')
            .select((x: any) => ({ t: x.Id })),
        'The query "x" selects no column "Id", so the query was not sent. Did you mean "id"?',
      );
      await refuses(
        () =>
          untyped
            .cte('x', (d: any) => d.from('twin_posts').select((p: any) => ({ id: p.id, ID: p.id })))
            .from('x')
            .select((x: any) => ({ t: x.id })),
        'selects "id" and "ID", which a database takes for one name',
      );
    });

    it('a function of cte() that is async and throws, without a rejection that nobody takes', async () => {
      const lost: unknown[] = [];
      const take = (reason: unknown) => void lost.push(reason);

      process.on('unhandledRejection', take);
      try {
        expect(() => untyped.cte('x', async () => Promise.reject(new Error('later')))).toThrow('is async, or runs its query');
        await new Promise((resolve) => setImmediate(resolve));
        expect(lost).toEqual([]);
      } finally {
        process.off('unhandledRejection', take);
      }
    });

    it('a write on what cte() gives', () => {
      const root = (writable as any).cte('x', (d: any) => d.from('twin_users'));

      for (const method of ['insertInto', 'update', 'deleteFrom']) expect(method in root, method).toBe(false);
    });
  });

  it('reads many, each the one before it twice, without the work doubling', async () => {
    const chain = (length: number) => {
      let root = untyped.cte('q0', (d: any) => d.from('twin_posts').select((p: any) => ({ id: p.id, x: coalesce(p.views, 0) })));

      for (let index = 1; index < length; index++)
        root = root.cte(`q${index}`, (d: any) =>
          d
            .from({ a: `q${index - 1}` })
            .innerJoin({ b: `q${index - 1}` }, ({ a, b }: any) => a.id.eq(b.id))
            .where(({ a }: any) => or(a.x.gte(0), a.id.in(d.from(`q${index - 1}`).select((q: any) => ({ id: q.id })))))
            .select(({ a, b }: any) => ({ id: a.id, x: b.x })),
        );

      return root.from(`q${length - 1}`);
    };

    // A text is written, and whether a database takes it is its own matter.
    const deep = selecting(
      chain(100).select((q: any) => ({ id: q.id })),
      'test',
    );
    // Work that doubles with each query would never end: after a bound it is stopped, also in the middle of it.
    const bounded = <T>(work: () => T): T => runInNewContext('work()', { work }, { timeout: 20_000 }) as T;
    const text = bounded(() => render(deep, connections.metadata()));

    expect(text.sql.match(/__marmeon_cte_\d+["`] as \(/g)).toHaveLength(100);
    expect(text.parameters).toHaveLength(100);
    const table = source('twin_posts', 'twin_posts', false);

    expect(bounded(() => leavesOut(inQuery(column(table, 'id'), deep), rowOf(connections.metadata(), 'twin_posts', table)))).toBe(
      true,
    );
    bounded(() => checkSeekable('id', (deep.columns as any)[0].of, { class: 'integer' }, 'id'));
    expect(
      (
        await chain(3)
          .orderBy((q: any) => q.id)
          .rows()
      ).map(({ id }: any) => id),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  it('runs a chain, each of which reads the one before it', async () => {
    // MySQL nests 63 selects, and one of these is two of them.
    const length = driver === 'mysql' ? 30 : 100;
    let root = untyped.cte('q0', (d: any) => d.from('twin_posts').select((p: any) => ({ id: p.id })));

    for (let index = 1; index < length; index++)
      root = root.cte(`q${index}`, (d: any) => d.from(`q${index - 1}`).where((q: any) => q.id.gt(0)));
    expect(
      (
        await root
          .from(`q${length - 1}`)
          .orderBy((q: any) => q.id)
          .rows()
      ).map(({ id }: any) => id),
    ).toEqual([1, 2, 3, 4, 5]);
  });
});

describe.each(drivers)('a table that has the name of a query in the text, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const quote = driver === 'mysql' ? '`' : '"';

    for (const text of [
      'create table kept (id integer primary key)',
      'insert into kept values (1)',
      ...['__marmeon_cte_1', '__Marmeon_CTE_2', '__marmeon_w'].map(
        (name) => `create table ${quote}${name}${quote} (id integer primary key)`,
      ),
    ])
      await kyselySql.raw(text).execute(connections.get<any>());
    db = databaseOf(connections.get<any>());
  });
  afterAll(() => close());

  it('is refused, and nothing is sent', async () => {
    const log: QueryEvent[] = [];
    const stop = connections.onQuery((event) => void log.push(event));

    try {
      expect(
        await db
          .cte('kept', (d: any) => d.from('kept').where((k: any) => k.id.eq(1)))
          .from('kept')
          .rows(),
      ).toEqual([{ id: 1 }]);
      log.length = 0;
      for (const name of ['__marmeon_cte_1', '__Marmeon_CTE_2'])
        await expect(db.from(name).rows(), name).rejects.toThrow(
          `The table "${name}" cannot be read: names that start with "__marmeon_cte_" are reserved for the queries of cte(). The query was not sent.`,
        );
      // The copy of the written table has a name of its own, which would be read in its place.
      await expect(db.from('__marmeon_w').rows()).rejects.toThrow(
        'The table "__marmeon_w" cannot be read: the name is reserved for the copy that an update or a delete makes of its table. The query was not sent.',
      );
      expect(log).toEqual([]);
    } finally {
      stop();
    }
  });
});
