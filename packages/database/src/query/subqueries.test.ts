import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { authors } from './__fixtures__/authors.ts';
import type { TwinTables } from './__fixtures__/twins.ts';
import { and, coalesce, exists, not, readsOn, sql } from './builder.ts';
import { many, one } from './relations.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const AT = '2026-10-01T12:00:00Z';

describe.each(drivers)('a query inside another one, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  const db = readsOn<TwinTables>(() => connections.get());
  /** What a caller without types can write. */
  const untyped = db as any;
  const user = () =>
    db
      .from('twin_users')
      .orderBy((u) => u.id)
      .select((u) => ({ id: u.id }));
  const idsOf = async (query: { rows(): Promise<{ id: number }[]> }) => (await query.rows()).map(({ id }) => id);

  beforeAll(async () => {
    ({ connections, close } = await authors(driver, 'subqueries'));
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

  describe('in()', () => {
    const authorsOf = (title: string) =>
      db
        .from('twin_posts')
        .where((p) => p.title.eq(title))
        .select((p) => ({ user_id: p.user_id }));

    it('finds what the query selects, also beside NULL', async () => {
      expect(await idsOf(user().where((u) => u.id.in(authorsOf('a'))))).toEqual([1, 2]);
      expect(await idsOf(user().where((u) => u.id.in(authorsOf('c'))))).toEqual([]);
      // `not` of a comparison with NULL is NULL: that is what notIn() is refused for.
      expect(await idsOf(user().where((u) => not(u.id.in(authorsOf('c')))))).toEqual([]);
    });

    it('takes a query with a limit, which MySQL reads through another one', async () => {
      const newest = db
        .from('twin_posts')
        .orderBy((p) => p.id, 'desc')
        .select((p) => ({ user_id: p.user_id }))
        .limit(3);

      expect(await idsOf(user().where((u) => u.id.in(newest)))).toEqual([2]);
      expect(await idsOf(user().where((u) => u.id.in(newest.offset(2).limit(9))))).toEqual([1, 2]);
      // One that names the row around it goes through the other one too.
      const own = (u: any) =>
        db
          .from({ p: 'twin_posts' })
          .where(({ p }) => p.user_id.eq(u.id))
          .orderBy(({ p }) => p.id)
          .select(({ p }) => ({ views: p.views }))
          .limit(1);

      expect(await idsOf(user().where((u) => u.age.in(own(u))))).toEqual([2]);
    });

    it('compares times by their instant', async () => {
      const times = db
        .from({ o: 'twin_users' })
        .where(({ o }) => o.id.lt(3))
        .select(({ o }) => ({ at: o.seen_at }));

      expect(await idsOf(user().where((u) => u.seen_at.in(times)))).toEqual([1, 2]);
      expect(await idsOf(user().where((u) => coalesce(u.seen_at, AT).in(times)))).toEqual([1, 2, 3]);
      const own = (u: any) =>
        db
          .from({ o: 'twin_users' })
          .where(({ o }) => o.id.eq(u.id))
          .select(({ o }) => ({ at: o.seen_at }));

      expect(await idsOf(user().where((u) => u.seen_at.in(own(u))))).toEqual([1, 2, 4]);
    });

    it('finds a UUID in capitals and in lower case, as a list of the value does', async () => {
      const LOWER = '019a0000-0000-7000-8000-0000000000cd';
      const UPPER = LOWER.toUpperCase();
      const MIXED = `${LOWER.slice(0, -1)}D`;
      const other = LOWER.replace(/cd$/, 'ce');
      const kysely = connections.get() as any;
      const store = async (refs: readonly (string | null)[]) => {
        for (const [index, ref] of refs.entries())
          await kysely
            .updateTable('twin_users')
            .set({ ref })
            .where('id', '=', index + 1)
            .execute();
      };
      const of = (id: number) =>
        db
          .from({ o: 'twin_users' })
          .where(({ o }) => o.id.eq(id))
          .select(({ o }) => ({ ref: o.ref }));
      const found = (query: any) =>
        idsOf(
          user()
            .where((u) => u.id.gt(0))
            .where((u) => u.ref.in(query))
            .where((u) => u.id.lt(9)),
        );

      // Postgres has a type for it, which reads every form as the one value.
      const forms = (ids: readonly number[]) => (driver === 'pgsql' && ids.includes(1) ? [1, 2, 3] : ids);

      await store([UPPER, LOWER, MIXED, other]);
      try {
        for (const [id, value, ids] of [
          [1, UPPER, [1, 2]],
          [2, LOWER, [1, 2]],
          [3, MIXED, [1, 2, 3]],
          [4, other, [4]],
        ] as const) {
          expect(await idsOf(user().where((u) => u.ref.in([value])))).toEqual(forms(ids));
          expect(await found(of(id))).toEqual(forms(ids));
          expect(await found(of(id).limit(1))).toEqual(forms(ids));
          expect(await found(db.from({ d: of(id) }).select(({ d }) => ({ ref: d.ref })))).toEqual(forms(ids));
          expect(
            await idsOf(
              user().where((u) =>
                u.ref.in(
                  db
                    .from({ o: 'twin_users' })
                    .where(({ o }) => and(o.id.eq(id), u.id.gt(0)))
                    .select(({ o }) => ({ ref: o.ref })),
                ),
              ),
            ),
          ).toEqual(forms(ids));
        }

        // A value inside the query, and NULL from it: the values stay in the order of the text.
        await store([UPPER, LOWER, MIXED, null]);
        const fallback = db
          .from({ o: 'twin_users' })
          .where(({ o }) => o.id.eq(4))
          .select(({ o }) => ({ ref: coalesce(o.ref, UPPER) }));

        expect(await found(fallback)).toEqual(forms([1, 2]));
        expect(await idsOf(user().where((u) => not(u.ref.in(of(4)))))).toEqual([]);
      } finally {
        await store([null, null, null, null]);
      }
    });

    it('refuses notIn(), two columns, every column and another type', async () => {
      const two = db.from('twin_posts').select((p) => ({ a: p.id, b: p.user_id }));

      expect(() => untyped.from('twin_users').where((u: any) => u.id.notIn(authorsOf('a')))).toThrow(
        'notIn() takes a list: beside a query that finds one NULL it would match no row at all. Use not(exists(…)) with a condition that compares the two.',
      );
      await refuses(
        untyped.from('twin_users').where((u: any) => u.id.in(two)),
        'A query used as a value selects exactly one column.',
      );
      await refuses(
        untyped.from('twin_users').where((u: any) => u.id.in(db.from('twin_posts'))),
        'A query used as a value selects exactly one column: call select().',
      );
      await refuses(
        untyped.from('twin_users').select(() => ({ x: untyped.from('twin_posts').limit(1).asValue() })),
        'A query used as a value selects exactly one column: call select().',
      );
      await refuses(
        untyped.from('twin_users').where((u: any) => u.name.in(authorsOf('a'))),
        'cannot be compared',
      );
      expect(() => untyped.from('twin_users').where((u: any) => u.id.in(db.from({ p: 'twin_posts' })))).toThrow(
        'in() takes a query that knows what it selects: call select() first.',
      );
    });
  });

  describe('a table with one column that can be read', () => {
    let lone: Connections;
    let shut: () => Promise<void>;

    beforeAll(async () => {
      ({ connections: lone, close: shut } = await freshConnections(driver));
      const migrations = new URL('./__fixtures__/lone/', import.meta.url);

      await new Migrator(appOf([{ name: 'lone', migrations }], workspaceTempDir('marmeon-query-lone-')), lone).migrate();
      await lone.get<any>().insertInto('lone_keys').values({ id: 1, token: 'kept' }).execute();
    });
    afterAll(() => shut());

    it('is a query of one column, without select() too', async () => {
      const keys = readsOn<{ lone_keys: { id: number } }>(() => lone.get());

      expect(
        await keys
          .from({ k: 'lone_keys' })
          .select(({ k }) => ({ there: k.id.in(keys.from('lone_keys')), latest: keys.from('lone_keys').limit(1).asValue() }))
          .rows(),
      ).toEqual([{ there: true, latest: 1 }]);
    });
  });

  describe('exists()', () => {
    it('names the row around it', async () => {
      const posts = (u: any, more = -1) =>
        db
          .from({ p: 'twin_posts' })
          .where(({ p }) => p.user_id.eq(u.id))
          .where(({ p }) => p.views.gt(more))
          .select(({ p }) => ({ id: p.id }));

      expect(await idsOf(user().where((u) => exists(posts(u))))).toEqual([1, 2]);
      expect(await idsOf(user().where((u) => exists(posts(u, 1))))).toEqual([1]);
      expect(await idsOf(user().where((u) => not(exists(posts(u)))))).toEqual([3, 4]);
      expect(
        await db
          .from({ u: 'twin_users' })
          .orderBy(({ u }) => u.id)
          .select(({ u }) => ({ has: exists(posts(u)) }))
          .rows(),
      ).toEqual([{ has: true }, { has: true }, { has: false }, { has: false }]);
    });

    it('takes a query over one table as it is, and refuses what is no query', async () => {
      expect(await idsOf(user().where(() => exists(db.from('twin_posts').where((p) => p.id.eq(9)))))).toEqual([]);
      expect(() => exists(untyped.from({ p: 'twin_posts' }))).toThrow(
        'exists() takes a query that knows what it selects: call select() first.',
      );
      expect(() => exists('twin_posts' as never)).toThrow('exists() takes a query, not string.');
    });
  });

  describe('asValue()', () => {
    const latest = (u: any) =>
      db
        .from({ p: 'twin_posts' })
        .where(({ p }) => p.user_id.eq(u.id))
        .orderBy(({ p }) => p.id, 'desc')
        .select(({ p }) => ({ title: p.title }))
        .limit(1)
        .asValue();
    const count = (u: any) =>
      db
        .from({ p: 'twin_posts' })
        .where(({ p }) => p.user_id.eq(u.id))
        .select((_, fn) => ({ n: fn.count() }))
        .asValue();

    it('is one value of each row, NULL where the query finds none', async () => {
      expect(
        await db
          .from({ u: 'twin_users' })
          .orderBy(({ u }) => u.id)
          .select(({ u }) => ({ id: u.id, title: latest(u), n: count(u), or: coalesce(latest(u), '-') }))
          .rows(),
      ).toEqual([
        { id: 1, title: 'b', n: 2, or: 'b' },
        { id: 2, title: 'a', n: 1, or: 'a' },
        { id: 3, title: null, n: 0, or: '-' },
        { id: 4, title: null, n: 0, or: '-' },
      ]);
    });

    it('is compared, sorted by, and holds a time as one', async () => {
      const last = db
        .from({ o: 'twin_users' })
        .select(({ o }, fn) => ({ at: fn.min(o.seen_at) }))
        .asValue();

      expect(await idsOf(user().where((u) => count(u).gt(1)))).toEqual([1]);
      expect(
        await idsOf(
          db
            .from({ u: 'twin_users' })
            .orderBy(({ u }) => count(u), 'desc')
            .orderBy(({ u }) => u.id, 'desc')
            .select(({ u }) => ({ id: u.id })),
        ),
      ).toEqual([1, 2, 4, 3]);
      expect(await idsOf(user().where((u) => u.seen_at.eq(last)))).toEqual([1]);
      expect(await idsOf(user().where(() => last.eq(new Date(AT))))).toEqual([1, 2, 3, 4]);
      expect(await idsOf(user().where((u) => last.lt(u.seen_at)))).toEqual([2, 4]);
    });

    it('refuses more than one column, and what can find several rows', () => {
      const many = 'A query used as a value gives one row at most: select an aggregate without groupBy(), or call limit(1)';
      const posts = untyped.from({ p: 'twin_posts' });

      // Which columns a table has is known when the query is written.
      expect(() => untyped.from('twin_posts').limit(1).asValue()).not.toThrow();
      expect(() =>
        untyped
          .from('twin_posts')
          .select((p: any) => ({ a: p.id, b: p.id }))
          .limit(1)
          .asValue(),
      ).toThrow('exactly one column');
      expect(() => posts.select(({ p }: any) => ({ id: p.id })).asValue()).toThrow(many);
      expect(() =>
        posts
          .select(({ p }: any) => ({ id: p.id }))
          .limit(2)
          .asValue(),
      ).toThrow(many);
      expect(() =>
        posts
          .groupBy(({ p }: any) => p.title)
          .select((_: any, fn: any) => ({ n: fn.count() }))
          .asValue(),
      ).toThrow(many);
      expect(() =>
        posts
          .select(({ p }: any) => ({ id: p.id }))
          .limit(0)
          .asValue(),
      ).not.toThrow();
    });

    it('refuses the query itself where a value is meant', () => {
      expect(() => untyped.from('twin_users').where((u: any) => u.id.eq(user()))).toThrow(
        'A query cannot be used as a value of another query: call asValue() on it, pass it to in() or exists(), or read it with from().',
      );
    });
  });

  describe('a query read like a table', () => {
    const perAuthor = () =>
      db
        .from({ p: 'twin_posts' })
        .groupBy(({ p }) => p.user_id)
        .select(({ p }, fn) => ({ author: p.user_id, posts: fn.count(), views: fn.sum(p.views) }));

    it('is joined, and is NULL where the join finds nothing', async () => {
      expect(
        await db
          .from({ u: 'twin_users' })
          .leftJoin({ s: perAuthor() }, ({ u, s }) => s.author.eq(u.id))
          .orderBy(({ u }) => u.id)
          .select(({ u, s }) => ({ name: u.name, posts: s.posts, views: coalesce(s.views, 0) }))
          .rows(),
      ).toEqual([
        { name: 'ada', posts: 2, views: 13 },
        { name: 'bob', posts: 1, views: 0 },
        { name: 'cid', posts: null, views: 0 },
        { name: 'ada', posts: null, views: 0 },
      ]);
    });

    it('is grouped once more, over several levels, each value at its place', async () => {
      const busy = db
        .from({ s: perAuthor() })
        .where(({ s }) => s.author.lt(50))
        .select(({ s }) => ({ author: s.author, posts: s.posts }));
      const query = db
        .from({ u: 'twin_users' })
        .innerJoin(
          {
            b: db
              .from({ s: busy })
              .where(({ s }) => s.posts.gt(0))
              .select(({ s }) => ({ author: s.author, posts: s.posts })),
          },
          ({ u, b }) => b.author.eq(u.id),
        )
        .where(({ u }) => u.name.in(['ada', 'bob']))
        .orderBy(({ u }) => u.id, 'desc')
        .select(({ u, b }) => ({ id: u.id, posts: b.posts, big: b.posts.gt(1) }))
        .limit(7);

      expect(await query.rows()).toEqual([
        { id: 2, posts: 1, big: false },
        { id: 1, posts: 2, big: true },
      ]);
      expect(log.at(-1)!.parameters).toEqual([1, 50, 0, 'ada', 'bob', 7]);
      expect(
        await db
          .from({ s: perAuthor() })
          .select(({ s }, fn) => ({ most: fn.max(s.posts), n: fn.count() }))
          .rows(),
      ).toEqual([{ most: 2, n: 4 }]);
    });

    it('keeps what each column is', async () => {
      const whole = db.from({ u: db.from('twin_users') });

      expect(
        await whole
          .where(({ u }) => u.seen_at.eq(new Date(AT)))
          .select(({ u }) => ({ price: u.price, active: u.active, data: u.data, seen: u.seen_at, born: u.born_on }))
          .rows(),
      ).toEqual([{ price: '12.50', active: true, data: { a: 1 }, seen: '2026-10-01T12:00:00.000Z', born: '1815-12-10' }]);
      await refuses(
        untyped
          .from({ u: db.from('twin_users') })
          .where(({ u }: any) => u.price.eq('much'))
          .select(({ u }: any) => ({ id: u.id })),
        'u.price',
      );
    });

    it('refuses a column the query does not select, and two that a database takes for one', async () => {
      const read = (query: unknown, name: string) => untyped.from({ s: query }).select(({ s }: any) => ({ x: s[name] }));

      await refuses(read(perAuthor(), 'title'), 'The query "s" selects no column "title", so the query was not sent.');
      await refuses(read(perAuthor(), 'Posts'), '"posts"');
      await refuses(read(db.from('twin_users'), 'token'), 'The query "s" selects no column "token"');
      await refuses(
        read(
          db.from('twin_users').select((u) => ({ x: u.id, X: u.age })),
          'x',
        ),
        'selects "x" and "X", which a database takes for one name',
      );
      await refuses(
        read(
          db.from('twin_users').select((u) => ({ X: u.id, x: u.age })),
          'x',
        ),
        'selects "X" and "x"',
      );
    });

    it('sees none of the sources beside it, and shares no alias with what is around it', async () => {
      await refuses(
        db.from({ u: 'twin_users' }).select(({ u }) => ({
          n: db
            .from({ d: db.from({ U: 'twin_posts' }).select(({ U }) => ({ id: U.id })) })
            .select((_, fn) => ({ n: fn.count(u.id) }))
            .asValue(),
        })),
        'The alias "U" is used twice in what this query can see ("u"), in any letter case: give one of them another name.',
      );
      const base = untyped.from({ u: 'twin_users' });
      let outer: any;

      base.where(({ u }: any) => ((outer = u), u.id.gt(0)));
      await refuses(
        base
          .innerJoin(
            {
              d: untyped
                .from({ p: 'twin_posts' })
                .where(({ p }: any) => p.user_id.eq(outer.id))
                .select(({ p }: any) => ({ id: p.id })),
            },
            ({ u, d }: any) => d.id.eq(u.id),
          )
          .select(({ d }: any) => ({ id: d.id })),
        'The column "twin_users.id" belongs to a source that is not part of this query',
      );
      // Beside each other the same alias is no clash: the one is closed when the other is read.
      expect(
        await db
          .from({ a: db.from({ p: 'twin_posts' }).select(({ p }) => ({ id: p.id })) })
          .innerJoin({ b: db.from({ p: 'twin_posts' }).select(({ p }) => ({ id: p.id })) }, ({ a, b }) => a.id.eq(b.id))
          .select((_, fn) => ({ n: fn.count() }))
          .rows(),
      ).toEqual([{ n: 5 }]);
    });
  });

  it('refuses an alias of a query that is no alias', () => {
    const query = db.from('twin_posts').select((p) => ({ id: p.id }));

    for (const alias of ['a"b', '__marmeon_q'])
      expect(() => untyped.from({ [alias]: query }), alias).toThrow('cannot be an alias');
  });

  describe('secrets', () => {
    const asked = () => db.from('twin_users').select((u) => ({ id: u.id, t: u.token.reveal() }));
    const naked = '[marmeon:D9] s.t is a secret column, and ';

    it('stay secret in a query that is read like a table, in every place', async () => {
      const over = untyped.from({ s: asked() });

      await refuses(
        over.select(({ s }: any) => ({ x: s.t })),
        `${naked}this query selects it without asking.`,
      );
      await refuses(
        over.where(({ s }: any) => s.t.eq('kept')).select(({ s }: any) => ({ x: s.id })),
        `${naked}this query has a condition on it`,
      );
      await refuses(
        over.orderBy(({ s }: any) => s.t.reveal()).select(({ s }: any) => ({ x: s.id })),
        'this query sorts by it',
      );
      await refuses(
        over.groupBy(({ s }: any) => s.t.reveal()).select((_: any, fn: any) => ({ x: fn.count() })),
        'this query groups by it',
      );
      await refuses(over.select(({ s }: any) => ({ x: s.t.reveal() })).distinct(), 'distinct() compares what this query selects');
      await refuses(
        over.select(({ s }: any, fn: any) => ({ x: fn.max(s.t.reveal()) })),
        'an aggregate of this query reads it',
      );
      await refuses(
        over.select(({ s }: any) => ({ x: sql`upper(${s.t})` })),
        `${naked}this query selects it without asking.`,
      );
      expect(
        await db
          .from({ s: asked() })
          .where(({ s }) => s.id.eq(1))
          .select(({ s }) => ({ x: s.t.reveal() }))
          .rows(),
      ).toEqual([{ x: 'kept' }]);
      expect(
        await db
          .from({ s: asked() })
          .where(({ s }) => s.t.equalsHash('x'.repeat(32)))
          .select(({ s }) => ({ x: s.id }))
          .rows(),
      ).toEqual([]);
    });

    it('stay secret in what is computed from them, over two levels', async () => {
      const computed = untyped.from({
        a: untyped.from('twin_users').select((u: any) => ({ id: u.id, x: coalesce(u.token.reveal(), '-').eq('kept') })),
      });
      const twice = computed.select(({ a }: any) => ({ y: a.x.reveal() }));

      await refuses(
        computed.select(({ a }: any) => ({ x: a.x })),
        '[marmeon:D9] a.x is a secret column',
      );
      await refuses(
        untyped.from({ b: twice }).select(({ b }: any) => ({ y: b.y })),
        '[marmeon:D9] b.y is a secret column',
      );
    });

    const ORDERED = '[marmeon:D9] orderBy() takes an aggregate of rows that a reveal() chose or gave.';
    const COMPARED = '[marmeon:D9] distinct() compares an aggregate of rows that a reveal() chose or gave.';
    const readable = (name: string) => `[marmeon:D9] ${name} is a secret column`;
    const revealing = ({ u }: any) => u.token.reveal().eq('kept');
    /** The rows of each author, joined or chosen by a condition on the secret. */
    const joined = () =>
      untyped
        .from({ p: 'twin_posts' })
        .innerJoin({ u: 'twin_users' }, ({ p, u }: any) => and(u.id.eq(p.user_id), revealing({ u })))
        .groupBy(({ u }: any) => u.id);
    const filtered = () =>
      untyped
        .from({ u: 'twin_users' })
        .where(revealing)
        .groupBy(({ u }: any) => u.id);
    const counted = ({ u }: any, fn: any) => ({ id: u.id, n: fn.count() });

    it('refuses to sort or compare an aggregate of rows that reveal() chose', async () => {
      for (const base of [joined, filtered]) {
        await refuses(
          base()
            .orderBy((_: any, fn: any) => fn.count())
            .select(counted),
          ORDERED,
        );
        await refuses(
          base()
            .orderBy((_: any, fn: any) => sql`${fn.count()} + 0`)
            .select(counted),
          ORDERED,
        );
        await refuses(base().select(counted).distinct(), COMPARED);
      }

      // A source whose rows were chosen so, without an outer join.
      await refuses(
        untyped
          .from({
            s: untyped
              .from({ u: 'twin_users' })
              .where(revealing)
              .select(({ u }: any) => ({ id: u.id })),
          })
          .groupBy(({ s }: any) => s.id)
          .orderBy((_: any, fn: any) => fn.count())
          .select(({ s }: any) => ({ id: s.id })),
        ORDERED,
      );
    });

    it('keeps what was aggregated over such rows secret in a query that reads it', async () => {
      const of = (query: unknown) => untyped.from({ q: query });
      const chosenRows = () =>
        untyped
          .from({ u: 'twin_users' })
          .where(revealing)
          .select(({ u }: any) => ({ id: u.id }));
      const counts = (source: unknown) =>
        untyped
          .from({ s: source })
          .groupBy(({ s }: any) => s.id)
          .select(({ s }: any, fn: any) => ({ id: s.id, n: fn.count() }));
      const overSource = () => counts(chosenRows());
      const twice = () => counts(untyped.from({ r: chosenRows() }).select(({ r }: any) => ({ id: r.id })));

      for (const query of [joined().select(counted), filtered().select(counted), overSource(), twice()]) {
        await refuses(
          of(query).select(({ q }: any) => ({ x: q.n })),
          readable('q.n'),
        );
        await refuses(
          of(query)
            .orderBy(({ q }: any) => q.n)
            .select(({ q }: any) => ({ x: q.id })),
          readable('q.n'),
        );
        await refuses(
          of(query)
            .groupBy(({ q }: any) => q.n)
            .select((_: any, fn: any) => ({ x: fn.count() })),
          readable('q.n'),
        );
        await refuses(
          of(query).select(({ q }: any, fn: any) => ({ x: fn.max(q.n) })),
          readable('q.n'),
        );
        await refuses(
          of(query)
            .where(({ q }: any) => q.n.gt(1))
            .select(({ q }: any) => ({ x: q.id })),
          readable('q.n'),
        );
      }
    });

    it('lets the aggregate be selected, and the other columns be read', async () => {
      for (const base of [joined, filtered]) {
        expect(await base().select(counted).rows()).toEqual([{ id: 1, n: base === joined ? 2 : 1 }]);
        expect(
          await untyped
            .from({ q: base().select(counted) })
            .select(({ q }: any) => ({ id: q.id }))
            .rows(),
        ).toEqual([{ id: 1 }]);
      }
    });

    it('leaves a having() that chooses the groups unmarked: each group is counted as it was', async () => {
      const chosen = () =>
        untyped
          .from({ p: 'twin_posts' })
          .groupBy(({ p }: any) => p.user_id)
          .having(() =>
            exists(
              untyped
                .from({ u: 'twin_users' })
                .where(revealing)
                .select(({ u }: any) => ({ id: u.id })),
            ),
          )
          .orderBy((_: any, fn: any) => fn.count(), 'desc')
          .orderBy(({ p }: any) => p.user_id)
          .select(({ p }: any, fn: any) => ({ id: p.user_id, n: fn.count() }))
          .limit(1);

      expect(await chosen().rows()).toEqual([{ id: 1, n: 2 }]);
      expect(
        await untyped
          .from({ q: chosen() })
          .select(({ q }: any) => ({ n: q.n }))
          .rows(),
      ).toEqual([{ n: 2 }]);
      // But how many groups there are was chosen: a query that counts them says something about the secret.
      await refuses(
        untyped
          .from({ t: untyped.from({ q: chosen() }).select((_: any, fn: any) => ({ n: fn.count() })) })
          .select(({ t }: any) => ({ n: t.n })),
        readable('t.n'),
      );
    });

    it('takes equalsHash() for no reveal(): whoever asks holds the hash', async () => {
      const hash = 'x'.repeat(32);
      const query = () =>
        db
          .from({ u: 'twin_users' })
          .where(({ u }) => not(u.token.equalsHash(hash)))
          .groupBy(({ u }) => u.name)
          .orderBy((_, fn) => fn.count(), 'desc')
          .orderBy(({ u }) => u.name)
          .select(({ u }, fn) => ({ name: u.name, n: fn.count() }));
      const rows = [
        { name: 'ada', n: 2 },
        { name: 'bob', n: 1 },
        { name: 'cid', n: 1 },
      ];

      expect(await query().distinct().rows()).toHaveLength(3);
      expect(await query().rows()).toEqual(rows);
      expect(
        await db
          .from({ q: query() })
          .orderBy(({ q }) => q.n, 'desc')
          .orderBy(({ q }) => q.name)
          .select(({ q }) => ({ name: q.name, n: q.n }))
          .rows(),
      ).toEqual(rows);
    });

    it('marks what a query in a value, in exists() or in an outer join tells about one', async () => {
      const value = untyped
        .from({ o: 'twin_users' })
        .where(({ o }: any) => o.token.reveal().eq('kept'))
        .select(({ o }: any) => ({ id: o.id }));
      const from = (query: any) => untyped.from({ s: query }).select(({ s }: any) => ({ x: s.x }));

      await refuses(
        from(untyped.from('twin_posts').select(() => ({ x: value.limit(1).asValue() }))),
        '[marmeon:D9] s.x is a secret column',
      );
      await refuses(from(untyped.from('twin_posts').select(() => ({ x: exists(value) }))), '[marmeon:D9] s.x is a secret column');
      await refuses(
        from(untyped.from('twin_posts').select((p: any) => ({ x: p.id.in(value) }))),
        '[marmeon:D9] s.x is a secret column',
      );
      await refuses(
        from(
          untyped
            .from({ p: 'twin_posts' })
            .leftJoin({ v: value }, ({ p, v }: any) => v.id.eq(p.id))
            .select(({ p }: any) => ({ x: p.id })),
        ),
        '[marmeon:D9] s.x is a secret column',
      );
    });
  });

  it('refuses a query of another connection, and takes one of the same connection in a transaction', async () => {
    const other = await authors(driver, 'subqueries-other');

    try {
      const theirs = readsOn<TwinTables>(() => other.connections.get())
        .from('twin_posts')
        .select((p) => ({ user_id: p.user_id }));
      const message = 'A query built on another connection cannot be a part of this one, which would read its tables here.';

      await refuses(
        user().where((u) => u.id.in(theirs)),
        message,
      );
      await refuses(
        user().where(() => exists(theirs)),
        message,
      );
      for (const inside of [many, one] as const)
        await refuses(
          user().select(() => ({ x: inside(theirs) })),
          message,
        );
      await refuses(
        db.from({ s: theirs }).select(({ s }) => ({ id: s.user_id })),
        message,
      );
      await refuses(
        user().where(() => sql<boolean>`exists ${theirs}`),
        message,
      );
    } finally {
      await other.close();
    }

    await connections.transaction(async (trx) => {
      const inside = readsOn<TwinTables>(() => trx as never);

      expect(
        await inside
          .from('twin_users')
          .where((u) => u.id.in(db.from('twin_posts').select((p) => ({ x: p.user_id }))))
          .rows(),
      ).toHaveLength(2);
    });
  });

  it('grows with the depth of a query of times, not with a power of it', async () => {
    const lengths: number[] = [];

    for (let depth = 1; depth <= 6; depth++) {
      let value: any = db
        .from({ z: 'twin_users' })
        .select(({ z }, fn) => ({ at: fn.min(z.seen_at) }))
        .asValue();

      for (let level = 0; level < depth; level++) {
        const inner = value;
        const alias = `l${level}`;

        value = untyped
          .from({ [alias]: 'twin_users' })
          .where((all: any) => all[alias].seen_at.eq(inner))
          .select((all: any, fn: any) => ({ at: fn.min(all[alias].seen_at) }))
          .asValue();
      }

      expect(await idsOf(user().where((u) => u.seen_at.eq(value)))).toEqual([1]);
      lengths.push(log.at(-1)!.sql.length);
    }

    const steps = lengths.slice(1).map((length, index) => length - lengths[index]!);

    expect(new Set(steps).size, steps.join()).toBe(1);
  });
});
