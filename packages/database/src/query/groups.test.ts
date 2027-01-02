import { CompiledQuery, sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { authors } from './__fixtures__/authors.ts';
import { seed } from './__fixtures__/random-run.ts';
import { databaseOf } from './database.ts';
import type { TwinTables } from './__fixtures__/twins.ts';
import { migrated } from './__fixtures__/written.ts';
import { and, coalesce, exists, not, or, readsOn, selecting, sql } from './builder.ts';
import { constant } from './constant.ts';
import { render } from './render.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

describe.each(drivers)('groups and what is computed from many rows, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  const db = readsOn<TwinTables>(() => connections.get());
  const posts = () => db.from({ p: 'twin_posts' });
  const users = () => db.from({ u: 'twin_users' });
  /** What a caller without types can write. */
  const untyped = db as any;

  beforeAll(async () => {
    ({ connections, close } = await authors(driver, 'groups'));
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  /** Refused, and nothing was sent. */
  async function refuses(query: { rows(): Promise<unknown> }, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect(query.rows()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  describe('groups', () => {
    it('gives one row for each group, chooses among them and sorts them', async () => {
      const perAuthor = posts()
        .groupBy(({ p }) => p.user_id)
        .orderBy((_, fn) => fn.count(), 'desc')
        .orderBy(({ p }) => p.user_id)
        .select(({ p }, fn) => ({ author: p.user_id, posts: fn.count(), views: fn.sum(p.views), best: fn.max(p.views) }));

      expect(await perAuthor.rows()).toEqual([
        { author: 1, posts: 2, views: 13, best: 10 },
        { author: 2, posts: 1, views: 0, best: 0 },
        { author: 99, posts: 1, views: 1, best: 1 },
        { author: null, posts: 1, views: 5, best: 5 },
      ]);
      expect(
        await posts()
          .where(({ p }) => p.id.lt(5))
          .groupBy(({ p }) => p.user_id)
          .having(({ p }) => p.user_id.isNotNull())
          .having(({ p }, fn) => fn.sum(p.views).gt(0))
          .select(({ p }, fn) => ({ author: p.user_id, posts: fn.count() }))
          .rows(),
      ).toEqual([{ author: 1, posts: 2 }]);
    });

    it('groups by a list, and by one more call', async () => {
      const rows = [
        { active: false, name: 'bob', n: 1 },
        { active: true, name: 'ada', n: 2 },
        { active: null, name: 'cid', n: 1 },
      ];
      const select = ({ u }: any, fn: any) => ({ active: u.active, name: u.name, n: fn.count() });

      expect(
        await users()
          .groupBy(({ u }) => [u.active, u.name])
          .orderBy(({ u }) => u.active)
          .select(select)
          .rows(),
      ).toEqual(rows);
      expect(
        await users()
          .groupBy(({ u }) => u.active)
          .groupBy(({ u }) => u.name)
          .orderBy(({ u }) => u.active)
          .select(select)
          .rows(),
      ).toEqual(rows);
    });

    it('groups by what is computed from columns, which is then selected as a whole', async () => {
      const seen = (p: any) => p.views.gt(p.id);

      expect(
        await posts()
          .groupBy(({ p }) => seen(p))
          .orderBy(({ p }) => seen(p))
          .select(({ p }, fn) => ({ seen: seen(p), n: fn.count() }))
          .rows(),
      ).toEqual([
        { seen: false, n: 2 },
        { seen: true, n: 3 },
      ]);
    });

    it('counts over a join, where a missing row has no value', async () => {
      expect(
        await users()
          .leftJoin({ p: 'twin_posts' }, ({ u, p }) => p.user_id.eq(u.id))
          .groupBy(({ u }) => [u.id, u.name])
          .orderBy(({ u }) => u.id)
          .select(({ u, p }, fn) => ({ name: u.name, posts: fn.count(p.id) }))
          .rows(),
      ).toEqual([
        { name: 'ada', posts: 2 },
        { name: 'bob', posts: 1 },
        { name: 'cid', posts: 0 },
        { name: 'ada', posts: 0 },
      ]);
    });

    it('refuses a column a group has many values of, in every place that reads the group', async () => {
      const many =
        /^twin_posts\.title has many values in one row of a query with groupBy\(\) or an aggregate: name it in groupBy\(\)/;
      const grouped = posts().groupBy(({ p }) => p.user_id);

      await refuses(
        grouped.select(({ p }) => ({ x: p.title })),
        many,
      );
      await refuses(
        grouped.having(({ p }) => p.title.eq('a')).select(({ p }) => ({ x: p.user_id })),
        many,
      );
      await refuses(
        grouped.orderBy(({ p }) => p.title).select(({ p }) => ({ x: p.user_id })),
        many,
      );
      await refuses(
        db.from('twin_posts').select((p, fn) => ({ x: p.title, n: fn.count() })),
        many,
      );
      // Grouped by the whole, not by its columns.
      await refuses(
        posts()
          .groupBy(({ p }) => p.title.eq(p.title))
          .select(({ p }) => ({ x: p.title.ne(p.title) })),
        many,
      );
      // A query inside names the row around it, which is a group.
      await refuses(
        grouped.select(({ p }) => ({
          x: db
            .from({ u: 'twin_users' })
            .where(({ u }) => u.name.eq(p.title))
            .select((_, fn) => ({ n: fn.count() }))
            .asValue(),
        })),
        many,
      );
    });

    it('refuses a group of a value, of a query, of nothing and of a position', async () => {
      const value = /^groupBy\(\) takes a column, or what is computed from columns alone/;
      const one = (by: (sources: any) => any) =>
        untyped
          .from({ p: 'twin_posts' })
          .groupBy(by)
          .select((_: any, fn: any) => ({ n: fn.count() }));

      await refuses(
        one(({ p }) => p.views.gt(3)),
        value,
      );
      await refuses(
        one(() =>
          db
            .from('twin_users')
            .select((_, fn) => ({ n: fn.count() }))
            .asValue(),
        ),
        value,
      );
      await refuses(
        one(() => sql`(1)`),
        /^groupBy\(\) got SQL that is only a number, which a database reads as the position/,
      );
      expect(() => one(() => [])).toThrow('groupBy() takes at least one column: the callback returned an empty list.');
      expect(() => one(({ p }) => [p.title, 'views'])).toThrow('groupBy() takes a column or a list of them');
      await refuses(
        untyped
          .from({ u: 'twin_users' })
          .groupBy(({ u }: any) => u.data)
          .select((_: any, fn: any) => ({ n: fn.count() })),
        'JSON',
      );
    });
  });

  // MySQL finds no grouped column in `having` that is not selected, where another one has its name or a query stands in between.
  describe('a column in having()', () => {
    it('is one of two grouped columns of one name, and neither is selected', async () => {
      const rows = await posts()
        .innerJoin({ u: 'twin_users' }, ({ p, u }) => u.id.eq(p.user_id))
        .groupBy(({ p, u }) => [p.id, u.id])
        .having(({ p, u }) => and(p.id.gt(2), u.id.gt(1)))
        .select((_, fn) => ({ n: fn.count() }))
        .rows();

      expect(rows).toEqual([{ n: 1 }]);
    });

    it.each(['in()', 'exists()'])('is named by the query of %s', async (form) => {
      const named = (id: any) => users().where(({ u }) => and(u.id.eq(id), u.id.lt(3)));
      const rows = await posts()
        .groupBy(({ p }) => p.user_id)
        .having(({ p }) =>
          form === 'in()'
            ? p.user_id.in(named(p.user_id).select(({ u }) => ({ id: u.id })))
            : exists(named(p.user_id).select(({ u }) => ({ id: u.id }))),
        )
        .orderBy((_, fn) => fn.count(), 'desc')
        .select((_, fn) => ({ n: fn.count() }))
        .rows();

      expect(rows).toEqual([{ n: 2 }, { n: 1 }]);
    });

    it('is a column of the row outside that the outer select lists later', async () => {
      const rows = await users()
        .orderBy(({ u }) => u.id)
        .select(({ u }) => ({
          n: posts()
            .groupBy(({ p }) => p.user_id)
            .having(({ p }) => p.user_id.eq(u.id))
            .orderBy(({ p }) => p.user_id)
            .select((_, fn) => ({ n: fn.count() }))
            .limit(1)
            .asValue(),

          id: u.id,
        }))
        .rows();

      expect(rows).toEqual([
        { n: 2, id: 1 },
        { n: 1, id: 2 },
        { n: null, id: 3 },
        { n: null, id: 4 },
      ]);
    });

    // The text is rendered and not sent.
    it.runIf(driver === 'mysql')('is read as its least value, also in in() of a query of a constant', () => {
      const query = posts()
        .groupBy(({ p }) => p.user_id)
        .having(({ p }) =>
          p.user_id.in(
            users()
              .where(({ u }) => u.id.eq(p.user_id))
              .select(() => ({ x: constant(1) })),
          ),
        )
        .select((_, fn) => ({ n: fn.count() }));

      expect(render(selecting(query as never, 'test'), connections.metadata()).sql).toContain('min(`p`.`user_id`)');
    });
  });

  describe('in() of a UUID column whose query reads a group outside', () => {
    let own: Awaited<ReturnType<typeof migrated>>;
    let random: any;
    let sent: CompiledQuery;

    beforeAll(async () => {
      own = await migrated(driver, 'random', 'groups-uuid');
      random = databaseOf(own.connections);
      await seed(random);
      own.connections.onQuery(({ sql: text, parameters }) => void (sent = CompiledQuery.raw(text, [...parameters])));
    });
    afterAll(() => own.close());

    const notes = (alias: string) => random.from({ [alias]: 'random_notes' });
    /** The UUIDs of the notes below the note with the number of the team. */
    const below = (id: unknown, more: (y: any) => unknown = (y) => y.id.isNotNull()) =>
      notes('y')
        .where(({ y }: any) => and(y.parent_id.eq(id), more(y) as any))
        .select(({ y }: any) => ({ v: y.u }));
    /** The notes whose UUID is among them. */
    const alike = (list: unknown, more: (x: any) => unknown = (x) => x.id.isNotNull()) =>
      notes('x')
        .where(({ x }: any) => and(x.u.in(list as any), more(x) as any))
        .select(({ x }: any) => ({ id: x.id }));
    const counted = (id: unknown) =>
      notes('x')
        .where(({ x }: any) => x.u.in(below(id)))
        .select((_: any, fn: any) => ({ k: fn.count() }))
        .asValue();

    /** As `below`, of every note from that number on, beside a left join that adds no row. */
    const outerJoined = (id: unknown) =>
      notes('y')
        .leftJoin(
          {
            q: notes('z')
              .where(({ z }: any) => z.m.gte(2))
              .select(({ z }: any) => ({ n: z.n }))
              .distinct(),
          },
          ({ y, q }: any) => and(q.n.eq(y.parent_id), y.parent_id.eq(3)),
        )
        .where(({ y }: any) => and(y.parent_id.gte(1), y.parent_id.gte(id)))
        .select(({ y }: any) => ({ v: y.u }));

    /** The numbers of the groups of teams that meet the condition. */
    async function teams(having: (o: any) => unknown): Promise<number[]> {
      const rows = await random
        .from({ o: 'random_teams' })
        .groupBy(({ o }: any) => [o.id, o.n, o.u])
        .having(({ o }: any) => having(o))
        .orderBy(({ o }: any) => o.id)
        .select(({ o }: any) => ({ id: o.id }))
        .rows();

      return rows.map(({ id }: any) => Number(id));
    }

    it.each<[string, (o: any) => unknown, number[]]>([
      ['exists()', (o) => exists(alike(below(o.id))), [1, 2, 4]],
      ['not(exists())', (o) => not(exists(alike(below(o.id)))), [3, 5]],
      ['a count', (o) => counted(o.id).gt(2), [1, 2]],
      [
        'two queries deep',
        (o) =>
          exists(
            notes('w')
              .where(({ w }: any) => exists(alike(below(o.id), (x) => x.id.eq(w.id))))
              .select(({ w }: any) => ({ id: w.id })),
          ),
        [1, 2, 4],
      ],
      [
        'with values before, in and behind the list',
        (o) =>
          exists(
            notes('x')
              .where(({ x }: any) => and(x.id.gt(3), x.u.in(below(o.id, (y) => y.m.lt(3))), x.m.lt(2)))
              .select(({ x }: any) => ({ id: x.id })),
          ),
        [1, 2],
      ],
      [
        'a group of a query in it',
        (o) =>
          o.id.in(
            random
              .from({ t: 'random_teams' })
              .groupBy(({ t }: any) => [t.id, t.n])
              .having(({ t }: any) => exists(alike(below(t.id))))
              .select(({ t }: any) => ({ v: t.id })),
          ),
        [1, 2, 4],
      ],
      [
        'in() over in(), both of which read the group',
        (o) =>
          exists(
            notes('w')
              .where(({ w }: any) =>
                w.u.in(
                  notes('y')
                    .where(({ y }: any) =>
                      and(
                        y.u.in(
                          notes('z')
                            .where(({ z }: any) => z.parent_id.eq(o.id))
                            .select(({ z }: any) => ({ v: z.u })),
                        ),
                        y.parent_id.eq(o.id),
                      ),
                    )
                    .select(({ y }: any) => ({ v: y.u })),
                ),
              )
              .select(({ w }: any) => ({ id: w.id })),
          ),
        [1, 2, 4],
      ],
      ['a list with an outer join', (o) => exists(alike(outerJoined(o.id))), [1, 2, 3, 4]],
      [
        'a list that reads an outer join in from()',
        (o) => exists(alike(random.from({ d: outerJoined(o.id) }).select(({ d }: any) => ({ v: d.v })))),
        [1, 2, 3, 4],
      ],
      [
        'not() of in() of the group itself, over such a list',
        (o) =>
          not(
            o.u.in(
              random
                .from({ d: outerJoined(o.n) })
                .where(({ d }: any) => d.v.isNotNull())
                .select(({ d }: any) => ({ v: d.v })),
            ),
          ),
        [2, 5],
      ],
    ])('finds the groups by %s', async (_, having, expected) => {
      expect(await teams(having)).toEqual(expected);
    });

    // The group of the list's query stands in that query, so nothing is wrapped for it.
    it('stays right for a list with a group and a having() of its own', async () => {
      const list = (id: unknown) =>
        notes('y')
          .where(({ y }: any) => y.parent_id.eq(id))
          .groupBy(({ y }: any) => y.u)
          .having(({ y }: any, fn: any) => and(y.u.isNotNull(), fn.count().lte(id as any)))
          .select(({ y }: any) => ({ v: y.u }));

      expect(await teams((o) => exists(alike(list(o.id))))).toEqual([2, 4]);
    });

    it('writes no if() where the query of the list reads no group, or the column holds no UUID', async () => {
      const conditions = [
        exists(alike(below(1))),
        exists(
          notes('x')
            .where(({ x }: any) => x.n.in(notes('y').select(({ y }: any) => ({ v: y.n }))))
            .select(({ x }: any) => ({ id: x.id })),
        ),
      ];

      for (const condition of conditions) {
        await teams(() => condition);
        expect(sent.sql).not.toContain('if(true');
      }

      await teams((o) => o.u.in(below(1)));
      expect(sent.sql).not.toContain('if(true');

      await teams((o) =>
        exists(
          notes('x')
            .where(({ x }: any) =>
              x.n.in(
                notes('y')
                  .where(({ y }: any) => y.parent_id.eq(o.id))
                  .select(({ y }: any) => ({ v: y.n })),
              ),
            )
            .select(({ x }: any) => ({ id: x.id })),
        ),
      );
      expect(sent.sql).not.toContain('if(true');
      await random
        .from({ o: 'random_teams' })
        .where(({ o }: any) => exists(alike(below(o.id))))
        .select(({ o }: any) => ({ id: o.id }))
        .rows();
      expect(sent.sql).not.toContain('if(true');
    });

    describe.runIf(driver === 'mysql')('the plan', () => {
      const run = async (statement: CompiledQuery) => (await (own.connections.get() as any).executeQuery(statement)).rows;
      const plan = () => run(CompiledQuery.raw(`explain format=traditional ${sent.sql}`, [...sent.parameters]));

      beforeAll(async () => {
        await run(CompiledQuery.raw('create index random_notes_n on random_notes (n)'));
        await run(CompiledQuery.raw('create index random_notes_u on random_notes (u)'));
        await run(
          CompiledQuery.raw(
            `insert into random_notes (m, n, u) with recursive k (i) as (select 1 union all select i + 1 from k where i < 900) select 9, 100 + i, concat('00000000-0000-4000-8000-', lpad(i, 12, '0')) from k`,
          ),
        );
        await run(CompiledQuery.raw('analyze table random_notes, random_teams'));
      });

      // `if()` around the `in` instead would read every note for each group.
      it('still reads the notes by the index of their UUID', async () => {
        await teams((o) => exists(alike(below(o.id))));

        expect((await plan()).filter(({ table }: any) => table === 'x')).toEqual([
          expect.objectContaining({ type: 'ref', key: 'random_notes_u' }),
        ]);
      });

      /** The plan of the tables `x` and `y` where an outer join reads groups found by a list, beside what else the `having` asks. */
      const joined = async (before?: any) => {
        const grouped = random
          .from({ o: 'random_teams' })
          .groupBy(({ o }: any) => [o.id, o.n])
          .having(({ o }: any) => {
            const found = exists(
              alike(
                notes('y')
                  .where(({ y }: any) => and(y.n.eq(1), y.m.gte(o.id)))
                  .select(({ y }: any) => ({ v: y.u })),
              ),
            );

            return before ? and(before, found) : found;
          })
          .select(({ o }: any) => ({ id: o.id }));
        const rows = await random
          .from({ a: 'random_teams' })
          .leftJoin({ s: grouped }, ({ a, s }: any) => s.id.eq(a.id))
          .orderBy(({ a }: any) => a.id)
          .select(({ s }: any) => ({ s: s.id }))
          .rows();

        expect(rows.map(({ s }: any) => s)).toEqual([1, 2, 3, null, null]);

        return (await plan()).filter(({ table }: any) => table === 'x' || table === 'y');
      };

      it('keeps the one comparison bare that an index serves, in a having() an outer join reads', async () => {
        expect(await joined()).toEqual([
          expect.objectContaining({ table: 'x', type: 'ref', key: 'random_notes_u' }),
          expect.objectContaining({ table: 'y', type: 'ref', key: 'random_notes_n' }),
        ]);
      });

      it('leaves no second comparison bare, where a query with a name that the list reads first took it', async () => {
        const named = random.cte('q', (d: any) =>
          d
            .from({ z: 'random_notes' })
            .where(({ z }: any) => z.m.eq(1))
            .select(({ z }: any) => ({ id: z.id })),
        );
        const grouped = random
          .from({ o: 'random_teams' })
          .groupBy(({ o }: any) => [o.id, o.n])
          .having(({ o }: any) =>
            exists(
              alike(
                named
                  .from({ y: 'random_notes' })
                  .innerJoin({ q: 'q' }, ({ y, q }: any) => q.id.eq(y.id))
                  .where(({ y }: any) => and(y.n.eq(1), y.parent_id.eq(o.id)))
                  .select(({ y }: any) => ({ v: y.u })),
              ),
            ),
          )
          .select(({ o }: any) => ({ id: o.id }));

        await random
          .from({ a: 'random_teams' })
          .leftJoin({ s: grouped }, ({ a, s }: any) => s.id.eq(a.id))
          .select(({ s }: any) => ({ s: s.id }))
          .rows();

        expect(sent.sql).toContain('where `z`.`m` = ?');
        expect(sent.sql).toContain('if(rand() < 0, null, `y`.`n` = ?)');
      });

      it('leaves no second comparison bare, where one before the list is', async () => {
        const first = exists(
          notes('w')
            .where(({ w }: any) => w.n.eq(1))
            .select(({ w }: any) => ({ id: w.id })),
        );

        expect((await joined(first)).filter(({ table }: any) => table === 'y')).toEqual([expect.objectContaining({ key: null })]);
      });
    });
  });

  describe('a grouped column in having() inside an aggregate', () => {
    let own: Awaited<ReturnType<typeof freshConnections>>;
    let summed: any;

    beforeAll(async () => {
      own = await freshConnections(driver, { managed: false });
      for (const text of [
        'create table sums (id integer primary key, g integer not null, h integer not null, n integer)',
        'insert into sums values (1, 1, 1, null), (2, 1, 5, null), (3, 2, 2, null), (4, 2, 9, 3), (5, 3, 3, 1)',
        'create table listed_o (id integer primary key, n integer)',
        'create table listed_t (id integer primary key, n integer)',
        'create table listed_x (id integer primary key)',
        'insert into listed_o values (1, 0), (2, 1), (3, 2), (4, 3), (5, null), (6, 1), (7, 5)',
        'insert into listed_t values (1, 1), (2, 2), (3, 7), (4, null)',
        'insert into listed_x values (1), (2), (3)',
      ])
        await kyselySql.raw(text).execute(own.connections.get() as any);
      summed = readsOn<any>(() => own.connections.get());
    });
    afterAll(() => own.close());

    /** The numbers in `listed_t`. */
    const listed = () =>
      summed
        .from({ t: 'listed_t' })
        .where(({ t }: any) => t.n.isNotNull())
        .select(({ t }: any) => ({ n: t.n }));

    /** Whether a row of `listed_x` beyond the first meets the condition. */
    const foundBy = (condition: unknown) =>
      exists(
        summed
          .from({ x: 'listed_x' })
          .where(({ x }: any) => and(x.id.gt(1), condition as any))
          .select(({ x }: any) => ({ id: x.id })),
      );

    /** The same for `in()` of a query or `notIn()` of a list over the group's `n`. */
    const found = (left: unknown, negated = false) =>
      foundBy(negated ? (left as any).notIn([1, 2, 7]) : (left as any).in(listed()));

    // MySQL finds nothing by the bare smallest value of a group on the left of `in` of a query.
    it.each<[string, (o: any) => unknown, (number | null)[]]>([
      ['exists() over in()', (o) => found(o.n), [1, 2]],
      ['not(exists()) over in()', (o) => not(found(o.n)), [0, 3, 5, null]],
      ['not(exists()) over notIn()', (o) => not(found(o.n, true)), [1, 2, null]],
      ['exists() over in() of sql of the app', (o) => found(sql`${o.n}`), [1, 2]],
      ['not(exists()) over in() of sql of the app', (o) => not(found(sql`${o.n}`)), [0, 3, 5, null]],
      ['exists() over in written in sql', (o) => foundBy(sql`${o.n} in ${listed()}`), [1, 2]],
      ['not(exists()) over in written in sql', (o) => not(foundBy(sql`${o.n} in ${listed()}`)), [0, 3, 5, null]],
      ['exists() over not in written in sql', (o) => foundBy(sql`${o.n} not in ${listed()}`), [0, 3, 5]],
      ['not(exists()) over not in written in sql', (o) => not(foundBy(sql`${o.n} not in ${listed()}`)), [1, 2, null]],
    ])('in having(), a grouped column is found in a query: %s', async (_, having, expected) => {
      const rows = await summed
        .from({ o: 'listed_o' })
        .groupBy(({ o }: any) => o.n)
        .having(({ o }: any) => having(o))
        .orderBy(({ o }: any) => o.n, 'asc', { nulls: 'last' })
        .select(({ o }: any) => ({ n: o.n }))
        .rows();

      expect(rows.map(({ n }: any) => n)).toEqual(expected);
    });

    it('leaves in() of the group itself and of a column of its own query as written', async () => {
      let sent = '';
      const stopped = own.connections.onQuery((event) => void (sent = event.sql));
      const values = () =>
        summed
          .from({ t: 'listed_t' })
          .where(({ t }: any) => t.n.isNotNull())
          .select(({ t }: any) => ({ n: t.n }));
      const kept = (having: (o: any) => unknown) =>
        summed
          .from({ o: 'listed_o' })
          .groupBy(({ o }: any) => o.n)
          .having(({ o }: any) => having(o))
          .orderBy(({ o }: any) => o.n)
          .select(({ o }: any) => ({ n: o.n }))
          .rows();
      const nested = () =>
        exists(
          summed
            .from({ x: 'listed_x' })
            .where(({ x }: any) => x.id.in(values()))
            .select(({ x }: any) => ({ id: x.id })),
        );

      for (const [having, expected] of [
        [(o: any) => o.n.in(values()), [1, 2]],
        [(o: any) => sql`${o.n} in ${values()}`, [1, 2]],
        [nested, [null, 0, 1, 2, 3, 5]],
      ] as const) {
        const rows = await kept(having);

        expect(rows.map(({ n }: any) => n).toSorted()).toEqual([...expected].toSorted());
        expect(sent).not.toContain('if(true');
      }

      stopped();
    });

    const groups = () => summed.from({ c: 'sums' }).groupBy(({ c }: any) => [c.g, c.h]);
    const columns = ({ c }: any) => ({ g: c.g, h: c.h });

    // Each row the sum is computed from reads the group's own `h`.
    it.each<[number, unknown]>([
      [
        5,
        [
          { g: 1, h: 5 },
          { g: 2, h: 9 },
        ],
      ],
      [10, [{ g: 2, h: 9 }]],
    ])('of a query in it stands for its own group: more than %s', async (least, expected) => {
      const rows = await groups()
        .having(({ c }: any) =>
          summed
            .from({ x: 'sums' })
            .where(({ x }: any) => x.g.eq(c.g))
            .select(({ x }: any, fn: any) => ({ s: fn.sum(coalesce(x.n, c.h)) }))
            .asValue()
            .gt(least),
        )
        .orderBy(({ c }: any) => c.g)
        .orderBy(({ c }: any) => c.h)
        .select(columns)
        .rows();

      expect(rows).toEqual(expected);
    });

    it('of the group itself, around a query, gets no smallest value', async () => {
      let sent = '';
      const stopped = own.connections.onQuery((event) => void (sent = event.sql));
      const rows = await groups()
        .having(({ c }: any, fn: any) =>
          fn
            .sum(
              summed
                .from({ x: 'sums' })
                .where(({ x }: any) => x.g.eq(c.g))
                .select(({ x }: any, inner: any) => ({ m: inner.max(x.n) }))
                .asValue(),
            )
            .gt(2),
        )
        .orderBy(({ c }: any) => c.g)
        .orderBy(({ c }: any) => c.h)
        .select(columns)
        .rows();

      expect(rows).toEqual([
        { g: 2, h: 2 },
        { g: 2, h: 9 },
      ]);
      stopped();
      expect(sent.split('min(')).toHaveLength(1);
    });
  });

  describe('aggregates', () => {
    it('computes one row of a table without a group, also of no rows', async () => {
      const over = (id: number) =>
        db
          .from('twin_posts')
          .where((p) => p.id.gt(id))
          .select((p, fn) => ({
            n: fn.count(),
            authors: fn.count(p.user_id),
            least: fn.min(p.views),
            most: fn.max(p.views),
            sum: fn.sum(p.views),
          }))
          .rows();

      expect(await over(0)).toEqual([{ n: 5, authors: 4, least: 0, most: 10, sum: 19 }]);
      expect(await over(9)).toEqual([{ n: 0, authors: 0, least: null, most: null, sum: null }]);
      expect(
        await db
          .from('twin_users')
          .select((u, fn) => ({ json: fn.count(u.data), raw: fn.count(u.raw) }))
          .rows(),
      ).toEqual([{ json: 1, raw: 1 }]);
    });

    it('gives the least and the largest in the form of the column', async () => {
      expect(
        await db
          .from('twin_users')
          .select((u, fn) => ({
            age: fn.max(u.age),
            name: fn.max(u.name),
            price: fn.min(u.price),
            most: fn.max(u.price),
            ratio: fn.min(u.ratio),
            born: fn.min(u.born_on),
            seen: fn.min(u.seen_at),
          }))
          .rows(),
      ).toEqual([
        {
          age: 36,
          name: 'cid',
          price: '-3.25',
          most: '12.50',
          ratio: -0.5,
          born: '1815-12-10',
          seen: '2026-10-01T12:00:00.000Z',
        },
      ]);
    });

    it('adds decimals to a decimal, and a float to a number', async () => {
      expect(
        await db
          .from('twin_users')
          .select((u, fn) => ({ price: fn.sum(u.price), ratio: fn.sum(u.ratio) }))
          .rows(),
      ).toEqual([{ price: '9.35', ratio: 1 }]);
    });

    it('compares the largest time of a group by its instant', async () => {
      const seen = (compare: (last: any) => any) =>
        users()
          .groupBy(({ u }) => u.name)
          .having(({ u }, fn) => compare(fn.min(u.seen_at)))
          .orderBy(({ u }) => u.name)
          .select(({ u }, fn) => ({ name: u.name, first: fn.min(u.seen_at) }))
          .rows();
      const ada = { name: 'ada', first: '2026-10-01T12:00:00.000Z' };

      expect(await seen((first) => first.eq(new Date('2026-10-01T12:00:00Z')))).toEqual([ada]);
      expect(await seen((first) => first.lt('2026-10-01T13:00:00Z'))).toEqual([ada]);
      expect(await seen((first) => first.in(['2026-10-01T12:00:00Z', '2026-10-02T00:00:00Z']))).toEqual([
        ada,
        { name: 'bob', first: '2026-10-02T00:00:00.000Z' },
      ]);
    });

    it('refuses what has no order and no sum, and an aggregate where rows are chosen', async () => {
      const of = (make: (u: any, fn: any) => unknown) =>
        untyped.from('twin_users').select((u: any, fn: any) => ({ x: make(u, fn) }));

      await refuses(
        of((u, fn) => fn.max(u.active)),
        'max() takes numbers, text, times and dates, and twin_users.active holds true/false values.',
      );
      await refuses(
        of((u, fn) => fn.min(u.data)),
        'min() takes numbers, text, times and dates, and twin_users.data holds JSON.',
      );
      await refuses(
        of((u, fn) => fn.sum(u.name)),
        'sum() adds numbers, and twin_users.name holds text.',
      );
      await refuses(
        of((_, fn) => fn.sum(sql`1`)),
        'sum() takes a column, since the databases give a sum in different forms',
      );
      await refuses(
        of((u, fn) => fn.max(fn.count(u.id))),
        'count() stands inside another aggregate',
      );
      const { fn } = aggregatesOf();
      const place = /^count\(\) is computed from the rows that where\(\), on and groupBy\(\) choose, so it cannot stand there/;

      await refuses(
        untyped.from('twin_users').where(() => fn.count().gt(1)),
        place,
      );
      await refuses(
        untyped
          .from({ u: 'twin_users' })
          .groupBy(() => fn.count())
          .select(() => ({ x: fn.count() })),
        place,
      );
      await refuses(
        untyped
          .from({ u: 'twin_users' })
          .innerJoin({ p: 'twin_posts' }, () => fn.count().gt(1))
          .select(({ u }: any) => ({ x: u.id })),
        place,
      );
      expect(() => of((_, fn) => fn.count(undefined))).toThrow('count() takes a column or an expression, not undefined.');
      expect(() => of((_, fn) => fn.count('*'))).toThrow('count() takes a column or an expression, not string.');
    });

    it('refuses an aggregate of the columns around its query alone, which would be one of the outer query', async () => {
      await refuses(
        users().select(({ u }) => ({
          x: db
            .from({ p: 'twin_posts' })
            .select((_, fn) => ({ n: fn.max(u.age) }))
            .asValue(),
        })),
        'max() names only columns of the query around its own, whose rows it would not read.',
      );
      // With one of its own it is its own.
      expect(
        await users()
          .orderBy(({ u }) => u.id)
          .select(({ u }) => ({
            n: db
              .from({ p: 'twin_posts' })
              .select(({ p }, fn) => ({ n: fn.count(p.user_id.eq(u.id)) }))
              .asValue(),
          }))
          .limit(2)
          .rows(),
      ).toEqual([{ n: 4 }, { n: 4 }]);
    });

    it('refuses having() where there is no group', async () => {
      await refuses(
        posts()
          .having(({ p }) => p.id.gt(1))
          .select(({ p }) => ({ id: p.id })),
        'having() chooses among groups: call groupBy(), or use where() for a condition on rows.',
      );
    });

    /** The functions, taken out of the callback they belong to. */
    function aggregatesOf(): { fn: any } {
      let kept: any;

      untyped.from('twin_users').select((u: any, fn: any) => ((kept = fn), { id: u.id }));

      return { fn: kept };
    }
  });

  describe('a sum that no number holds', () => {
    beforeAll(async () => {
      await connections
        .get<any>()
        .insertInto('twin_users')
        .values([
          { id: 801, name: 'big', big: 9007199254740991n, wide: '9007199254740991.1111' },
          { id: 802, name: 'big', big: 9007199254740991n, wide: '1.1111' },
        ])
        .execute();
    });
    afterAll(() => connections.get<any>().deleteFrom('twin_users').where('name', '=', 'big').execute() as Promise<any>);

    const big = () => db.from('twin_users').where((u) => u.name.eq('big'));

    it('throws a RangeError for whole numbers', async () => {
      await expect(
        big()
          .select((u, fn) => ({ x: fn.sum(u.big) }))
          .rows(),
      ).rejects.toThrow(RangeError);
      expect(
        await big()
          .where((u) => u.id.eq(801))
          .select((u, fn) => ({ x: fn.sum(u.big) }))
          .rows(),
      ).toEqual([{ x: 9007199254740991 }]);
    });

    it('adds decimals exactly, or throws a RangeError on SQLite', async () => {
      const sum = big().select((u, fn) => ({ x: fn.sum(u.wide) }));

      if (driver === 'sqlite') await expect(sum.rows()).rejects.toThrow(RangeError);
      else expect(await sum.rows()).toEqual([{ x: '9007199254740992.2222' }]);
    });
  });

  describe('distinct', () => {
    it('gives each row once, sorted by what it selects', async () => {
      const names = db
        .from('twin_users')
        .select((u) => ({ name: u.name }))
        .distinct();

      expect(await names.orderBy((u) => u.name, 'desc').rows()).toEqual([{ name: 'cid' }, { name: 'bob' }, { name: 'ada' }]);
      expect(
        await names
          .orderBy((u) => u.name)
          .offset(1)
          .limit(1)
          .rows(),
      ).toEqual([{ name: 'bob' }]);
      expect(await names.orderBy((u) => u.name).first()).toEqual({ name: 'ada' });
      expect(
        await db
          .from('twin_users')
          .select((u) => ({ age: u.age, active: u.active }))
          .distinct()
          .rows(),
      ).toHaveLength(3);
      // Every column of the table, by one of them.
      expect(
        await db
          .from('twin_posts')
          .distinct()
          .orderBy((p) => p.id, 'desc')
          .limit(1)
          .rows(),
      ).toEqual([{ id: 5, user_id: 99, title: 'b', views: 1 }]);
    });

    it('sorts by the very expression it selects, with a value in it', async () => {
      let many: any;
      const query = untyped
        .from('twin_posts')
        .select((p: any) => ({ many: (many = p.views.gt(3)), title: p.title }))
        .distinct()
        .orderBy(() => many, 'desc')
        .orderBy((p: any) => p.title);

      expect(await query.rows()).toEqual([
        { many: true, title: 'a' },
        { many: true, title: 'c' },
        { many: false, title: 'a' },
        { many: false, title: 'b' },
      ]);
    });

    it('refuses an order by what it does not select, and JSON', async () => {
      await refuses(
        db
          .from('twin_posts')
          .select((p) => ({ title: p.title }))
          .distinct()
          .orderBy((p) => p.id),
        'A query with distinct() is sorted by what it selects',
      );
      await refuses(
        db
          .from('twin_users')
          .select((u) => ({ data: u.data }))
          .distinct(),
        'JSON',
      );
    });
  });

  it('takes a time as it is stored: on SQLite two forms of one instant are two', async () => {
    const stored =
      driver === 'sqlite'
        ? ['2027-01-01T10:00:00.000Z', '2027-01-01T12:00:00+02:00']
        : Array(2).fill(new Date('2027-01-01T10:00:00Z'));

    await connections
      .get<any>()
      .insertInto('twin_users')
      .values(stored.map((seen_at, index) => ({ id: 701 + index, name: 'time', seen_at })))
      .execute();
    try {
      const both = db.from({ u: 'twin_users' }).where(({ u }) => u.name.eq('time'));
      const found = driver === 'sqlite' ? 2 : 1;

      expect(
        await both
          .groupBy(({ u }) => u.seen_at)
          .select(({ u }) => ({ at: u.seen_at }))
          .rows(),
      ).toHaveLength(found);
      expect(
        await both
          .select(({ u }) => ({ at: u.seen_at }))
          .distinct()
          .rows(),
      ).toHaveLength(found);
    } finally {
      await connections.get<any>().deleteFrom('twin_users').where('name', '=', 'time').execute();
    }
  });

  it.runIf(driver === 'mysql')('takes text by the collation of a column another tool made', async () => {
    const theirs = await freshConnections(driver, { managed: false });

    try {
      await kyselySql`create table words (word varchar(20) collate utf8mb4_0900_ai_ci)`.execute(theirs.connections.get());
      await kyselySql`insert into words values ('a'), ('A')`.execute(theirs.connections.get());
      const words = readsOn<{ words: { word: string } }>(() => theirs.connections.get()).from({ w: 'words' });

      expect(
        await words
          .groupBy(({ w }) => w.word)
          .select((_, fn) => ({ n: fn.count() }))
          .rows(),
      ).toEqual([{ n: 2 }]);
      expect(
        await words
          .select(({ w }) => ({ word: w.word }))
          .distinct()
          .rows(),
      ).toHaveLength(1);
    } finally {
      await theirs.close();
    }
  });

  describe('a decimal that is computed', () => {
    const havingOf = (aggregate: (u: any, fn: any) => any) => async (compare: (value: any) => any) =>
      (
        await users()
          .groupBy(({ u }) => u.name)
          .having(({ u }, fn) => compare(aggregate(u, fn)))
          .orderBy(({ u }) => u.name)
          .select(({ u }) => ({ name: u.name }))
          .rows()
      ).map(({ name }) => name);
    const sum = havingOf((u, fn) => fn.sum(u.price));

    it('is compared as a number, not as the text of the value', async () => {
      expect(await sum((s) => s.lt('1'))).toEqual(['bob', 'cid']);
      expect(await sum((s) => s.lte('0.1'))).toEqual(['bob', 'cid']);
      expect(await sum((s) => s.gt('1'))).toEqual(['ada']);
      expect(await sum((s) => s.gte('12.50'))).toEqual(['ada']);
      expect(await sum((s) => s.eq('12.5'))).toEqual(['ada']);
      expect(await sum((s) => s.ne('12.5'))).toEqual(['bob', 'cid']);
      expect(await sum((s) => s.in(['12.5', '0.10']))).toEqual(['ada', 'bob']);
      expect(await sum((s) => s.notIn(['12.5']))).toEqual(['bob', 'cid']);
      for (const aggregate of ['min', 'max']) {
        const found = havingOf((u, fn) => fn[aggregate](u.price));

        expect(await found((s) => s.lt('1')), aggregate).toEqual(['bob', 'cid']);
        expect(await found((s) => s.eq('12.5')), aggregate).toEqual(['ada']);
      }
    });

    it('also as coalesce(), through a query that is read like a table, and as a value', async () => {
      const ids = async (query: { rows(): Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id);
      const where = (condition: (u: any) => any) =>
        ids(
          users()
            .where(({ u }) => condition(u))
            .orderBy(({ u }) => u.id)
            .select(({ u }) => ({ id: u.id })),
        );

      expect(await where((u) => coalesce(u.price, '0').lt('1'))).toEqual([2, 3, 4]);
      expect(await where((u) => coalesce(u.price, u.price).eq('12.5'))).toEqual([1]);
      // A column itself stays as it was.
      expect(await where((u) => u.price.lt('1'))).toEqual([2, 3]);
      expect(await where((u) => u.price.in(['12.5']))).toEqual([1]);

      const totals = users()
        .groupBy(({ u }) => u.id)
        .select(({ u }, fn) => ({ id: u.id, total: fn.sum(u.price) }));
      const total = (condition: (total: any) => any) =>
        ids(
          db
            .from({ q: totals })
            .where(({ q }) => condition(q.total))
            .orderBy(({ q }) => q.id)
            .select(({ q }) => ({ id: q.id })),
        );

      expect(await total((t) => t.lt('1'))).toEqual([2, 3]);
      expect(await total((t) => t.eq('12.5'))).toEqual([1]);
      const own = (u: any) =>
        db
          .from({ o: 'twin_users' })
          .where(({ o }) => o.id.eq(u.id))
          .select(({ o }, fn) => ({ total: fn.sum(o.price) }))
          .asValue();

      expect(await where((u) => own(u).lt('1'))).toEqual([2, 3]);
      expect(await where((u) => own(u).in(['12.5']))).toEqual([1]);
    });
  });

  describe('where NULL goes', () => {
    it('places a grouped comparison and a grouped coalesce()', async () => {
      const compared = (direction: 'asc' | 'desc') =>
        posts()
          .groupBy(({ p }) => p.user_id.gt(p.id))
          .orderBy(({ p }) => p.user_id.gt(p.id), direction)
          .select(({ p }) => ({ x: p.user_id.gt(p.id) }))
          .rows();

      expect(await compared('asc')).toEqual([{ x: false }, { x: true }, { x: null }]);
      expect(await compared('desc')).toEqual([{ x: null }, { x: true }, { x: false }]);
      const either = (direction: 'asc' | 'desc', nulls?: 'first' | 'last') =>
        users()
          .groupBy(({ u }) => coalesce(u.age, u.big))
          .orderBy(({ u }) => coalesce(u.age, u.big), direction, { nulls })
          .select(({ u }) => ({ x: coalesce(u.age, u.big) }))
          .rows();

      expect(await either('asc')).toEqual([{ x: 0 }, { x: 36 }, { x: null }]);
      expect(await either('desc')).toEqual([{ x: null }, { x: 36 }, { x: 0 }]);
      expect(await either('asc', 'first')).toEqual([{ x: null }, { x: 0 }, { x: 36 }]);
    });

    it('places an aggregate of a group that is all NULL', async () => {
      const oldest = (direction: 'asc' | 'desc', nulls?: 'first' | 'last') =>
        users()
          .groupBy(({ u }) => u.name)
          .orderBy(({ u }, fn) => fn.max(u.age), direction, { nulls })
          .select(({ u }) => ({ name: u.name }))
          .rows();

      expect(await oldest('asc')).toEqual([{ name: 'bob' }, { name: 'ada' }, { name: 'cid' }]);
      expect(await oldest('desc')).toEqual([{ name: 'cid' }, { name: 'ada' }, { name: 'bob' }]);
      expect(await oldest('desc', 'last')).toEqual([{ name: 'ada' }, { name: 'bob' }, { name: 'cid' }]);
    });

    it('places NULL of a distinct() query', async () => {
      expect(
        await db
          .from('twin_users')
          .select((u) => ({ age: u.age }))
          .distinct()
          .orderBy((u) => u.age, 'desc', { nulls: 'last' })
          .rows(),
      ).toEqual([{ age: 36 }, { age: 0 }, { age: null }]);
    });
  });

  describe('a position', () => {
    it('is refused however the number is written', async () => {
      const users = () => untyped.from({ u: 'twin_users' });
      const written = [
        () => sql`${sql`1`}`,
        () => and(sql`1`),
        () => sql`0x1`,
        () => sql`0b1`,
        () => sql`1_0`,
        () => sql`+(1)`,
        () => sql`1 /* one */`,
        ...(driver === 'mysql' ? [() => sql`1 collate utf8mb4_bin`] : []),
        ...(driver === 'sqlite' ? [() => sql`1 collate nocase`] : []),
        ...(driver === 'pgsql' ? [() => sql`1 collate "C"`] : []),
      ];

      for (const position of written) {
        await refuses(
          users()
            .orderBy(position)
            .select(({ u }: any) => ({ id: u.id })),
          'orderBy() got SQL that is only a number',
        );
        await refuses(
          users()
            .groupBy(position)
            .select((_: any, fn: any) => ({ n: fn.count() })),
          'groupBy() got SQL that is only a number',
        );
      }
    });

    it('is not SQL with a column or a function in it', async () => {
      expect(
        await db
          .from({ u: 'twin_users' })
          .orderBy(({ u }) => sql`${u.id} + 0`)
          .orderBy(() => sql`abs(1)`)
          .select(({ u }) => ({ id: u.id }))
          .limit(1)
          .rows(),
      ).toEqual([{ id: 1 }]);
    });
  });

  describe('having() that leaves out nothing', () => {
    const found = () => db.from('twin_users').where((u) => u.id.eq(1));

    it('stays in the statement', async () => {
      expect(
        await posts()
          .groupBy(({ p }) => p.user_id)
          .having((_, fn) => fn.max(sql<string>`'a'`).contains(''))
          .select(({ p }) => ({ author: p.user_id }))
          .rows(),
      ).toHaveLength(4);
      // What is left out held an aggregate, so the text holds one too.
      expect(log.at(-1)!.sql).toContain('having count(*) >= 0');
      expect(
        await posts()
          .groupBy(({ p }) => p.title)
          .having(({ p }) => p.title.contains(''))
          .select(({ p }) => ({ title: p.title }))
          .rows(),
      ).toHaveLength(3);
      expect(log.at(-1)!.sql).toContain('having 1 = 1');
    });

    it('refuses an aggregate that stands in having() or orderBy() alone', async () => {
      const message = 'A query without groupBy() is aggregated by what select() computes';
      const base = () => db.from({ p: 'twin_posts' });
      const one = () => ({ one: exists(found()) });
      const alone = [
        base()
          .having((_, fn) => fn.count().gt(0))
          .select(one),
        base()
          .having(({ p }, fn) => fn.max(p.title).contains(''))
          .select(one),
        base()
          .orderBy((_, fn) => fn.count())
          .select(one),
      ];

      for (const query of alone) {
        await refuses(query, message);
        // The same inside another query.
        await refuses(
          users().select(() => ({ x: exists(query) })),
          message,
        );
        await refuses(
          users()
            .where(({ u }) => u.active.in(query))
            .select(({ u }) => ({ id: u.id })),
          message,
        );
        await refuses(
          db.from({ q: query }).select(({ q }) => ({ x: q.one })),
          message,
        );
        // Nor is it taken for a query of one row.
        expect(() => query.asValue()).toThrow('gives one row at most');
      }
    });

    it('is not refused where the selection may aggregate, in SQL of the app', async () => {
      expect(
        await db
          .from({ p: 'twin_posts' })
          .having((_, fn) => fn.count().gt(0))
          .select(() => ({ n: sql<number>`count(*) + 0` }))
          .rows(),
      ).toHaveLength(1);
    });
  });

  describe('a condition that needs no operand, over an aggregate', () => {
    const forms: [name: string, make: (p: any, fn: any) => any, holds: boolean][] = [
      ["contains('')", (p, fn) => fn.max(p.title).contains(''), true],
      ['in([])', (p, fn) => fn.max(p.id).in([]), false],
      ['notIn([])', (p, fn) => fn.max(p.id).notIn([]), true],
      ['not()', (p, fn) => not(fn.max(p.id).in([])), true],
      ['or()', (p, fn) => or(fn.max(p.id).in([]), fn.max(p.title).contains('')), true],
      ['and()', (p, fn) => and(fn.max(p.id).notIn([]), fn.max(p.title).contains('')), true],
    ];
    const all = () => untyped.from({ p: 'twin_posts' });
    const none = () => untyped.from({ p: 'twin_posts' }).where(({ p }: any) => p.id.lt(0));

    it.each(forms)('keeps the query one of a single row: %s', async (_, make, holds) => {
      for (const base of [all, none]) {
        expect(
          await base()
            .select(({ p }: any, fn: any) => ({ x: make(p, fn) }))
            .rows(),
        ).toEqual([{ x: holds }]);
        expect(
          await base()
            .select(({ p }: any, fn: any) => ({ x: sql`${make(p, fn)}` }))
            .rows(),
        ).toHaveLength(1);
        expect(
          await users()
            .where(({ u }) => u.id.eq(1))
            .select(() => ({
              x: base()
                .select(({ p }: any, fn: any) => ({ v: make(p, fn) }))
                .asValue(),
            }))
            .rows(),
        ).toEqual([{ x: holds }]);
        // Sorted by it, and chosen by it, beside a selection that aggregates in SQL of the app.
        const one = () => ({ x: sql<number>`count(*) * 0 + 1` });

        expect(
          await base()
            .orderBy(({ p }: any, fn: any) => make(p, fn))
            .select(one)
            .rows(),
        ).toEqual([{ x: 1 }]);
        expect(
          await base()
            .having(({ p }: any, fn: any) => make(p, fn))
            .select(one)
            .rows(),
        ).toEqual(holds ? [{ x: 1 }] : []);
        // Nothing but having() makes this a query of groups. SQLite refuses it, with a real value too.
        if (driver !== 'sqlite')
          expect(
            await base()
              .having(({ p }: any, fn: any) => make(p, fn))
              .select(() => ({ x: sql`1` }))
              .rows(),
          ).toHaveLength(holds ? 1 : 0);
      }
    });
  });

  describe('a sum of decimals at its exact limit', () => {
    beforeAll(async () => {
      await connections
        .get<any>()
        .insertInto('twin_users')
        .values([
          { id: 901, name: 'tenth', price: '0.10' },
          { id: 902, name: 'tenth', price: '0.20' },
          { id: 903, name: 'whole', price: '0.30' },
        ])
        .execute();
    });
    afterAll(
      () => connections.get<any>().deleteFrom('twin_users').where('name', 'in', ['tenth', 'whole']).execute() as Promise<any>,
    );

    const sums = () =>
      db
        .from({ u: 'twin_users' })
        .where(({ u }) => u.id.gt(900))
        .groupBy(({ u }) => u.name)
        .select(({ u }, fn) => ({ total: fn.sum(u.price) }));
    const tenth = async (compare: (sum: any) => any) =>
      (
        await db
          .from({ u: 'twin_users' })
          .where(({ u }) => u.name.eq('tenth'))
          .groupBy(({ u }) => u.name)
          .having(({ u }, fn) => compare(fn.sum(u.price)))
          .select(({ u }) => ({ name: u.name }))
          .rows()
      ).length;

    it('is the number a decimal holds', async () => {
      expect(await tenth((s) => s.eq('0.30'))).toBe(1);
      expect(await tenth((s) => s.lte('0.30'))).toBe(1);
      expect(await tenth((s) => s.gt('0.30'))).toBe(0);
      expect(await sums().distinct().rows()).toEqual([{ total: '0.30' }]);
      expect(
        await db
          .from({ q: sums() })
          .groupBy(({ q }) => q.total)
          .select(({ q }, fn) => ({ total: q.total, n: fn.count() }))
          .rows(),
      ).toEqual([{ total: '0.30', n: 2 }]);
    });

    it('stays exact for whole decimals past 2^53', async () => {
      await connections
        .get<any>()
        .insertInto('twin_users')
        .values([
          { id: 904, name: 'whole', whole: '9007199254740992' },
          { id: 905, name: 'whole', whole: '1' },
        ])
        .execute();
      const next = sql<boolean>`cast(9007199254740993 as decimal(20, 0))`;
      const found = (compare: (sum: any) => any) =>
        db
          .from({ u: 'twin_users' })
          .where(({ u }) => u.id.in([904, 905]))
          .groupBy(({ u }) => u.name)
          .having(({ u }, fn) => compare(fn.sum(u.whole)))
          .select(({ u }) => ({ name: u.name }))
          .rows();

      expect(await found((s) => s.eq(next))).toEqual([{ name: 'whole' }]);
      expect(await found((s) => s.lt(next))).toEqual([]);
    });
  });

  describe('an output name that ends in a backslash', () => {
    const named = () => db.from({ u: 'twin_users' }).select(({ u }) => ({ 'a\\': u.id }));

    it('stands in a whole statement and in SQL that sorts', async () => {
      const whole = databaseOf<TwinTables>(connections);

      expect(await whole.rows(sql<{ 'a\\': number }>`select * from ${named()} as q order by 1 limit 1`)).toEqual([{ 'a\\': 1 }]);
      expect(
        await db
          .from('twin_users')
          .orderBy(() => sql`exists ${named()}`)
          .orderBy((u) => u.id)
          .select((u) => ({ id: u.id }))
          .limit(1)
          .rows(),
      ).toEqual([{ id: 1 }]);
    });
  });

  describe('what is grouped by', () => {
    const many = 'has many values in one row of a query with groupBy() or an aggregate';
    const grouped = (by: (p: any) => any, select: (p: any) => any) =>
      untyped
        .from({ p: 'twin_posts' })
        .groupBy(({ p }: any) => by(p))
        .select(({ p }: any) => ({ x: select(p) }));

    it('is the very expression that may stand in the selection, and no similar one', async () => {
      await refuses(
        grouped(
          (p) => p.views.gt(p.id),
          (p) => p.user_id.gt(p.id),
        ),
        many,
      );
      await refuses(
        grouped(
          (p) => and(p.views.gt(p.id), p.id.gt(p.views)),
          (p) => or(p.views.gt(p.id), p.id.gt(p.views)),
        ),
        many,
      );
      await refuses(
        grouped(
          (p) => coalesce(p.user_id, p.id),
          (p) => coalesce(p.user_id, p.views),
        ),
        many,
      );
    });

    it('is what distinct() sorts by, and no similar expression', async () => {
      const sorted = 'A query with distinct() is sorted by what it selects';
      const distinct = (select: (p: any, fn: any) => any, by: (p: any, fn: any) => any) =>
        untyped
          .from({ p: 'twin_posts' })
          .groupBy(({ p }: any) => [p.title, p.user_id, p.id])
          .orderBy(({ p }: any, fn: any) => by(p, fn))
          .select(({ p }: any, fn: any) => ({ x: select(p, fn) }))
          .distinct();

      await refuses(
        distinct(
          (p) => sql`upper(${p.title})`,
          (p) => sql`lower(${p.title})`,
        ),
        sorted,
      );
      await refuses(
        distinct(
          (p) => p.user_id.isNotNull(),
          (p) => p.user_id.isNull(),
        ),
        sorted,
      );
      await refuses(
        distinct(
          (p, fn) => fn.min(p.views),
          (p, fn) => fn.max(p.views),
        ),
        sorted,
      );
      await refuses(
        distinct(
          (_, fn) => fn.count(),
          (p, fn) => fn.count(p.id),
        ),
        sorted,
      );
    });

    it('lets distinct() be sorted by a selected aggregate', async () => {
      const query = posts()
        .groupBy(({ p }) => p.user_id)
        .orderBy((_, fn) => fn.count(), 'desc')
        .orderBy(({ p }, fn) => fn.sum(p.views), 'desc')
        .select(({ p }, fn) => ({ n: fn.count(), views: fn.sum(p.views) }))
        .distinct();

      expect(await query.rows()).toEqual([
        { n: 2, views: 13 },
        { n: 1, views: 5 },
        { n: 1, views: 1 },
        { n: 1, views: 0 },
      ]);
    });

    it('refuses two names a database takes for one, also in a sorted distinct()', async () => {
      await refuses(
        posts()
          .orderBy(({ p }) => p.id)
          .select(({ p }) => ({ id: p.id, ID: p.title }))
          .distinct(),
        'selects "id" and "ID", which a database takes for one name',
      );
    });
  });

  describe('what an aggregate stands in', () => {
    it('makes a query one of a single row, through coalesce() and a comparison', async () => {
      const value = (select: (p: any, fn: any) => any) =>
        untyped
          .from({ p: 'twin_posts' })
          .select(({ p }: any, fn: any) => ({ v: select(p, fn) }))
          .asValue();

      expect(
        await users()
          .where(({ u }) => u.id.eq(1))
          .select(() => ({
            sum: value((p, fn) => coalesce(fn.sum(p.views), 0)),
            many: value((_, fn) => fn.count().gt(1)),
          }))
          .rows(),
      ).toEqual([{ sum: 19, many: true }]);
    });

    it('is seen in SQL of the app, beside a column that is not grouped', async () => {
      await refuses(
        untyped.from({ p: 'twin_posts' }).select(({ p }: any, fn: any) => ({ n: sql`${fn.count()} + 0`, t: p.title })),
        'twin_posts.title has many values',
      );
    });

    it('gives a number where a sum is one side of coalesce()', async () => {
      expect(
        await db
          .from('twin_users')
          .select((u, fn) => ({ x: coalesce(fn.max(u.big), fn.sum(u.age)) }))
          .rows(),
      ).toEqual([{ x: 72 }]);
    });
  });

  describe('coalesce', () => {
    const at = new Date('2026-01-02T03:04:05.000Z');

    it('puts a value or another column in the place of NULL, for every kind of column', async () => {
      const row = await db
        .from('twin_users')
        .where((u) => u.id.eq(3))
        .select((u) => ({
          age: coalesce(u.age, 7),
          email: coalesce(u.email, u.name),
          active: coalesce(u.active, true),
          price: coalesce(u.price, '1'),
          wide: coalesce(u.wide, '1.5'),
          whole: coalesce(u.whole, '10'),
          big: coalesce(u.big, 5),
          ratio: coalesce(u.ratio, 0.25),
          seen: coalesce(u.seen_at, at),
          either: coalesce(u.seen_at, u.deleted_at),
          born: coalesce(u.born_on, '2000-02-29'),
          ref: coalesce(u.ref, '019A0000-0000-7000-8000-00000000000A'),
          raw: coalesce(u.raw, new Uint8Array([9])),
          twice: coalesce(coalesce(u.age, u.big), 1),
        }))
        .firstOrThrow();

      expect({ ...row, raw: Uint8Array.from(row.raw) }).toEqual({
        age: 7,
        email: 'cid',
        active: true,
        price: '-3.25',
        wide: '1.5000',
        whole: '10',
        big: 5,
        ratio: 0.25,
        seen: '2026-01-02T03:04:05.000Z',
        either: null,
        born: '2000-02-29',
        ref: '019a0000-0000-7000-8000-00000000000a',
        raw: new Uint8Array([9]),
        twice: 1,
      });
    });

    it('is compared like what it holds: a time by its instant', async () => {
      const seen = (compare: (seen: any) => any) =>
        db
          .from('twin_users')
          .where((u) => compare(coalesce(u.seen_at, at)))
          .orderBy((u) => u.id)
          .select((u) => ({ id: u.id }))
          .rows();

      expect(await seen((s) => s.eq('2026-10-01T12:00:00Z'))).toEqual([{ id: 1 }]);
      expect(await seen((s) => s.lt('2026-10-01T12:00:00.001Z'))).toEqual([{ id: 1 }, { id: 3 }]);
      expect(await seen((s) => s.in([at, '2026-10-02T02:00:00+02:00']))).toEqual([{ id: 2 }, { id: 3 }]);
      // Of two columns the wider range holds: no `integer` is as large.
      expect(
        await db
          .from('twin_users')
          .where((u) => coalesce(u.age, u.big).lt(9007199254740992n))
          .select((_, fn) => ({ n: fn.count() }))
          .rows(),
      ).toEqual([{ n: 3 }]);
    });

    it('refuses two kinds, more digits than the column has, NULL and nothing', async () => {
      const of = (make: (u: any) => unknown) => untyped.from('twin_users').select((u: any) => ({ x: make(u) }));

      await refuses(
        of((u) => coalesce(u.age, u.name)),
        'cannot be compared',
      );
      await refuses(
        of((u) => coalesce(u.price, u.wide)),
        'has 2 digits after the point and twin_users.wide has 4',
      );
      await refuses(
        of((u) => coalesce(u.price, '1.005')),
        'twin_users.price has 2 digits after the point, and the value beside it has more',
      );
      await refuses(
        of((u) => coalesce(u.data, '{}')),
        'JSON',
      );
      const instead = 'coalesce() takes a value or an expression to put in the place of NULL, not';

      expect(() => of((u) => coalesce(u.age, null as never))).toThrow(new TypeError(`${instead} null.`));
      expect(() => of((u) => coalesce(u.age, undefined as never))).toThrow(new TypeError(`${instead} undefined.`));
      expect(() => of(() => coalesce(1 as never, 2 as never))).toThrow('coalesce() takes a column or an expression, not number.');
    });
  });

  describe('and, or, not', () => {
    const found = async (where: (u: any) => any) =>
      (
        await db
          .from('twin_users')
          .where((u) => u.id.lt(4))
          .where(where)
          .orderBy((u) => u.id)
          .select((u) => ({ id: u.id }))
          .rows()
      ).map(({ id }) => id);

    it('keeps each in brackets of its own', async () => {
      // Read as `id < 4 and id = 1 or id = 4` it would find 4 too.
      expect(await found((u) => or(u.id.eq(1), u.id.eq(4)))).toEqual([1]);
      expect(await found((u) => or(and(u.id.gt(1), u.name.eq('bob')), u.id.eq(3)))).toEqual([2, 3]);
      expect(await found((u) => and(or(u.id.eq(1), u.id.eq(2)), or(u.id.eq(2), u.id.eq(3))))).toEqual([2]);
      expect(await found((u) => not(or(u.id.eq(1), u.id.eq(2))))).toEqual([3]);
      expect(await found((u) => or(u.id.eq(3)))).toEqual([3]);
    });

    it('leaves a row out where the condition is NULL, negated too', async () => {
      expect(await found((u) => u.age.gt(1))).toEqual([1]);
      expect(await found((u) => not(u.age.gt(1)))).toEqual([2]);
      expect(await found((u) => not(u.active))).toEqual([2]);
    });

    it('refuses nothing, and what is no condition', async () => {
      expect(() => (or as any)()).toThrow('or() takes at least one condition.');
      expect(() => (and as any)()).toThrow('and() takes at least one condition.');
      expect(() => and(undefined as never, sql<boolean>`1 = 1`)).toThrow('and() takes conditions, not undefined.');
      expect(() => not(true as never)).toThrow('not() takes a condition, not boolean.');
      await refuses(
        untyped.from('twin_users').where((u: any) => or(u.id, u.active)),
        'or() takes a condition, and twin_users.id holds whole numbers.',
      );
      await refuses(
        untyped.from('twin_users').where((u: any) => not(u.id)),
        'not() takes a condition, and twin_users.id holds whole numbers.',
      );
    });
  });
});
