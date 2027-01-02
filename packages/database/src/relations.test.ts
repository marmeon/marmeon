import type { Application, ModuleDefinition } from '@marmeon/core';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { drivers, freshConnections, unfresh } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { Migrator, paginate, type Connections, type Json, type QueryEvent } from './index.ts';
import { joinKeys } from './relation-keys.ts';
import { relationCondition, relationSelection, RelationsPlugin, textOf, unionsOf } from './relations.ts';
import {
  expressionBuilder,
  CamelCasePlugin,
  AggregateFunctionNode,
  AliasNode,
  IdentifierNode,
  OverNode,
  QueryNode,
  SelectionNode,
  SelectQueryNode,
  TableNode,
  sql,
  type Kysely,
  type QueryId,
} from 'kysely';
import { SchemaMetadata } from './metadata.ts';

const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: new URL('./__fixtures__/migrations/auth/', import.meta.url) },
  { name: 'blog', migrations: new URL('./__fixtures__/migrations/blog/', import.meta.url) },
];
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** SQLite's text for a relation of `articles` with every column and one more selection. */
const sqliteText = (key: string, last: string, after = ''): string =>
  `select "users"."id", (select coalesce(json_group_array(json_object('id', "agg"."id", 'user_id', "agg"."user_id", 'title', "agg"."title", 'content', "agg"."content", 'published_at', "agg"."published_at", 'slug', "agg"."slug", '${key}', "agg"."${key}")), '[]') from (select "articles"."id", "articles"."user_id", "articles"."title", "articles"."content", "articles"."published_at", "articles"."slug", ${last} from "articles" where "articles"."user_id" = "users"."id"${after}) as agg) as "list" from "users"`;

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('relations on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<FixtureTables>;
  const queries: QueryEvent[] = [];

  // MySQL has no RETURNING: the id of the row it inserted comes with the result.
  const insert = async (table: string, values: Record<string, unknown>): Promise<number> => {
    const into = (db as Kysely<any>).insertInto(table).values(values);

    return driver === 'mysql'
      ? Number((await into.executeTakeFirstOrThrow()).insertId)
      : (await into.returning('id').executeTakeFirstOrThrow()).id;
  };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator({ modules, root: '/' } as unknown as Application, connections).migrate();
    db = connections.get<FixtureTables>();
    const ada = {
      id: await insert('users', {
        name: 'Ada',
        email: 'ada@example.com',
        is_admin: true,
        settings: JSON.stringify({ theme: 'dark' }),
        balance: '12.50',
      }),
    };

    await db.insertInto('users').values({ name: 'Alan', email: 'alan@example.com' }).execute();
    await db
      .insertInto('articles')
      .values([
        { user_id: ada.id, title: 'First', published_at: '2026-10-01T08:00:00.000Z' },
        { user_id: ada.id, title: 'Second' },
      ])
      .execute();
    connections.onQuery((query) => queries.push(query));
  });
  afterAll(() => close());

  // The fixture's tables have no generated relations: withRelation() names the keys.
  const withArticles = () =>
    db
      .selectFrom('users')
      .select(['id', 'name'])
      .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) =>
        q.select(['articles.id', 'articles.title', 'articles.published_at']).orderBy('articles.id'),
      )
      .withRelation('latest', { table: 'articles', foreignKey: 'user_id', one: true }, (q) =>
        q.select(['articles.title']).orderBy('articles.id', 'desc'),
      )
      .orderBy('id');

  it('loads a list and one row in the same query as their parents', async () => {
    queries.length = 0; // column kinds were loaded on the connection when it was handed out — not as queries of their own
    const users = await withArticles().execute();

    expect(queries).toHaveLength(1); // no N+1 — there is no lazy loading to fall into

    expect(users).toEqual([
      {
        id: expect.any(Number),
        name: 'Ada',
        articles: [
          { id: expect.any(Number), title: 'First', published_at: '2026-10-01T08:00:00.000Z' },
          { id: expect.any(Number), title: 'Second', published_at: null },
        ],
        latest: { title: 'Second' },
      },
      { id: expect.any(Number), name: 'Alan', articles: [], latest: null },
    ]);
    expectTypeOf(users[0]!.articles).toEqualTypeOf<{ id: number; title: string; published_at: string | null }[]>();
    expectTypeOf(users[0]!.latest).toEqualTypeOf<{ title: string } | null>();
  });

  it('gives nested values the same types as top-level ones: booleans, JSON, decimals, timestamps', async () => {
    const [article] = await db
      .selectFrom('articles')
      .select('articles.title')
      .withRelation('author', { table: 'users', foreignKey: 'id', localKey: 'user_id', one: true }, (q) =>
        q.select(['users.name', 'users.is_admin', 'users.settings', 'users.balance', 'users.created_at']),
      )
      .orderBy('articles.id')
      .execute();

    expect(article).toEqual({
      title: 'First',
      author: {
        name: 'Ada',
        is_admin: true,
        settings: { theme: 'dark' },
        balance: '12.50',
        created_at: expect.stringMatching(ISO_UTC),
      },
    });
    expectTypeOf(article!.author).toEqualTypeOf<{
      name: string;
      is_admin: boolean;
      settings: Json;
      balance: string;
      created_at: string;
    } | null>();
  });

  // Each case adds its own user and article and removes them, so the other tests see the fixture as seeded.
  async function withScratchArticle(
    values: { settings?: string; published_at?: string },
    check: (article: { id: number; user_id: number }) => Promise<void>,
  ): Promise<void> {
    const email = `scratch-${crypto.randomUUID()}@example.com`;
    const user = {
      id: await insert('users', {
        name: 'Scratch',
        email,
        ...(values.settings === undefined ? {} : { settings: values.settings }),
      }),
    };
    const article = { id: await insert('articles', { user_id: user.id, title: email }), user_id: user.id };

    try {
      if (values.published_at !== undefined)
        await sql`update articles set published_at = ${values.published_at}::timestamptz where id = ${article.id}`.execute(db);
      await check(article);
    } finally {
      await db.deleteFrom('articles').where('id', '=', article.id).execute();
      await db.deleteFrom('users').where('id', '=', user.id).execute();
    }
  }

  it.each([
    ['a JSON string scalar', 'abc'],
    ['a string that looks like an object', '{"role":"admin"}'],
    ['a string that looks like a number', '123'],
    ['a string that looks like a boolean', 'true'],
    ['an object', { theme: 'dark', nested: [1, 'two', null] }],
    ['an array', [1, 'two', { three: 3 }]],
    ['a number', 42],
    ['a boolean', false],
    ['a JSON null', null],
  ])('reads %s in a JSON column through a relation as it reads it directly', async (_label, stored) => {
    await withScratchArticle({ settings: JSON.stringify(stored) }, async (article) => {
      const direct = await db.selectFrom('users').select('settings').where('id', '=', article.user_id).executeTakeFirstOrThrow();
      const [viaRelation] = await db
        .selectFrom('articles')
        .select('articles.id')
        .withRelation('author', { table: 'users', foreignKey: 'id', localKey: 'user_id', one: true }, (q) =>
          q.select(['users.settings']),
        )
        .where('articles.id', '=', article.id)
        .execute();

      expect(direct.settings).toEqual(stored);
      expect(viaRelation!.author!.settings).toEqual(direct.settings);
      expect(typeof viaRelation!.author!.settings).toBe(typeof direct.settings);
    });
  });

  // SQLite stores timestamps as text; it has no special values.
  it.runIf(driver === 'pgsql').each(['infinity', '-infinity'])(
    'reads a timestamp of %s through a relation as it reads it directly',
    async (value) => {
      await withScratchArticle({ published_at: value }, async (article) => {
        const direct = await db
          .selectFrom('articles')
          .select('published_at')
          .where('id', '=', article.id)
          .executeTakeFirstOrThrow();
        const [viaRelation] = await db
          .selectFrom('users')
          .select('users.id')
          .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) => q.select(['articles.published_at']))
          .where('users.id', '=', article.user_id)
          .execute();

        expect(direct.published_at).toBe(value);
        expect(viaRelation!.articles).toEqual([{ published_at: value }]);
      });
    },
  );

  it.runIf(driver === 'pgsql')('reads a BC timestamp through a relation and directly without throwing', async () => {
    await withScratchArticle({ published_at: '0044-03-15 12:00:00+00 BC' }, async (article) => {
      const direct = await db
        .selectFrom('articles')
        .select('published_at')
        .where('id', '=', article.id)
        .executeTakeFirstOrThrow();
      const [viaRelation] = await db
        .selectFrom('users')
        .select('users.id')
        .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) => q.select(['articles.published_at']))
        .where('users.id', '=', article.user_id)
        .execute();

      expect(typeof direct.published_at).toBe('string');
      expect(viaRelation!.articles).toHaveLength(1);
    });
  });

  it('nests relations, with aliases and renamed columns', async () => {
    const [user] = await db
      .selectFrom('users')
      .select('users.name')
      .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) =>
        q
          .select(['articles.id', 'articles.title as headline'])
          .withRelation('by', { table: 'users', foreignKey: 'id', localKey: 'user_id', one: true }, (u) =>
            u.select(['users.id', 'users.is_admin as admin']),
          )
          .orderBy('articles.id'),
      )
      .where('users.name', '=', 'Ada')
      .execute();

    expect(user!.articles).toEqual([
      { id: expect.any(Number), headline: 'First', by: { id: expect.any(Number), admin: true } },
      { id: expect.any(Number), headline: 'Second', by: { id: expect.any(Number), admin: true } },
    ]);
    expectTypeOf(user!.articles).toEqualTypeOf<{ id: number; headline: string; by: { id: number; admin: boolean } | null }[]>();
  });

  // What marks a relation whose table columns Marmeon added compiles to nothing.
  it.each<[string, (q: any) => any, string]>([
    ['an alias', (q) => q.select(['articles.title as heading']), sqliteText('heading', `"articles"."title" as "heading"`)],
    [
      'an aggregate',
      (q) => q.select((eb: any) => eb.fn.countAll().as('total')).groupBy('articles.id'),
      sqliteText('total', `count(*) as "total"`, ' group by "articles"."id"'),
    ],
    ['a raw selection', (q) => q.select(sql`1`.as('one')), sqliteText('one', `1 as "one"`)],
    ['a name like isDone', (q) => q.select(['articles.title as isDone']), sqliteText('isDone', `"articles"."title" as "isDone"`)],
  ])('compiles a relation with %s to the statement it sends before the schema is loaded', async (_name, callback, onSqlite) => {
    const query = () =>
      (db as Kysely<any>)
        .selectFrom('users')
        .select('users.id')
        .withRelation('list', { table: 'articles', foreignKey: 'user_id' }, callback);
    const warm = query().compile().sql;
    const fresh = unfresh(connections);

    queries.length = 0;
    try {
      await query().execute();
    } finally {
      fresh();
    }

    expect(queries.map(({ sql: sent }) => sent)).toContain(warm);
    if (driver === 'sqlite') expect(warm).toBe(onSqlite);
  });

  it('spells out selectAll() in a relation as the columns of its table — on every driver', async () => {
    const [user] = await db
      .selectFrom('users')
      .select('users.name')
      .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) => q.selectAll().orderBy('articles.id'))
      .where('users.name', '=', 'Ada')
      .execute();

    expect(Object.keys(user!.articles[0]!).sort()).toEqual(['content', 'id', 'published_at', 'slug', 'title', 'user_id']);
  });

  // MySQL resolves a name in a nested query against the select list around it: a bare outer column there would be the row before's.
  describe('an outer column selected in a callback', () => {
    const owners: number[] = [];
    const relation = { table: 'articles', foreignKey: 'user_id' } as const;
    // The oldest title of the outer row's user, read through the outer column.
    const first = (eb: any, column: any = 'users.id') =>
      eb
        .selectFrom('articles as own')
        .whereRef('own.user_id', '=', column)
        .select((inner: any) => inner.fn.min('own.title').as('oldest'))
        .as('first');

    beforeAll(async () => {
      await sql`alter table users add column "na-#me" varchar(20)`.execute(db);
      for (const [name, is_admin, balance, born_on, titles] of [
        ['Own A', true, '12.50', '1990-01-01', ['a1', 'a2']],
        ['Own B', false, '3.10', '1991-01-01', ['b1']],
        ['Own C', true, '0.00', '1992-01-01', ['c1']],
      ] as const) {
        const email = `${name.replace(' ', '-')}@example.com`;
        const id = await insert('users', { name, email, is_admin, balance, born_on });

        owners.push(id);
        for (const title of titles) await insert('articles', { user_id: id, title });
        await sql`update users set "na-#me" = ${titles[0]} where id = ${id}`.execute(db);
      }
    });
    afterAll(async () => {
      await db.deleteFrom('articles').where('user_id', 'in', owners).execute();
      await db.deleteFrom('users').where('id', 'in', owners).execute();
      await sql`alter table users drop column "na-#me"`.execute(db);
    });

    const query = (callback: (q: any) => any, from: Kysely<any> = db as Kysely<any>) =>
      from
        .selectFrom('users')
        .select('users.id')
        .where('users.id', 'in', owners)
        .orderBy('users.id')
        .withRelation('articles', relation, callback);
    const load = async (callback: (q: any) => any, from?: Kysely<any>): Promise<unknown[]> =>
      (await query(callback, from).execute()).map((user: any) => user.articles);
    // What each user's list holds, `row` making one entry from a title and the place of its user.
    const lists = (row: (title: string, owner: number) => object) =>
      [['a1', 'a2'], ['b1'], ['c1']].map((titles, owner) => titles.map((title) => row(title, owner)));
    const oldest = ['a1', 'b1', 'c1'];
    const own = () => lists((title, i) => ({ title, owner: owners[i], first: oldest[i] }));
    const reading = (q: any) => q.select((eb: any) => ['articles.title', 'users.id as owner', first(eb)]).orderBy('articles.id');
    const siblings = (s: any) => s.select('articles.title').whereRef('articles.user_id', '=', 'users.id').orderBy('articles.id');
    const same = { table: 'articles', foreignKey: 'user_id', localKey: 'user_id' } as const;

    it('gives each row its own data where the callback selects an outer column and reads it again', async () => {
      expect(await load(reading)).toEqual(own());
    });

    it('gives a nested relation the rows of the outer row its condition names', async () => {
      const loaded = await load((q) =>
        q.select(['articles.title', 'users.id as owner']).withRelation('siblings', same, siblings).orderBy('articles.id'),
      );
      const titles = [['a1', 'a2'], ['b1'], ['c1']];

      expect(loaded).toEqual(
        lists((title, i) => ({ title, owner: owners[i], siblings: titles[i]!.map((sibling) => ({ title: sibling })) })),
      );
    });

    it('reads the outer row where the reader stands before the column', async () => {
      const loaded = await load((q) =>
        q.select((eb: any) => [first(eb), 'users.id as owner', 'articles.title']).orderBy('articles.id'),
      );

      expect(loaded).toEqual(own());
    });

    it('reads the outer row under distinct', async () => {
      const loaded = await load((q) =>
        q
          .distinct()
          .select((eb: any) => ['users.id as owner', 'articles.title', first(eb)])
          .orderBy('articles.title'),
      );

      expect(loaded).toEqual(own());
    });

    it('keeps the key of an outer column without an alias', async () => {
      const loaded = await load((q) =>
        q
          .select((eb: any) => [
            'articles.title',
            'users.name',
            eb
              .selectFrom('articles as own')
              .innerJoin('users as writer', 'writer.id', 'own.user_id')
              .whereRef('writer.name', '=', 'users.name')
              .select((inner: any) => inner.fn.min('own.title').as('oldest'))
              .as('first'),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(lists((title, i) => ({ title, name: ['Own A', 'Own B', 'Own C'][i], first: oldest[i] })));
    });

    it('reads a row two levels up', async () => {
      const loaded = await load((q) => q.select('articles.title').withRelation('siblings', same, reading).orderBy('articles.id'));
      const inner = own();

      expect(loaded).toEqual(lists((title, i) => ({ title, siblings: inner[i] })));
    });

    it.each([
      ['sql.ref()', sql.ref('users.id')],
      ['raw text', sql`users.id`],
      ['raw text in parentheses', sql`( users.id )`],
      ['raw text in double quotes', sql`"users"."id"`],
      ['raw text with a comment', sql`users.id /* owner */`],
      ['raw text with a line comment', sql`users.id -- owner`],
      ['a scalar subquery in raw text', sql`(select users.id)`],
      ['a scalar subquery of a column in parentheses', sql`(select (users.id))`],
      ['sql.id()', sql.id('users', 'id')],
    ])('reads the outer row where the column is written as %s', async (_label, column) => {
      const loaded = await load((q) =>
        q.select((eb: any) => ['articles.title', column.as('owner'), first(eb)]).orderBy('articles.id'),
      );

      expect(loaded).toEqual(own());
    });

    it('reads the row of an aliased outer table', async () => {
      const users = await (db as Kysely<any>)
        .selectFrom('users as u')
        .select('u.id')
        .where('u.id', 'in', owners)
        .orderBy('u.id')
        .withRelation('articles', relation, (q: any) =>
          q.select((eb: any) => ['articles.title', 'u.id as owner', first(eb, 'u.id')]).orderBy('articles.id'),
        )
        .execute();

      expect(users.map((user: any) => user.articles)).toEqual(own());
    });

    it('orders a relation by an outer column', async () => {
      const byColumn = await load((q) => q.select('articles.title').orderBy('users.name').orderBy('articles.id'));
      const byAlias = await load((q) =>
        q.select(['articles.title', 'users.id as owner']).orderBy('owner').orderBy('articles.id'),
      );

      const inParentheses = await load((q) =>
        q
          .select('articles.title')
          .orderBy((eb: any) => eb.parens(eb.ref('users.name')))
          .orderBy('articles.id'),
      );
      const besideText = await load((q) => q.select('articles.title').orderBy('users.name').orderBy(sql.raw('articles.id asc')));

      expect(inParentheses).toEqual(lists((title) => ({ title })));
      expect(besideText).toEqual(lists((title) => ({ title })));
      const byRaw = await load((q) =>
        q
          .select('articles.title')
          .orderBy(sql`"users"."name"`)
          .orderBy('articles.id'),
      );

      expect(byRaw).toEqual(lists((title) => ({ title })));
      expect(byColumn).toEqual(lists((title) => ({ title })));
      expect(byAlias).toEqual(lists((title, i) => ({ title, owner: owners[i] })));
    });

    it('keeps the types of a boolean and a decimal outer column it reads again', async () => {
      const loaded = await load((q) =>
        q
          .select((eb: any) => [
            'articles.title',
            'users.is_admin',
            'users.balance',
            eb
              .selectFrom('articles as own')
              .whereRef('own.user_id', '=', 'users.id')
              .where('users.is_admin', '=', true)
              .where('users.balance', '>', '1')
              .select((inner: any) => inner.fn.min('own.title').as('oldest'))
              .as('first'),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(
        lists((title, i) => ({
          title,
          is_admin: [true, false, true][i],
          balance: ['12.50', '3.10', '0.00'][i],
          first: ['a1', null, null][i],
        })),
      );
    });

    it('reads the outer row before the schema is loaded', async () => {
      const fresh = unfresh(connections);

      try {
        expect(await load(reading)).toEqual(own());
      } finally {
        fresh();
      }
    });

    it('reads the outer row through the CamelCasePlugin', async () => {
      const loaded = await load(
        (q) =>
          q
            .select((eb: any) => [
              'articles.title',
              'users.bornOn',
              eb
                .selectFrom('articles as own')
                .whereRef('own.userId', '=', 'users.id')
                .where('users.bornOn', '>', '1990-12-31')
                .select((inner: any) => inner.fn.min('own.title').as('oldest'))
                .as('first'),
            ])
            .orderBy('articles.id'),
        (db as Kysely<any>).withPlugin(new CamelCasePlugin()),
      );

      expect(loaded).toEqual(
        lists((title, i) => ({ title, bornOn: ['1990-01-01', '1991-01-01', '1992-01-01'][i], first: [null, 'b1', 'c1'][i] })),
      );
    });

    const withColumn = (column: (eb: any) => any) => (q: any) =>
      q.select((eb: any) => ['articles.title', column(eb), first(eb)]).orderBy('articles.id');

    it('reads the outer row where raw text ends in a comment without a line break', async () => {
      // On Postgres `#` is an operator.
      const column = driver === 'mysql' ? sql`users.id # owner` : sql`users.id -- owner`;

      expect(await load(withColumn(() => column.as('owner')))).toEqual(own());
    });

    it('reads the outer row where the column is a reference in parentheses', async () => {
      const loaded = await load(withColumn((eb) => eb.parens(eb.ref('users.id')).as('owner')));

      expect(loaded).toEqual(own());
    });

    const withoutFrom = (eb: any) => (db as Kysely<any>).selectNoFrom(eb.ref('users.id').as('x'));

    it.each([
      ['a select without a from', (eb: any) => withoutFrom(eb).as('owner')],
      ['a select without a from, with a limit', (eb: any) => withoutFrom(eb).limit(1).as('owner')],
      ['such a select in raw parentheses', (eb: any) => sql`(${withoutFrom(eb).limit(1)})`.as('owner')],
    ])('reads the outer row where the column is selected by %s', async (_label, column) => {
      expect(await load(withColumn(column))).toEqual(own());
    });

    it('reads the outer row where raw text quotes a name that holds a comment sign', async () => {
      const loaded = await load((q) =>
        q
          .select([
            'articles.title',
            sql`users."na-#me"`.as('owner'),
            sql`(select min(own.title) from articles as own where own.title = users."na-#me")`.as('first'),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(lists((title, i) => ({ title, owner: oldest[i], first: oldest[i] })));
    });

    it('reads the outer row where raw text names the column without its table', async () => {
      const loaded = await load((q) =>
        q
          .select([
            'articles.title',
            sql`name`.as('owner'),
            sql`(select min(own.title) from articles as own inner join users as writer on writer.id = own.user_id where writer.name = users.name)`.as(
              'first',
            ),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(lists((title, i) => ({ title, owner: ['Own A', 'Own B', 'Own C'][i], first: oldest[i] })));
    });

    it.runIf(driver === 'mysql')('reads the outer row where raw text names the column with its schema', async () => {
      const { rows } = await sql<{ name: string }>`select database() as name`.execute(db);
      const loaded = await load(withColumn(() => sql.id(rows[0]!.name, 'users', 'id').as('owner')));

      expect(loaded).toEqual(own());
    });

    it.each([
      ['raw text in a condition', (eb: any) => eb.selectFrom('articles as own').where(sql<boolean>`own.user_id = users.id`)],
      ['sql.id() in a condition', (eb: any) => eb.selectFrom('articles as own').where('own.user_id', '=', sql.id('users', 'id'))],
    ])('reads the outer row where a query names the column by %s', async (_label, from) => {
      const loaded = await load((q) =>
        q
          .select((eb: any) => [
            'articles.title',
            'users.id as owner',
            from(eb)
              .select((inner: any) => inner.fn.min('own.title').as('oldest'))
              .as('first'),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(own());
    });

    it.each([
      ['plain text', () => sql`(select min(own.title) from articles as own where own.user_id = users.id)`],
      ['sql.id()', () => sql`(select min(own.title) from articles as own where own.user_id = ${sql.id('users', 'id')})`],
    ])('reads the outer row where a raw query names the column by %s', async (_label, reader) => {
      const loaded = await load((q) =>
        q.select(['articles.title', 'users.id as owner', reader().as('first')]).orderBy('articles.id'),
      );

      expect(loaded).toEqual(own());
    });

    it('reads the outer row where a raw query names a column that is no plain word', async () => {
      const loaded = await load((q) =>
        q
          .select([
            'articles.title',
            'users.na-#me as owner',
            sql`(select min(own.title) from articles as own where own.title = users."na-#me")`.as('first'),
          ])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(lists((title, i) => ({ title, owner: oldest[i], first: oldest[i] })));
    });

    // SQLite takes `USERS` and `users` for one name.
    it.runIf(driver === 'mysql')('tells an own source from an outer one by the case of its name', async () => {
      const loaded = await load((q) =>
        q
          .select('articles.title')
          .withRelation('siblings', same, (s: any) => reading(s.innerJoin('users as USERS', 'USERS.id', 'articles.user_id')))
          .orderBy('articles.id'),
      );
      const inner = own();

      expect(loaded).toEqual(lists((title, i) => ({ title, siblings: inner[i] })));
    });

    it('keeps nested relations beside a query as rows', async () => {
      const loaded = await load((q) =>
        q
          .select((eb: any) => ['articles.title', first(eb)])
          .withRelation('siblings', same, siblings)
          .withRelation('by', { table: 'users', foreignKey: 'id', localKey: 'user_id', one: true }, (u: any) =>
            u.select('users.name'),
          )
          .orderBy('articles.id'),
      );
      const titles = [['a1', 'a2'], ['b1'], ['c1']];

      expect(loaded).toEqual(
        lists((title, i) => ({
          title,
          first: oldest[i],
          siblings: titles[i]!.map((sibling) => ({ title: sibling })),
          by: { name: ['Own A', 'Own B', 'Own C'][i] },
        })),
      );
    });

    // `coalesce()` changes what MySQL writes into JSON for bit and binary columns, so not every selection is wrapped.
    it('wraps a selection on MySQL only, and only where another selection may read it', () => {
      const wrapped = /coalesce\([`"]users[`"]\.[`"]id[`"]\)/;
      const compiled = (callback: (q: any) => any) => query(callback).compile().sql;

      if (driver === 'mysql') expect(compiled(reading)).toMatch(wrapped);
      else expect(compiled(reading)).not.toMatch(wrapped);
      expect(compiled((q) => q.select(['articles.title', 'users.id as owner']))).not.toMatch(wrapped);
      expect(
        compiled((q) =>
          q.select((eb: any) => [
            'articles.title',
            'users.id as owner',
            eb.selectFrom('users as other').select('other.name').limit(1).as('any'),
          ]),
        ),
      ).not.toMatch(wrapped);
    });

    const by = { table: 'users', foreignKey: 'id', localKey: 'user_id', one: true } as const;

    it.runIf(driver === 'mysql')('leaves own columns and own raw expressions beside two nested relations as written', () => {
      const { sql: compiled } = query((q) =>
        q
          .distinct()
          .select([
            'articles.title as name',
            'articles.user_id',
            sql`upper(articles.title)`.as('upper'),
            sql`title`.as('bare'),
            sql`articles.id /* own */`.as('number'),
          ])
          .withRelation('siblings', same, siblings)
          .withRelation('others', same, siblings),
      ).compile();

      expect(compiled).toContain(
        '`articles`.`title` as `name`, `articles`.`user_id`, upper(articles.title) as `upper`, title as `bare`, articles.id /* own */ as `number`, ',
      );
      // All three are the helper's, one per list.
      expect(compiled.match(/coalesce\(json_arrayagg/g)).toHaveLength(3);
      expect(compiled.match(/coalesce\(/g)).toHaveLength(3);
    });

    // Postgres compares no JSON, so it takes no `distinct` beside a relation.
    it.runIf(driver !== 'pgsql')('orders a distinct relation by its own columns beside a nested relation', async () => {
      const loaded = await load((q) =>
        q
          .distinct()
          .select(['articles.user_id', 'articles.title as name', sql`upper(articles.title)`.as('upper')])
          .withRelation('by', by, (u: any) => u.select('users.name'))
          .orderBy('articles.title')
          .orderBy(sql`upper(articles.title)`),
      );

      expect(loaded).toEqual(
        lists((title, i) => ({
          user_id: owners[i],
          name: title,
          upper: title.toUpperCase(),
          by: { name: ['Own A', 'Own B', 'Own C'][i] },
        })),
      );
    });

    it.runIf(driver === 'mysql')('keeps the order of an own enum selected under a name a nested relation has', async () => {
      await sql`alter table articles add column kind enum('z', 'a') not null default 'a'`.execute(db);

      try {
        await sql`update articles set kind = 'z' where title = 'a2'`.execute(db);
        const loaded = await (db as Kysely<any>)
          .selectFrom('users')
          .select('users.id')
          .where('users.id', 'in', owners)
          .orderBy('users.id')
          .withRelation('article', { ...relation, one: true }, (q: any) =>
            q
              .select(['articles.title', 'articles.kind as name'])
              .withRelation('by', by, (u: any) => u.select('users.name'))
              .orderBy('name')
              .orderBy('articles.id'),
          )
          .execute();

        expect(loaded.map((user: any) => user.article.title)).toEqual(['a2', 'b1', 'c1']);
      } finally {
        await sql`alter table articles drop column kind`.execute(db);
      }
    });

    // The column is added behind the migrations, so the metadata does not know it: it is the table's own all the same.
    it.runIf(driver === 'mysql').each([
      ['a list', false],
      ['a distinct list', true],
    ])(
      'keeps the order of %s by an own enum the metadata does not know (only MySQL has this order)',
      async (_label, distinct) => {
        await sql`alter table articles add column kind enum('z', 'a') not null default 'a'`.execute(db);

        try {
          await sql`update articles set kind = 'z' where title = 'a2'`.execute(db);
          const loaded = await load((q) =>
            (distinct ? q.distinct() : q)
              .select(['articles.title', 'articles.kind', sql`(select count(*) from articles as x where x.kind = 'z')`.as('n')])
              .orderBy('articles.kind')
              .orderBy('articles.title'),
          );

          expect(loaded.map((articles: any) => articles.map((article: any) => article.title))).toEqual([
            ['a2', 'a1'],
            ['b1'],
            ['c1'],
          ]);
        } finally {
          await sql`alter table articles drop column kind`.execute(db);
        }
      },
    );

    it.runIf(driver === 'mysql')('leaves an order by an own column named with its database as written', async () => {
      const { rows } = await sql<{ name: string }>`select database() as name`.execute(db);
      const column = `${rows[0]!.name}.articles.title`;
      const { sql: compiled } = query((q) => q.select('articles.title').orderBy(column)).compile();

      expect(compiled).not.toContain('coalesce(`');
    });

    it.runIf(driver === 'mysql')(
      'takes a name for an own one beside a source it cannot name (only MySQL has this order)',
      async () => {
        await sql`alter table articles add column kind enum('z', 'a') not null default 'a'`.execute(db);

        try {
          await sql`update articles set kind = 'z' where title = 'a2'`.execute(db);
          const loaded = await load((q) =>
            q
              .innerJoin(sql`articles as z`, (join: any) => join.onRef('z.id', '=', 'articles.id'))
              .distinct()
              .select(['articles.title', 'z.kind', sql`(select 1)`.as('one')])
              .orderBy('z.kind')
              .orderBy('articles.title'),
          );

          expect(loaded.map((articles: any) => articles.map((article: any) => article.title))).toEqual([
            ['a2', 'a1'],
            ['b1'],
            ['c1'],
          ]);
        } finally {
          await sql`alter table articles drop column kind`.execute(db);
        }
      },
    );

    const numbered = () =>
      (db as Kysely<any>).with('numbered', (with_: any) =>
        with_.selectFrom('articles').select(['articles.id as number', 'articles.title']),
      ) as any;

    it.runIf(driver === 'mysql')('leaves an own column named without its table, which a select around has too', () => {
      const { sql: compiled } = query((q) => q.select(['id', sql`(select 1)`.as('one')])).compile();

      expect(compiled).not.toContain('coalesce(`id`');
    });

    it.runIf(driver === 'mysql')('leaves an order item without a table that no own source is known to have', () => {
      const { sql: compiled } = query(
        (q) => q.innerJoin('numbered', 'numbered.number', 'articles.id').select('articles.title').orderBy('name'),
        numbered(),
      ).compile();

      expect(compiled).toContain('over(order by `name`)');
    });

    it.runIf(driver === 'mysql')('does not take the sources of a sibling relation for ones around', () => {
      const { sql: compiled } = query((q) => q.select('articles.title'))
        .withRelation('self', { table: 'users', foreignKey: 'id', localKey: 'id' }, (u: any) =>
          u.innerJoin('numbered', 'numbered.number', 'users.id').select(['users.id', 'title', sql`(select 1)`.as('one')]),
        )
        .compile();

      expect(compiled).not.toContain('coalesce(`title`');
    });

    // With `lower_case_table_names=1` the server takes `Z` and `z` for one table, and a sorted column must not become text.
    it.runIf(driver === 'mysql')('takes a table that differs from an own source in case for that source', () => {
      const { sql: compiled } = query((q) =>
        q
          .innerJoin('articles as Z', 'Z.id', 'articles.id')
          .select(['articles.title', 'z.kind as rank', sql`(select 1)`.as('one')])
          .orderBy(sql.ref('z.id')),
      ).compile();

      expect(compiled).toContain('over(order by `z`.`id`)');
      expect(compiled).toContain('`z`.`kind` as `rank`');
      expect(compiled).not.toContain('coalesce(`z`');
    });

    it('keeps an own column of a common table expression, named without it, under distinct', async () => {
      const loaded = await load(
        (q) =>
          q
            .innerJoin('numbered', 'numbered.number', 'articles.id')
            .distinct()
            .select(['articles.title', 'label as tag', sql`(select 1)`.as('one')])
            .orderBy('label'),
        (db as Kysely<any>).with('numbered', (with_: any) =>
          with_.selectFrom('articles').select(['articles.id as number', 'articles.title as label']),
        ) as any,
      );

      expect(loaded).toEqual(lists((title) => ({ title, tag: title, one: 1 })));
    });

    it('reads the outer row where the order of one row holds a query that reads it', async () => {
      const id = await insert('articles', { user_id: owners[1]!, title: 'b2' });

      try {
        // 1 beside the article's own user and 10 beside any other, so the row before would put `b2` first.
        const weight = (eb: any) =>
          eb
            .selectFrom('articles as own')
            .whereRef('own.user_id', '=', 'users.id')
            .select(sql`case when min(own.user_id) = articles.user_id then 1 else 10 end`.as('weight'));
        const loaded = await (db as Kysely<any>)
          .selectFrom('users')
          .select('users.id')
          .where('users.id', 'in', owners)
          .orderBy('users.id')
          .withRelation('article', { ...relation, one: true }, (q: any) =>
            q.select(['articles.title', 'users.id as owner']).orderBy((eb: any) => sql`${eb.ref('articles.id')} * ${weight(eb)}`),
          )
          .execute();

        expect(loaded.map((user: any) => user.article)).toEqual(oldest.map((title, i) => ({ title, owner: owners[i] })));
      } finally {
        await db.deleteFrom('articles').where('id', '=', id).execute();
      }
    });

    // SQLite and Postgres take no `having` without a group.
    it.runIf(driver === 'mysql')('keeps the rows where having() reads the outer column (only MySQL takes it)', async () => {
      const loaded = await load((q) =>
        q
          .select(['articles.title', 'articles.user_id', 'users.id as owner', sql`concat('u', users.id)`.as('tag')])
          .having(sql`users.id = articles.user_id`)
          .orderBy('articles.id'),
      );

      // The tag is not compared: read again beside a bare column it is the row before's, as `having()` keeps the column.
      expect(loaded.map((articles: any) => articles.map(({ title, owner }: any) => ({ title, owner })))).toEqual(
        lists((title, i) => ({ title, owner: owners[i] })),
      );
    });

    it.runIf(driver === 'mysql').each([
      ['an own column whose name holds it', sql<boolean>`articles.user_id > 0`],
      ['another own column', sql<boolean>`articles.id > 0`],
      ['a query of its own', sql<boolean>`(select 1) = 1`],
    ])('reads the outer row beside a having() of %s', async (_label, condition) => {
      const loaded = await load((q) =>
        q
          .select((eb: any) => ['articles.title', 'articles.id', 'articles.user_id', 'users.id as owner', first(eb)])
          .having(condition)
          .orderBy('articles.id'),
      );

      expect(
        loaded.map((articles: any) => articles.map(({ title, owner, first: read }: any) => ({ title, owner, first: read }))),
      ).toEqual(own());
    });

    it.runIf(driver === 'mysql').each([
      ['a reference', (eb: any) => eb('users.id', '=', eb.ref('articles.user_id'))],
      ['raw text with blanks', () => sql<boolean>`"users" . id = articles.user_id`],
      ['sql.ref()', () => sql<boolean>`${sql.ref('users.id')} = articles.user_id`],
      ['sql.id()', () => sql<boolean>`${sql.id('users', 'id')} = articles.user_id`],
    ])('leaves the column bare where having() names it by %s', (_label, condition) => {
      const { sql: compiled } = query((q) =>
        q.select((eb: any) => ['articles.title', 'users.id as owner', first(eb)]).having(condition),
      ).compile();

      expect(compiled).toContain('`users`.`id` as `owner`');
      expect(compiled).not.toContain('coalesce(`users`.`id`)');
    });

    it.runIf(driver === 'mysql')('takes no plain column of the order for a reader', () => {
      const { sql: compiled } = (db as Kysely<any>)
        .selectFrom('users')
        .select('users.id')
        .withRelation('article', { ...relation, one: true }, (q: any) =>
          q.select(['articles.title', 'users.balance']).orderBy('users.balance'),
        )
        .compile();

      expect(compiled).not.toContain('coalesce(`users`.`balance`)');
    });

    it('orders a distinct relation by the outer column it reads again', async () => {
      const loaded = await load((q) =>
        q
          .distinct()
          .select((eb: any) => [
            'articles.title',
            'users.name as writer',
            eb
              .selectFrom('users as other')
              .whereRef('other.name', '=', 'users.name')
              .select((inner: any) => inner.fn.countAll().as('count'))
              .as('named'),
          ])
          .orderBy('users.name')
          .orderBy('articles.title'),
      );

      expect(loaded).toEqual(lists((title, i) => ({ title, writer: ['Own A', 'Own B', 'Own C'][i], named: 1 })));
    });

    it('reads an outer column without its table beside a common table expression', async () => {
      const loaded = await load(
        (q) =>
          q
            .innerJoin('numbered', 'numbered.number', 'articles.id')
            .select(['articles.title', 'name as writer'])
            .withRelation('siblings', same, (n: any) =>
              siblings(n).innerJoin('users as other', 'other.id', 'articles.user_id').whereRef('other.name', '=', 'users.name'),
            )
            .orderBy('articles.id'),
        (db as Kysely<any>).with('numbered', (with_: any) => with_.selectFrom('articles').select('articles.id as number')) as any,
      );
      const titles = [['a1', 'a2'], ['b1'], ['c1']];

      expect(loaded).toEqual(
        lists((title, i) => ({
          title,
          writer: ['Own A', 'Own B', 'Own C'][i],
          siblings: titles[i]!.map((sibling) => ({ title: sibling })),
        })),
      );
    });

    it.each([
      ['a reference', () => 'users.id'],
      ['raw text', () => sql`users.id`],
    ])('groups by the outer column it reads again, written as %s', async (_label, column) => {
      const outer = column() as any;
      const loaded = await load((q) =>
        q
          .select((eb: any) => ['articles.title', typeof outer === 'string' ? `${outer} as owner` : outer.as('owner'), first(eb)])
          .groupBy(['articles.id', 'articles.title', outer])
          .orderBy('articles.id'),
      );

      expect(loaded).toEqual(own());
    });

    it.runIf(driver === 'mysql').each(['articles.title desc', 'users.name desc'])(
      'leaves an order by the raw text %s as written',
      (order) => {
        const { sql: compiled } = query((q) => q.select('articles.title').orderBy(sql.raw(order))).compile();

        expect(compiled).toContain(`order by ${order}`);
        expect(compiled).not.toContain('coalesce(articles');
        expect(compiled).not.toContain('coalesce(users');
      },
    );

    // On MySQL a query inside a group can read the row before, unless the groups are kept.
    describe('in a grouped callback', () => {
      const grouped = (q: any) => q.select('articles.title').groupBy('articles.id');
      const byKey = (eb: any) => eb.selectFrom('articles as same').whereRef('same.id', '=', 'articles.id');
      const again = (eb: any) => byKey(eb).select('same.title').as('again');
      // 2 for the title `a1`, 1 for every other one.
      const rank = (eb: any) => byKey(eb).select(sql`case when same.title = 'a1' then 2 else 1 end`.as('rank'));
      // Several rows per article, so the group has something to hold together.
      const joined = (q: any) => q.innerJoin('users as j', (on: any) => on.on('j.id', 'in', owners));
      const repeated = () => lists((title) => ({ title, again: title }));
      // Without an order the rows of a list come as the database likes.
      const sorted = (loaded: any[]) => loaded.map((rows) => rows.toSorted((a: any, b: any) => a.title.localeCompare(b.title)));

      it('gives a query the row it stands in', async () => {
        const loaded = await load((q) => grouped(q).select(again).orderBy('articles.id'));

        expect(loaded).toEqual(repeated());
      });

      it('gives a query the group it stands in where the column is no key', async () => {
        const loaded = await load((q) =>
          q
            .select((eb: any) => [
              'articles.title',
              eb
                .selectFrom('articles as same')
                .whereRef('same.title', '=', 'articles.title')
                .select((e: any) => e.fn.min('same.title').as('again'))
                .as('again'),
            ])
            .groupBy('articles.title')
            .orderBy('articles.title'),
        );

        expect(loaded).toEqual(repeated());
      });

      it('gives a query the row it stands in over a join of several rows, without an order', async () => {
        const loaded = await load((q) => grouped(joined(q)).select(again));

        expect(sorted(loaded)).toEqual(repeated());
      });

      it('gives a nested relation the rows of the row it stands in', async () => {
        const loaded = await load((q) =>
          grouped(joined(q)).withRelation('self', { table: 'articles', foreignKey: 'id', localKey: 'id' }, (s: any) =>
            s.select('articles.title'),
          ),
        );

        expect(sorted(loaded)).toEqual(lists((title) => ({ title, self: [{ title }] })));
      });

      it('keeps the rows its own having() lets pass beside a query', async () => {
        const loaded = await load((q) => grouped(q).select(again).having('articles.title', '!=', 'a1').orderBy('articles.id'));

        expect(loaded).toEqual(repeated().map((rows) => rows.filter((row: any) => row.title !== 'a1')));
      });

      it('gives a query only in having() the row it filters', async () => {
        const loaded = await load((q) =>
          grouped(q)
            .having((eb: any) => eb(rank(eb), '=', 2))
            .orderBy('articles.id'),
        );

        expect(loaded).toEqual([[{ title: 'a1' }], [], []]);
      });

      it('gives a query only in orderBy() the row it sorts', async () => {
        const id = await insert('articles', { user_id: owners[1]!, title: 'a1' });

        try {
          const loaded = await load((q) =>
            grouped(q)
              .orderBy((eb: any) => rank(eb), 'desc')
              .orderBy('articles.id'),
          );

          expect(loaded.map((rows: any) => rows.map((row: any) => row.title))).toEqual([['a1', 'a2'], ['a1', 'b1'], ['c1']]);
        } finally {
          await db.deleteFrom('articles').where('id', '=', id).execute();
        }
      });

      it('gives a query the row it stands in for a single row', async () => {
        const loaded = await (db as Kysely<any>)
          .selectFrom('users')
          .select('users.id')
          .where('users.id', 'in', owners)
          .orderBy('users.id')
          .withRelation('article', { ...relation, one: true }, (q: any) =>
            grouped(joined(q)).select(again).orderBy('articles.id', 'desc'),
          )
          .execute();

        expect(loaded.map((user: any) => user.article)).toEqual(['a2', 'b1', 'c1'].map((title) => ({ title, again: title })));
      });

      it.runIf(driver === 'mysql')(
        'adds a having() beside a having(), a query or raw SQL, none to an order by columns, and keeps its own in parentheses',
        () => {
          const compiled = (callback: (q: any) => any) => query(callback).compile().sql;

          expect(compiled((q) => grouped(q).orderBy('articles.id'))).not.toContain('having');
          // The direction is raw SQL to Kysely, in the order and in the position's window.
          expect(compiled((q) => grouped(q).orderBy('articles.id', 'desc'))).not.toContain('having');
          expect(compiled((q) => grouped(q).having('articles.id', '>', 0))).toMatch(
            /having \(`articles`\.`id` > \?\) and count\(\*\) >= 0/,
          );
          expect(compiled((q) => grouped(q).select(again))).toContain('group by `articles`.`id` having count(*) >= 0');
          expect(
            compiled((q) =>
              grouped(q)
                .select(again)
                .having((eb: any) => eb.or([eb('articles.id', '=', 1), eb('articles.id', '=', 2)])),
            ),
          ).toMatch(/having \(\(`articles`\.`id` = \? or `articles`\.`id` = \?\)\) and count\(\*\) >= 0/);
        },
      );

      const single = (callback: (q: any) => any) =>
        (db as Kysely<any>)
          .selectFrom('users')
          .select('users.id')
          .where('users.id', 'in', owners)
          .orderBy('users.id')
          .withRelation('article', { ...relation, one: true }, callback);
      const picked = async (callback: (q: any) => any) => (await single(callback).execute()).map((user: any) => user.article);

      it('keeps the rows its own having() lets pass without any query', async () => {
        const loaded = await load((q) => grouped(q).having('articles.title', '=', 'a2').orderBy('articles.id'));

        expect(loaded).toEqual([[{ title: 'a2' }], [], []]);
      });

      it('gives raw SQL the row it stands in', async () => {
        const key = sql`(select same.title from articles as same where same.id = articles.id)`;
        const loaded = await load((q) => grouped(q).select(key.as('again')).orderBy('articles.id'));

        expect(loaded).toEqual(repeated());
      });

      it('gives raw SQL only in having() the row it filters', async () => {
        const loaded = await load((q) =>
          grouped(q)
            .having(sql`(select count(*) from articles as same where same.id = articles.id and same.title = 'a1') = 1`)
            .orderBy('articles.id'),
        );

        expect(loaded).toEqual([[{ title: 'a1' }], [], []]);
      });

      it('reads raw SQL after the direction of an order item', async () => {
        const id = await insert('articles', { user_id: owners[1]!, title: 'a1' });
        const after = sql.raw(
          "desc, (select case when same.title = 'a1' then 2 else 1 end from articles as same where same.id = articles.id) desc, articles.id",
        );

        try {
          const loaded = await load((q) => grouped(q).orderBy('articles.user_id', after));

          expect(loaded.map((rows: any) => rows.map((row: any) => row.title))).toEqual([['a1', 'a2'], ['a1', 'b1'], ['c1']]);
        } finally {
          await db.deleteFrom('articles').where('id', '=', id).execute();
        }
      });

      const newest = ['a2', 'b1', 'c1'].map((title) => ({ title, again: title }));

      it.each([
        ['under distinct', (q: any) => q.distinct().orderBy('articles.title', 'desc'), newest],
        [
          'by the alias of a selection',
          (q: any) => q.select('articles.title as heading').orderBy('heading', 'desc'),
          newest.map((row) => ({ ...row, heading: row.title })),
        ],
        ['by an outer column first', (q: any) => q.orderBy('users.name').orderBy('articles.title', 'desc'), newest],
      ])('gives a single row ordered %s its own queries', async (_label, ordered, expected) => {
        expect(await picked((q) => ordered(grouped(joined(q)).select(again)))).toEqual(expected);
      });

      // MySQL takes no window in the order of a combined result.
      it.each([
        ['intersect', undefined, ['a2', 'b1', 'c1']],
        ['except', 'a2', ['a1', 'b1', 'c1']],
      ] as const)('orders a single row made of an %s()', async (operation, without, titles) => {
        const loaded = await picked((q) =>
          grouped(q)
            .select(again)
            [operation]((eb: any) => {
              const pairs = eb.selectFrom('articles').select(['articles.title', 'articles.title as again']);

              return without ? pairs.where('articles.title', '=', without) : pairs;
            })
            .orderBy('title', 'desc'),
        );

        expect(loaded).toEqual(titles.map((title) => ({ title, again: title })));
      });

      it.runIf(driver === 'mysql')(
        'ends the order of a single row in a window where a query is beside it, and that of no list',
        () => {
          const byQuery = (q: any) => grouped(q).orderBy((eb: any) => rank(eb));

          expect(single(byQuery).compile().sql).toMatch(/order by \(select .*, row_number\(\) over\(\) limit 1/);
          expect(query(byQuery).compile().sql).not.toContain('over()');
          expect(single((q) => grouped(q).orderBy('articles.id')).compile().sql).not.toContain('over()');
        },
      );
    });
  });

  describe('ordered', () => {
    // Four articles whose order by title is not the order they were written in.
    let grace: number;

    beforeAll(async () => {
      grace = await insert('users', { name: 'Grace', email: 'grace@example.com' });
      for (const title of ['delta', 'alpha', 'charlie', 'bravo']) await insert('articles', { user_id: grace, title });
    });
    afterAll(async () => {
      await db.deleteFrom('articles').where('user_id', '=', grace).execute();
      await db.deleteFrom('users').where('id', '=', grace).execute();
    });

    const titles = async (callback: (q: any) => any, one = false): Promise<unknown> => {
      const [user] = await db
        .selectFrom('users')
        .select('users.name')
        .withRelation('articles', { table: 'articles', foreignKey: 'user_id', one }, callback)
        .where('users.id', '=', grace)
        .execute();

      return user!.articles;
    };
    const pick = (rows: unknown) => (rows as { title: string }[]).map((row) => row.title);

    it.each([
      ['ascending', (q: any) => q.select(['articles.title']).orderBy('articles.title'), ['alpha', 'bravo', 'charlie', 'delta']],
      [
        'descending',
        (q: any) => q.select(['articles.title']).orderBy('articles.title', 'desc'),
        ['delta', 'charlie', 'bravo', 'alpha'],
      ],
      ['ascending with a limit', (q: any) => q.select(['articles.title']).orderBy('articles.title').limit(2), ['alpha', 'bravo']],
      [
        'descending with a limit',
        (q: any) => q.select(['articles.title']).orderBy('articles.title', 'desc').limit(3),
        ['delta', 'charlie', 'bravo'],
      ],
      [
        'by an order that is not selected',
        (q: any) => q.select(['articles.title']).orderBy('articles.id', 'desc'),
        ['bravo', 'charlie', 'alpha', 'delta'],
      ],
      [
        'by the alias of a selection',
        (q: any) => q.select(['articles.title as headline']).orderBy('headline', 'desc').limit(2),
        ['delta', 'charlie'],
      ],
    ])('keeps the order of the rows of a relation %s', async (_label, callback, expected) => {
      queries.length = 0;
      const rows = (await titles(callback)) as Record<string, string>[];

      expect(rows.map((row) => row.title ?? row.headline)).toEqual(expected);
      expect(queries).toHaveLength(1); // sorted by the connection, not by more statements
      expect(rows.every((row) => !JSON.stringify(row).includes('__marmeon'))).toBe(true);
    });

    it('keeps the order of a relation inside an ordered relation, and of the rows of a list that is not ordered at all', async () => {
      const [user] = await db
        .selectFrom('users')
        .select('users.name')
        .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) =>
          q
            .select(['articles.title'])
            .withRelation('same', { table: 'articles', foreignKey: 'user_id', localKey: 'user_id' }, (sibling) =>
              sibling.select(['articles.title']).orderBy('articles.title', 'desc').limit(2),
            )
            .orderBy('articles.title'),
        )
        .where('users.id', '=', grace)
        .execute();

      expect(user!.articles.map((article) => article.title)).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
      expect(user!.articles.map((article) => article.same.map((sibling) => sibling.title))).toEqual(
        Array(4).fill(['delta', 'charlie']),
      );
      const unordered = await titles((q) => q.select(['articles.title']));

      expect(pick(unordered).sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    });

    it('picks the first row of the order for a single row', async () => {
      expect(await titles((q) => q.select(['articles.title']).orderBy('articles.title', 'desc'), true)).toEqual({
        title: 'delta',
      });
    });

    it('refuses a union in an ordered relation on every driver, before the statement is sent', async () => {
      queries.length = 0;
      await expect(
        titles((q) =>
          q
            .select(['articles.title'])
            .union((eb: any) => eb.selectFrom('articles').select(['articles.title']))
            .orderBy('title'),
        ),
      ).rejects.toThrow(/in the callback would add rows of other owners/);
      expect(queries).toHaveLength(0);
    });

    it.runIf(driver === 'mysql')(
      'refuses an ordered relation made of an intersect or an except with D29, before the statement is sent',
      async () => {
        queries.length = 0;
        for (const operator of ['intersect', 'except'] as const) {
          await expect(
            titles((q: any) =>
              q
                .select(['articles.title'])
                [operator]((eb: any) => eb.selectFrom('articles').select(['articles.title']))
                .orderBy('title'),
            ),
          ).rejects.toThrow(
            /^\[marmeon:D29\] An ordered relation that loads a list and is made of an intersect or an except does not run on MySQL/,
          );
        }

        expect(queries).toHaveLength(0);
      },
    );

    it.each([
      ['ascending', (q: any) => q.select(['articles.title']).distinct().orderBy('articles.title'), ['a', 'b', 'c']],
      ['descending', (q: any) => q.select(['articles.title']).distinct().orderBy('articles.title', 'desc'), ['c', 'b', 'a']],
      ['with a limit', (q: any) => q.select(['articles.title']).distinct().orderBy('articles.title').limit(2), ['a', 'b']],
    ])('lists each value of a distinct, ordered relation once, %s', async (_label, callback, expected) => {
      const email = `distinct-${crypto.randomUUID()}@example.com`;
      const user = await insert('users', { name: 'Dupe', email });

      try {
        for (const title of ['b', 'a', 'b', 'c', 'a']) await insert('articles', { user_id: user, title });
        const [row] = await db
          .selectFrom('users')
          .select('users.name')
          .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, callback)
          .where('users.id', '=', user)
          .execute();

        expect(row!.articles.map((article) => article.title)).toEqual(expected);
      } finally {
        await db.deleteFrom('articles').where('user_id', '=', user).execute();
        await db.deleteFrom('users').where('id', '=', user).execute();
      }
    });

    // Only a relation the root select names is sorted by the connection; an ordered one anywhere else would come back unsorted.
    const ordered = (q: any) => q.select(['articles.title']).orderBy('articles.title');
    const relationOf = (q: any, callback: (q: any) => any) =>
      q.selectFrom('users').select('users.id').withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, callback);
    const inDerivedTable = (callback: (q: any) => any) =>
      (db as Kysely<any>).selectFrom(relationOf(db, callback).as('u')).selectAll();
    const inCte = (callback: (q: any) => any) =>
      (db as Kysely<any>)
        .with('u', () => relationOf(db, callback))
        .selectFrom('u')
        .selectAll();
    const inScalar = (callback: (q: any) => any) =>
      (db as Kysely<any>).selectFrom('users').select((eb: any) => relationOf(eb, callback).limit(1).as('one'));

    it.runIf(driver === 'mysql')(
      'refuses an ordered relation inside a derived table, a common table expression or a subquery with D29, before the statement is sent',
      async () => {
        for (const where of [inDerivedTable, inCte]) {
          queries.length = 0;
          await expect(where(ordered).execute()).rejects.toThrow(
            /^\[marmeon:D29\] An ordered relation that loads a list does not run on MySQL inside a derived table/,
          );
          expect(queries).toHaveLength(0);
        }

        await expect(inScalar(ordered).execute()).rejects.toThrow(/^\[marmeon:D29\]/);
      },
    );

    it.runIf(driver === 'mysql')(
      'refuses an ordered relation in a derived table next to a relation of the query itself, also through a plugin added to the connection',
      async () => {
        const added = (db as Kysely<any>).withPlugin({
          transformQuery: ({ node }) => node,
          transformResult: async ({ result }) => result,
        });
        const mixed = (target: Kysely<any>) =>
          target
            .selectFrom('users')
            .innerJoin(relationOf(db, ordered).as('u'), 'u.id', 'users.id')
            .select('users.id')
            .withRelation('mine', { table: 'articles', foreignKey: 'user_id', localKey: 'id' }, (q: any) =>
              q.select(['articles.title']).orderBy('articles.title'),
            );

        queries.length = 0;
        for (const target of [db as Kysely<any>, added])
          await expect(mixed(target).execute()).rejects.toThrow(/^\[marmeon:D29\]/);
        expect(queries).toHaveLength(0);
      },
    );

    it.runIf(driver === 'mysql')(
      'refuses an ordered relation inside the callback of another relation, and one in a later select of a union, with D29',
      async () => {
        const sub = relationOf(db, ordered);

        queries.length = 0;
        await expect(
          db
            .selectFrom('users')
            .select('users.id')
            .withRelation('mine', { table: 'articles', foreignKey: 'user_id', localKey: 'id' }, (q: any) =>
              q.innerJoin(sub.as('s'), 's.id', 'articles.user_id').select(['articles.title', 's.articles']),
            )
            .execute(),
        ).rejects.toThrow(/^\[marmeon:D29\] An ordered relation that loads a list does not run on MySQL inside a derived table/);
        const member = (target: any) =>
          target
            .selectFrom('users')
            .select('users.id')
            .withRelation('mine', { table: 'articles', foreignKey: 'user_id', localKey: 'id' }, ordered);

        await expect(member(db).union(member(db)).execute()).rejects.toThrow(/^\[marmeon:D29\]/);
        expect(queries).toHaveLength(0);
      },
    );

    it.runIf(driver === 'mysql')('knows the reserved name in capitals, as MySQL compares aliases without case', async () => {
      const shouting = (db as Kysely<any>).withPlugin(new CamelCasePlugin({ upperCase: true }));

      queries.length = 0;
      // A builder of the shouting connection is transformed already, its position written in capitals: as a derived table it is refused.
      await expect((db as Kysely<any>).selectFrom(relationOf(shouting, ordered).as('u')).selectAll().execute()).rejects.toThrow(
        /^\[marmeon:D29\]/,
      );
      expect(queries).toHaveLength(0);
      await expect(titles((q) => q.select(['articles.title as __MARMEON_POSITION']))).rejects.toThrow(TypeError);
      await expect(titles((q) => q.select(['articles.title as __MARMEON_POSITION']).orderBy('articles.id'))).rejects.toThrow(
        TypeError,
      );
    });

    it.runIf(driver === 'mysql')('says the name is reserved for a selection outside a relation', async () => {
      await expect((db as Kysely<any>).selectFrom('users').select('users.name as __marmeon_position').execute()).rejects.toThrow(
        /^\[marmeon:D29\] The name "__marmeon_position" is reserved on MySQL/,
      );
    });

    // A plugin added to the connection that hands on a copy of the node: the rows are still sorted by the shape of this plugin's own result.
    it('sorts an ordered relation through a plugin that replaces the node, and leaves no key in it', async () => {
      const copying = (db as Kysely<any>).withPlugin({
        transformQuery: ({ node }) => ({ ...node }),
        transformResult: async ({ result }) => result,
      });
      const [user] = await copying
        .selectFrom('users')
        .select('users.name')
        .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q: any) =>
          q.select(['articles.title']).orderBy('articles.title', 'desc').limit(3),
        )
        .where('users.id', '=', grace)
        .execute();

      expect(user!.articles).toEqual([{ title: 'delta' }, { title: 'charlie' }, { title: 'bravo' }]);
    });

    it.runIf(driver === 'mysql')(
      'refuses a node a plugin handed on with the relation selected twice, and sends nothing',
      async () => {
        const duplicating = (db as Kysely<any>).withPlugin({
          transformQuery: ({ node }) => {
            const select = node as SelectQueryNode;
            const relation = select.selections!.find(
              ({ selection }) => AliasNode.is(selection) && (selection.alias as IdentifierNode).name === 'articles',
            )!;
            const again = SelectionNode.create(
              AliasNode.create((relation.selection as AliasNode).node, IdentifierNode.create('dup')),
            );

            return { ...select, selections: [...select.selections!, again] };
          },
          transformResult: async ({ result }) => result,
        });

        queries.length = 0;
        await expect(
          duplicating
            .selectFrom('users')
            .select('users.name')
            .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, ordered)
            .where('users.id', '=', grace)
            .execute(),
        ).rejects.toThrow(/^\[marmeon:D29\]/);
        expect(queries).toHaveLength(0);
      },
    );

    // Postgres cannot compare JSON, so it cannot make a query with a relation distinct at all.
    it.runIf(driver !== 'pgsql')(
      'pages a distinct query with a relation: an ordered list relation is refused on MySQL, an unordered one is not',
      async () => {
        const page = (callback: (q: any) => any) =>
          paginate(
            db,
            (db as Kysely<any>)
              .selectFrom('users')
              .select('users.id')
              .distinct()
              .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, callback)
              .orderBy('users.id'),
            { page: 1, perPage: 2 },
          );

        expect((await page((q) => q.select(['articles.title']))).data.length).toBeGreaterThan(0);
        if (driver === 'mysql') await expect(page(ordered)).rejects.toThrow(/^\[marmeon:D29\]/);
        else expect((await page(ordered)).data.length).toBeGreaterThan(0); // SQLite
      },
    );

    it.runIf(driver === 'mysql')('lets a relation without an order stay where the root select does not name it', async () => {
      const rows = (await inDerivedTable((q) => q.select(['articles.title'])).execute()) as { id: number }[];

      expect(rows.length).toBeGreaterThan(0);
      expect((await inCte((q) => q.select(['articles.title'])).execute()).length).toBeGreaterThan(0);
    });

    it.runIf(driver === 'mysql')('refuses a column named __marmeon_position in a relation that loads one row, too', async () => {
      await expect(titles((q) => q.select(['articles.title as __marmeon_position']), true)).rejects.toThrow(TypeError);
    });

    it.runIf(driver === 'mysql')(
      'refuses a relation whose keys are an integer and a text column, and takes two of the same class',
      async () => {
        const sameKind = await db
          .selectFrom('users')
          .select('users.name')
          .withRelation('articles', { table: 'articles', foreignKey: 'user_id', localKey: 'id' }, (q) =>
            q.select(['articles.title']),
          )
          .where('users.id', '=', grace)
          .execute();

        expect(sameKind[0]!.articles).toHaveLength(4);
        queries.length = 0;
        await expect(
          db
            .selectFrom('users')
            .select('users.name')
            .withRelation('articles', { table: 'articles', foreignKey: 'user_id', localKey: 'email' }, (q) =>
              q.select(['articles.title']),
            )
            .execute(),
        ).rejects.toThrow(/^\[marmeon:D29\] withRelation\('articles'\) joins articles.user_id to users.email on MySQL/);
        expect(queries).toHaveLength(0);
      },
    );

    it.runIf(driver === 'mysql')('refuses a column named __marmeon_position in a relation on MySQL, ordered or not', async () => {
      await expect(titles((q) => q.select(['articles.title as __marmeon_position']).orderBy('articles.id'))).rejects.toThrow(
        TypeError,
      );
      await expect(titles((q) => q.select(['articles.title as __marmeon_position']))).rejects.toThrow(/__marmeon_position/);
    });
  });
});

// SQLite stores bytes as a blob and has no JSON form of them; the two servers write them into JSON, each in its own way.
describe.each(drivers.filter((driver) => driver !== 'sqlite'))('bytes in a relation on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const keys = [{ name: 'keys', migrations: new URL('./__fixtures__/migrations/mysql-keys/', import.meta.url) }];

    await new Migrator({ modules: keys, root: '/' } as unknown as Application, connections).migrate();
    db = connections.get<any>();
    await db
      .insertInto('ledger')
      .values({ body: 'base64:type15:AQL/', payload: new Uint8Array([1, 2, 255]) })
      .execute();
  });
  afterAll(() => close());

  const viaRelation = async (...columns: string[]) => {
    const [row] = await db
      .selectFrom('ledger')
      .select('ledger.id')
      .withRelation('same', { table: 'ledger', foreignKey: 'id' }, (q: any) => q.select(columns))
      .execute();

    return row!.same as Record<string, unknown>[];
  };

  it('arrive as Postgres writes them into JSON, `\\x` and hex — a relation hands out text, not bytes', async () => {
    const [direct] = await db.selectFrom('ledger').select('payload').execute();

    expect(new Uint8Array(direct!.payload)).toEqual(new Uint8Array([1, 2, 255]));
    expect(await viaRelation('ledger.payload')).toEqual([{ payload: '\\x0102ff' }]);
  });

  it('are told from text by the type of the column: a text column that holds the form of bytes keeps it', async () => {
    expect(await viaRelation('ledger.body')).toEqual([{ body: 'base64:type15:AQL/' }]);
  });
});

describe.runIf(drivers.includes('mysql' as never))('the keys a relation joins on MySQL', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  const queries: QueryEvent[] = [];

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('mysql', { managed: false }));
    db = connections.get<any>();
    // Tables no migration made (the connection is not managed: its schema is read from the server), with collations that compare loosely: case-insensitive, and PAD SPACE.
    const loosely = sql`default character set utf8mb4 collate utf8mb4_general_ci`;

    await db.schema
      .createTable('ci_owners')
      .addColumn('name', 'varchar(40)', (c) => c.primaryKey())
      .modifyEnd(loosely)
      .execute();
    await db.schema
      .createTable('ci_items')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('owner_name', 'varchar(40)')
      .addColumn('label', 'varchar(20)')
      .modifyEnd(loosely)
      .execute();
    await db
      .insertInto('ci_owners')
      .values([{ name: 'Ada' }, { name: 'a' }])
      .execute();
    await db
      .insertInto('ci_items')
      .values([
        { owner_name: 'ada', label: 'lower' },
        { owner_name: 'Ada', label: 'exact' },
        { owner_name: 'a ', label: 'padded' },
        { owner_name: 'a', label: 'plain' },
      ])
      .execute();
    connections.onQuery((query) => queries.push(query));
  });
  afterAll(() => close());

  it('compares text code point for code point: another owner’s rows are not attached by a collation that ignores case or trailing spaces', async () => {
    // The danger is real: the plain join pairs 'Ada' with 'ada' and 'a' with 'a ', four pairs where two are the same text.
    const loose = await sql<{
      n: number;
    }>`select count(*) as n from ci_owners o join ci_items i on i.owner_name = o.name`.execute(db);

    expect(Number(loose.rows[0]!.n)).toBe(4);
    const owners = await db
      .selectFrom('ci_owners')
      .select('ci_owners.name')
      .withRelation('items', { table: 'ci_items', foreignKey: 'owner_name', localKey: 'name' }, (q: any) =>
        q.select(['ci_items.label']).orderBy('ci_items.label'),
      )
      .orderBy('ci_owners.name')
      .execute();

    expect(owners).toEqual([
      { name: 'a', items: [{ label: 'plain' }] },
      { name: 'Ada', items: [{ label: 'exact' }] },
    ]);
  });

  it('compares text of another character set by what it says: latin1 and utf8mb4 columns with the same word match', async () => {
    await db.schema
      .createTable('utf_owners')
      .addColumn('word', 'varchar(40)', (c) => c.primaryKey())
      .execute();
    await db.schema
      .createTable('latin_items')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('word', 'varchar(40)')
      .modifyEnd(sql`default character set latin1 collate latin1_bin`)
      .execute();
    await db.insertInto('utf_owners').values({ word: 'caf\u00e9' }).execute();
    await db.insertInto('latin_items').values({ word: 'caf\u00e9' }).execute();
    const [owner] = await db
      .selectFrom('utf_owners')
      .select('utf_owners.word')
      .withRelation('items', { table: 'latin_items', foreignKey: 'word', localKey: 'word' }, (q: any) =>
        q.select(['latin_items.id']),
      )
      .execute();

    expect(owner!.items).toHaveLength(1);
  });

  it('joins text keys of two collations of one character set, which a plain = refuses to compare, and still attaches only the same text', async () => {
    // A foreign key needs one collation on both sides: it is made in the owners' one, and the column then changed, as a raw migration may.
    await db.schema
      .createTable('uni_items')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('owner_name', 'varchar(40)')
      .addForeignKeyConstraint('uni_items_owner_name_fkey', ['owner_name'], 'ci_owners', ['name'])
      .modifyEnd(sql`default character set utf8mb4 collate utf8mb4_general_ci`)
      .execute();
    await db.connection().execute(async (connection) => {
      await sql`set foreign_key_checks = 0`.execute(connection);
      try {
        await sql`alter table uni_items modify owner_name varchar(40) collate utf8mb4_unicode_ci`.execute(connection);
      } finally {
        await sql`set foreign_key_checks = 1`.execute(connection);
      }
    });
    await db
      .insertInto('uni_items')
      .values([{ owner_name: 'Ada' }])
      .execute();
    await db.connection().execute(async (connection) => {
      // Rows the foreign key would refuse: 'ada' and 'a ' are no owner's name, code point for code point.
      await sql`set foreign_key_checks = 0`.execute(connection);
      try {
        await sql`insert into uni_items (owner_name) values ('ada'), ('a ')`.execute(connection);
      } finally {
        await sql`set foreign_key_checks = 1`.execute(connection);
      }
    });
    // MySQL itself refuses the plain comparison of the two columns.
    await expect(sql`select count(*) from ci_owners o join uni_items i on i.owner_name = o.name`.execute(db)).rejects.toThrow(
      /Illegal mix of collations/,
    );
    const owners = await (db.selectFrom('ci_owners').select('ci_owners.name') as any)
      .withRelation('items', { table: 'uni_items', foreignKey: 'owner_name', localKey: 'name' }, (q: any) =>
        q.select(['uni_items.owner_name']),
      )
      .withCount('uni_items', { as: 'count' })
      .orderBy('ci_owners.name')
      .execute();

    expect(owners).toEqual([
      { name: 'a', items: [], count: 0 },
      { name: 'Ada', items: [{ owner_name: 'Ada' }], count: 1 },
    ]);
    expect(await (db.selectFrom('ci_owners').select('ci_owners.name') as any).whereHas('uni_items').execute()).toEqual([
      { name: 'Ada' },
    ]);
  });

  it('keeps an index on either key in the binary collation every Marmeon table has, the pivot’s and the related table’s', async () => {
    const binary = sql`default character set utf8mb4 collate utf8mb4_0900_bin`;

    await db.schema
      .createTable('bin_owners')
      .addColumn('name', 'varchar(40)', (c) => c.primaryKey())
      .modifyEnd(binary)
      .execute();
    await db.schema
      .createTable('bin_items')
      .addColumn('id', 'bigint', (c) => c.primaryKey().autoIncrement())
      .addColumn('owner_name', 'varchar(40)')
      .modifyEnd(binary)
      .execute();
    await db.schema.createIndex('bin_items_owner_name').on('bin_items').column('owner_name').execute();
    await db.schema
      .createTable('bin_tags')
      .addColumn('id', 'varchar(40)', (c) => c.primaryKey())
      .modifyEnd(binary)
      .execute();
    await db.schema
      .createTable('bin_owner_tag')
      .addColumn('owner_name', 'varchar(40)', (c) => c.notNull())
      .addColumn('tag_id', 'varchar(40)', (c) => c.notNull())
      .addPrimaryKeyConstraint('bin_owner_tag_pkey', ['owner_name', 'tag_id'])
      .addForeignKeyConstraint('bin_owner_tag_owner_fkey', ['owner_name'], 'bin_owners', ['name'])
      .addForeignKeyConstraint('bin_owner_tag_tag_fkey', ['tag_id'], 'bin_tags', ['id'])
      .modifyEnd(binary)
      .execute();
    const many = await db
      .selectFrom('bin_owners')
      .select('bin_owners.name')
      .withRelation('items', { table: 'bin_items', foreignKey: 'owner_name', localKey: 'name' }, (q: any) =>
        q.select(['bin_items.id']),
      )
      .explain('traditional');

    expect(many.find((row: any) => row.table === 'bin_items')).toMatchObject({ type: 'ref', key: 'bin_items_owner_name' });
    // A belongsToMany: the pivot is found by the owner's key (a prefix of its primary key), the related row by its primary key. With rows
    // and statistics, so the plan is the one a real table gets (an empty table is read whole, whatever the condition).
    await db
      .insertInto('bin_owners')
      .values([{ name: 'Ada' }, { name: 'Grace' }])
      .execute();
    await db
      .insertInto('bin_tags')
      .values(Array.from({ length: 300 }, (_, i) => ({ id: `tag-${i}` })))
      .execute();
    await db
      .insertInto('bin_owner_tag')
      .values([
        { owner_name: 'Ada', tag_id: 'tag-1' },
        { owner_name: 'Grace', tag_id: 'tag-2' },
      ])
      .execute();
    await sql`analyze table bin_owners, bin_tags, bin_owner_tag`.execute(db);
    const tagged = await (db.selectFrom('bin_owners').select('bin_owners.name') as any).with('bin_tags').explain('traditional');

    expect(tagged.find((row: any) => row.table === 'bin_owner_tag')).toMatchObject({ type: 'ref', key: 'PRIMARY' });
    expect(tagged.find((row: any) => row.table === 'bin_tags')).toMatchObject({ type: 'eq_ref', key: 'PRIMARY' });
  });

  it('joins a pivot to the related table across two collations of one character set, attaching only the same text', async () => {
    await db.schema
      .createTable('uni_tags')
      .addColumn('id', 'varchar(40)', (c) => c.primaryKey())
      .modifyEnd(sql`default character set utf8mb4 collate utf8mb4_general_ci`)
      .execute();
    await db.schema
      .createTable('uni_owner_tag')
      .addColumn('owner_name', 'varchar(40)', (c) => c.notNull())
      .addColumn('tag_id', 'varchar(40)', (c) => c.notNull())
      .addPrimaryKeyConstraint('uni_owner_tag_pkey', ['owner_name', 'tag_id'])
      .addForeignKeyConstraint('uni_owner_tag_owner_fkey', ['owner_name'], 'ci_owners', ['name'])
      .addForeignKeyConstraint('uni_owner_tag_tag_fkey', ['tag_id'], 'uni_tags', ['id'])
      .modifyEnd(sql`default character set utf8mb4 collate utf8mb4_general_ci`)
      .execute();
    await db
      .insertInto('uni_tags')
      .values([{ id: 'Red' }])
      .execute();
    await db.connection().execute(async (connection) => {
      // The related table's key changed to another collation, as a raw migration may, and a pivot row the foreign key would refuse: 'red' is no tag's id, code point for code point.
      await sql`set foreign_key_checks = 0`.execute(connection);
      try {
        await sql`alter table uni_tags modify id varchar(40) collate utf8mb4_unicode_ci`.execute(connection);
        await sql`insert into uni_owner_tag (owner_name, tag_id) values ('Ada', 'Red'), ('a', 'red')`.execute(connection);
      } finally {
        await sql`set foreign_key_checks = 1`.execute(connection);
      }
    });
    await expect(sql`select count(*) from uni_owner_tag p join uni_tags t on t.id = p.tag_id`.execute(db)).rejects.toThrow(
      /Illegal mix of collations/,
    );
    const owners = await (db.selectFrom('ci_owners').select('ci_owners.name') as any)
      .with('uni_tags')
      .withCount('uni_tags', { as: 'count' })
      .orderBy('ci_owners.name')
      .execute();

    expect(owners.map((owner: any) => [owner.name, owner.uni_tags.map((tag: any) => tag.id), owner.count])).toEqual([
      ['a', [], 0],
      ['Ada', ['Red'], 1],
    ]);
  });

  it('orders by a selection’s alias written in another letter case, as MySQL finds it', async () => {
    // A later id with a label that sorts first: an order by the column id would put it first, an order by the label last.
    await db.insertInto('ci_items').values({ owner_name: 'Ada', label: 'aaa' }).execute();
    const ada = () => db.selectFrom('ci_owners').select('ci_owners.name').where('ci_owners.name', '=', 'Ada');
    const relation = { table: 'ci_items', foreignKey: 'owner_name', localKey: 'name' };
    const [headline] = await ada()
      .withRelation('items', relation, (q: any) => q.select(['ci_items.label as headline']).orderBy('HEADLINE', 'desc'))
      .execute();

    // No column of the table itself is selected, so the relation loads its columns too (the rule of the result type); the alias decides the order.
    expect((headline!.items as { headline: string }[]).map((row) => row.headline)).toEqual(['exact', 'aaa']);
    // The alias in another case than a column's name: MySQL's own order takes the alias, and so must the window.
    const [shadowing] = await ada()
      .withRelation('items', relation, (q: any) =>
        q.select(['ci_items.owner_name', 'ci_items.label as ID']).orderBy('id', 'desc'),
      )
      .execute();

    expect(shadowing!.items).toEqual([
      { owner_name: 'Ada', ID: 'exact' },
      { owner_name: 'Ada', ID: 'aaa' },
    ]);
    await db.deleteFrom('ci_items').where('label', '=', 'aaa').execute();
  });

  it('refuses an order by a name two selections’ aliases share up to letter case, before anything is sent', async () => {
    queries.length = 0;
    await expect(
      db
        .selectFrom('ci_owners')
        .select('ci_owners.name')
        .withRelation('items', { table: 'ci_items', foreignKey: 'owner_name', localKey: 'name' }, (q: any) =>
          q.select(['ci_items.label as Headline', 'ci_items.id as headline']).orderBy('headline'),
        )
        .execute(),
    ).rejects.toThrow(/^An ordered relation orders by "headline", and on MySQL that names more than one of its selections/);
    expect(queries).toHaveLength(0);
  });

  it('refuses a key that is a JSON column, whose class Marmeon cannot tell', async () => {
    queries.length = 0;
    await expect(
      db
        .selectFrom('ci_owners')
        .select('ci_owners.name')
        .withRelation('items', { table: 'ci_items', foreignKey: 'id', localKey: 'name' }, (q: any) =>
          q.select(['ci_items.label']),
        )
        .execute(),
    ).rejects.toThrow(/^\[marmeon:D29\] withRelation\('items'\) joins ci_items.id to ci_owners.name on MySQL/);
    expect(queries).toHaveLength(0);
  });
});

// The order of a single row is sorted above the aggregate once the groups are kept. On a key without an index the server does so; the
// rows are in tables no migration made.
describe.runIf(drivers.includes('mysql' as never))('a grouped single row over a key without an index on MySQL', () => {
  let close: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    const fresh = await freshConnections('mysql', { managed: false });

    close = fresh.close;
    db = fresh.connections.get<any>();
    await sql`create table loose_owners (id bigint primary key, name varchar(20))`.execute(db);
    await sql`create table loose_children (id bigint primary key, owner_id bigint not null, n int, title varchar(20))`.execute(
      db,
    );
    await sql`insert into loose_owners values (1, 'u1'), (2, 'u2'), (3, 'u3'), (4, 'u4')`.execute(db);
    await sql`insert into loose_children values (1, 1, 5, 'a'), (2, 1, null, 'b'), (3, 2, 7, 'a'), (4, 3, 5, 'c'), (5, 3, 8, 'a'), (6, 2, 7, 'b'), (7, 1, 9, 'c'), (8, 2, 1, 'a')`.execute(
      db,
    );
    await sql`analyze table loose_owners, loose_children`.execute(db);
  });
  afterAll(() => close());

  const own = async (callback: (q: any) => any) => {
    const owners = await db
      .selectFrom('loose_owners')
      .select('loose_owners.id')
      .orderBy('loose_owners.id')
      .withRelation('child', { table: 'loose_children', foreignKey: 'owner_id', localKey: 'id', one: true }, (q: any) =>
        callback(q.select(['loose_children.id', 'loose_children.title']).groupBy('loose_children.id'))
          .orderBy('loose_children.n', 'desc')
          .orderBy('loose_children.id'),
      )
      .execute();

    return owners.map((owner: any) => owner.child);
  };
  // The child of the highest `n` of each owner; the last one has none.
  const highest = (extra: (id: number, title: string) => object) => [
    ...(
      [
        [7, 'c'],
        [3, 'a'],
        [5, 'a'],
      ] as const
    ).map(([id, title]) => ({ id, title, ...extra(id, title) })),
    null,
  ];

  it('gives the row it picks its own query', async () => {
    const loaded = await own((q) =>
      q.select((eb: any) =>
        eb.selectFrom('loose_children as same').whereRef('same.id', '=', 'loose_children.id').select('same.title').as('again'),
      ),
    );

    expect(loaded).toEqual(highest((_id, title) => ({ again: title })));
  });

  it('gives the row it picks its own nested relation', async () => {
    const loaded = await own((q) =>
      q.withRelation('self', { table: 'loose_children', foreignKey: 'id', localKey: 'id' }, (s: any) =>
        s.select('loose_children.id'),
      ),
    );

    expect(loaded).toEqual(highest((id) => ({ self: [{ id }] })));
  });
});

describe('the positions of ordered relations on MySQL, at the plugin', () => {
  const position = () =>
    SelectionNode.create(
      AliasNode.create(
        AggregateFunctionNode.cloneWithOver(AggregateFunctionNode.create('row_number'), OverNode.create()),
        IdentifierNode.create('__marmeon_position'),
      ),
    );
  const select = (selections: SelectionNode[]) =>
    SelectQueryNode.cloneWithSelections(SelectQueryNode.createFrom([TableNode.create('t')]), selections);

  it('refuses a node that carries one while the schema is not loaded, so no position reaches the connection that this plugin did not make for the query', () => {
    const plugin = new RelationsPlugin('mysql', new SchemaMetadata('mysql'));
    const queryId = { queryId: 'q' } as QueryId;
    // The sequence the race needs: a cold compile of the outer query, a sibling's compile on the same id, the recheck of the outer node.
    const outer = select([position()]);

    expect(() => plugin.transformQuery({ node: outer, queryId })).toThrow(/^\[marmeon:D29\]/);
    expect(() => plugin.recheck(outer, queryId)).toThrow(/^\[marmeon:D29\]/);
    expect(plugin.transformQuery({ node: select([]), queryId })).toBeDefined();
  });
});

describe('a relation callback that names the reserved column, before the schema is loaded', () => {
  const callback = (q: any) => q.select('articles.title as __marmeon_position');
  const plugin = () => new RelationsPlugin('mysql', new SchemaMetadata('mysql'));
  const queryId = { queryId: 'cold' } as QueryId;
  const root = (selections: unknown[], where?: unknown) => {
    const select = SelectQueryNode.cloneWithSelections(
      SelectQueryNode.createFrom([TableNode.create('users')]),
      selections.map((selection) => SelectionNode.create(selection as never)),
    );

    return where ? QueryNode.cloneWithWhere(select, where as never) : select;
  };

  // The verdict of a relation's own selection of that name comes where the relation is resolved (warm): a TypeError for with(), and none for a count or a
  // condition, whose selections are replaced. The scan before the schema is loaded must not refuse earlier, or cold and warm would differ.
  it.each([
    ['with()', () => root([relationSelection({ kind: 'with', name: 'articles' }, 'articles', callback).toOperationNode()])],
    [
      'withCount()',
      () => root([relationSelection({ kind: 'with', name: 'articles', use: 'count' }, 'n', callback).toOperationNode()]),
    ],
    [
      'whereHas()',
      () => root([], relationCondition({ kind: 'with', name: 'articles', use: 'exists' }, callback).toOperationNode()),
    ],
  ])('does not refuse %s on its own', (_label, node) => {
    expect(() => plugin().transformQuery({ node: node() as never, queryId })).not.toThrow();
  });
});

describe('the key columns of a relation on MySQL', () => {
  const kinds = (entries: Record<string, Record<string, string>>) =>
    new Map(Object.entries(entries).map(([table, columns]) => [table, new Map(Object.entries(columns))]));
  const pivot = {
    kind: 'belongsToMany',
    table: 'tags',
    pivot: 'owner_tag',
    foreignKey: 'owner_id',
    relatedKey: 'tag_id',
    localKey: 'id',
    targetKey: 'id',
  } as never;
  const outer = { table: 'owners', ref: 'owners' } as never;
  const metadata = (owner_id: string, ownerIdType: string, extra: Record<string, Record<string, string>> = {}) =>
    ({
      kinds: kinds({ owners: { id: 'integer' }, tags: { id: 'integer' }, owner_tag: { owner_id, tag_id: 'integer' }, ...extra }),
      types: kinds({ owner_tag: { owner_id: ownerIdType } }),
    }) as never;

  it('refuses a belongsToMany whose pivot key is text against an integer key of the owner', () => {
    expect(() => joinKeys(pivot, outer, metadata('other', 'varchar(20)'), "with('tags')")).toThrow(
      /^\[marmeon:D29\] with\('tags'\) joins owner_tag.owner_id to owners.id on MySQL/,
    );
  });

  it('refuses a key whose kind is not known, or has no class (json)', () => {
    expect(() =>
      joinKeys(
        pivot,
        outer,
        {
          kinds: kinds({ owners: { id: 'integer' }, tags: { id: 'integer' }, owner_tag: { tag_id: 'integer' } }),
          types: kinds({}),
        } as never,
        "with('tags')",
      ),
    ).toThrow(/D29/);
    expect(() => joinKeys(pivot, outer, metadata('json', 'json'), "with('tags')")).toThrow(/D29/);
    expect(() => joinKeys(pivot, outer, metadata('other', 'time'), "with('tags')")).toThrow(/D29/);
  });

  it('takes an integer for a boolean (a tinyint), two texts as text to compare exactly, and tells for each pair', () => {
    expect(joinKeys(pivot, outer, metadata('boolean', 'tinyint(1)'), "with('tags')")).toEqual([false, false]);
    const texts = {
      kinds: kinds({ owners: { id: 'other' }, tags: { id: 'other' }, owner_tag: { owner_id: 'other', tag_id: 'other' } }),
      types: kinds({
        owners: { id: 'varchar(9)' },
        tags: { id: 'char(36)' },
        owner_tag: { owner_id: 'varchar(9)', tag_id: 'char(36)' },
      }),
    } as never;

    expect(joinKeys(pivot, outer, texts, "with('tags')")).toEqual([true, true]);
  });
});

describe('the relations of a query', () => {
  it('are loaded through the query builder only — the package exports no functions that build them', async () => {
    expect(Object.keys(await import('./index.ts'))).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(hasMany|hasOne|belongsTo)$/)]),
    );
  });
});

describe('what the relation guards read of raw SQL, offline on every driver', () => {
  const words = (text: string) => text.split(/[^\p{L}\p{N}_$]+/u);
  const operand = (text: ReturnType<typeof sql>) =>
    expressionBuilder<any, any>()
      .selectFrom('t')
      .select('a')
      .intersect(text as never)
      .toOperationNode() as SelectQueryNode;

  it.each([
    ['sqlite', '--c', '?'],
    ['pgsql', '--c', '$1'],
    ['mysql', '# c', '?'],
  ] as const)(
    'reads the text the %s compiler sends: the line break after a comment and the placeholder',
    (driver, comment, placeholder) => {
      const node =
        sql`${sql.raw(`(select 1 as two) as w cross join ${comment}`)}users cross join (select ${1} as one)`.toOperationNode();
      const text = textOf(node, driver);

      expect(words(text)).toContain('users');
      expect(text).toContain(placeholder);
    },
  );

  it('reads a bound value as a space in the glued part, so it does not join the words around it', () => {
    const text = textOf(sql`select u${1}sers`.toOperationNode(), 'sqlite');

    // The compiled part is `select u?sers`; the glued part after it must not spell the word.
    expect(words(text)).not.toContain('users');
    expect(words(text)).toContain('u');
  });

  it('reads an identifier by its name as well, so a quote in it is not doubled away', () => {
    expect(textOf(sql`select 1 as ${sql.id('a"b')}`.toOperationNode(), 'pgsql')).toContain('a"b');
  });

  it.each([
    ['a bound value glued to it on Postgres', sql`select a from t where id = ${7}union select a from t`, 'pgsql'],
    ['a number glued to it', sql`select a from t where id = 0union select a from t`, 'sqlite'],
    ['a dollar-quote end before it on Postgres', sql`select a from t where a = $$x$$union select a from t`, 'pgsql'],
    ['a tagged dollar-quote end before it on Postgres', sql`select a from t where a = $q$x$q$union select a from t`, 'pgsql'],
    ['a line comment before it', sql`select a from t ${sql.raw('--c')}union select a from t`, 'sqlite'],
  ] as const)('finds a union behind %s', (_, text, driver) => {
    expect(unionsOf(operand(text), driver)).toEqual(['union']);
  });

  it('does not take a longer word for a union', () => {
    for (const driver of ['sqlite', 'pgsql', 'mysql'] as const)
      expect(unionsOf(operand(sql`select a from t where a = reunion or a = union_x or a = ${1}`), driver)).toEqual([]);
  });
});
