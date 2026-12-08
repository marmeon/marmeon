import type { ModuleDefinition } from '@marmeon/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appOf, drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import './__fixtures__/relations.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { Connections, Migrator } from './index.ts';
import { RelationsPlugin } from './relations.ts';
import { SchemaResolver } from './schema-resolver.ts';
import { expressionBuilder, sql, type Kysely } from 'kysely';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'blog', migrations: fixtures('relations') },
];
const app = appOf(modules, workspaceTempDir('marmeon-shadowing-app-'));

describe.each(drivers)('a relation callback that joins the table it is loaded for on %s', (driver) => {
  let connections: Connections;
  let drop: () => Promise<void>;
  let db: Kysely<FixtureTables>;

  beforeAll(async () => {
    let options;

    ({ options, drop } = await freshDatabase(driver));
    connections = new Connections({
      connections: { default: options },
      root: app.root,
      logger: silent,
      app,
    });
    await new Migrator(app, connections).migrate();
    db = connections.get<FixtureTables>();
    // MySQL has no RETURNING: the rows are read after they are written.
    await db
      .insertInto('users')
      .values([
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Alan', email: 'alan@example.com' },
      ])
      .execute();
    const ada = await db.selectFrom('users').select('id').where('name', '=', 'Ada').executeTakeFirstOrThrow();

    await db
      .insertInto('posts')
      .values([
        { author_id: ada.id, title: 'First' },
        { author_id: ada.id, title: 'Second' },
      ])
      .execute();
    await db.insertInto('categories').values({ name: 'root' }).execute();
    const root = await db.selectFrom('categories').select('id').where('name', '=', 'root').executeTakeFirstOrThrow();

    await db
      .insertInto('categories')
      .values([
        { name: 'a', parent_id: root.id },
        { name: 'b', parent_id: root.id },
      ])
      .execute();
  });
  afterAll(async () => {
    await connections.destroy();
    await drop();
  });

  it('refuses a join type it does not know in a callback built by hand, before the relation is resolved', async () => {
    await db.selectFrom('users').select('id').execute(); // loads the schema
    const node = (db.withoutPlugins() as any)
      .selectFrom('users')
      .select('name')
      .with('authored_posts', (q: any) => q.innerJoin('categories', 'categories.id', 'posts.id').select('posts.title'))
      .toOperationNode();
    // The same node with a join type Kysely has no name for; the placeholders keep their identity.
    const retype = (value: any, key?: string): any => {
      if (key === 'joinType') return 'SideJoin';
      if (
        value === null ||
        typeof value !== 'object' ||
        key === 'func' ||
        Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)
      )
        return value;
      if (Array.isArray(value)) return value.map((item) => retype(item));

      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, retype(item, name)]));
    };
    const metadata = connections.metadata();
    const resolver = new SchemaResolver(metadata, {} as never, new RelationsPlugin(driver, metadata));

    expect(() => resolver.transformQuery({ node: retype(node), queryId: {} as never })).toThrow(
      /^A relation callback joins with the type "SideJoin", which Marmeon does not know/,
    );
    expect(() => resolver.transformQuery({ node, queryId: {} as never })).not.toThrow();
  });

  const refused = /joins "users", the name of the table it is loaded for \(users\)/;
  // The three ways a relation is asked for, with a callback that changes the relation's select.
  const asked = (join: (q: any) => any) => ({
    with: () =>
      db
        .selectFrom('users')
        .select('name')
        .with('authored_posts', (q: any) => join(q).select(['posts.title']).orderBy('posts.id'))
        .orderBy('name')
        .execute(),
    withCount: () =>
      db
        .selectFrom('users')
        .select('name')
        .withCount('authored_posts', (q: any) => join(q))
        .orderBy('name')
        .execute(),
    whereHas: () =>
      db
        .selectFrom('users')
        .select('name')
        .whereHas('authored_posts', (q: any) => join(q))
        .orderBy('name')
        .execute(),
    whereDoesntHave: () =>
      db
        .selectFrom('users')
        .select('name')
        .whereDoesntHave('authored_posts', (q: any) => join(q))
        .orderBy('name')
        .execute(),
  });
  const sameTable = (q: any) => q.innerJoin('users', 'users.id', 'posts.author_id');
  const namedAsOuter = (q: any) => q.innerJoin('comments as users', 'users.post_id', 'posts.id');
  const methods = ['with', 'withCount', 'whereHas', 'whereDoesntHave'] as const;

  it.each(methods)('refuses %s() when the callback joins the outer table, instead of matching every row', async (method) => {
    await expect(asked(sameTable)[method]()).rejects.toThrow(refused);
    await expect(asked(sameTable)[method]()).rejects.toBeInstanceOf(TypeError);
  });

  it.each(methods)('refuses %s() when the callback gives another table the name of the outer table', async (method) => {
    await expect(asked(namedAsOuter)[method]()).rejects.toThrow(refused);
  });

  it('refuses withRelation() the same way', async () => {
    await expect(
      db
        .selectFrom('users')
        .select('name')
        .withRelation('posts', { table: 'posts', foreignKey: 'author_id' }, (q) =>
          q.innerJoin('users', 'users.id', 'posts.author_id').select(['posts.title']),
        )
        .execute(),
    ).rejects.toThrow(refused);
  });

  it.each(methods)('refuses %s() when the name of the join is raw SQL that says the outer table', async (method) => {
    const asRaw = (q: any) =>
      q.innerJoin(sql`(select id from users)`.as<'users'>(sql`users`) as any, 'users.id', 'posts.author_id');
    const withColumns = (q: any) =>
      q.innerJoin(sql`(select id from users)`.as<'users'>(sql`users(id)`) as any, 'users.id', 'posts.author_id');
    const unaliased = (q: any) => q.innerJoin(sql.table('users') as any, 'users.id', 'posts.author_id');

    for (const join of [asRaw, withColumns, unaliased])
      await expect(asked(join)[method]()).rejects.toThrow(/joins "users"|raw SQL/);
  });

  // The server reads the text after the compiler wrote a line break behind the comment, so the guard has to read that text.
  const comment = driver === 'mysql' ? '# c' : '--c';

  it.each(methods)(
    'refuses %s() when a line comment in raw SQL hides the outer table from a reader that glues the fragments',
    async (method) => {
      const hidden = (q: any) =>
        q.innerJoin(
          sql`${sql.raw(`(select 1 as two) as w cross join ${comment}`)}users cross join (select 1 as one)`.as<'y'>('y') as any,
          (on: any) => on.onTrue(),
        );

      await expect(asked(hidden)[method]()).rejects.toThrow(/raw SQL/);
    },
  );

  it('refuses a raw operand of an intersect whose union stands behind a line comment of another fragment', async () => {
    const hidden = (q: any) =>
      q
        .select('posts.title')
        .intersect(sql<{ title: string }>`select title from posts where 1 = 0 ${sql.raw(comment)}union select title from posts`);

    await expect(db.selectFrom('users').select('name').with('authored_posts', hidden).execute()).rejects.toThrow(
      /in the callback would add rows of other owners/,
    );
  });

  it('keeps a raw join working when neither its name nor its text is the outer one — also a builder subquery that reads the outer table', async () => {
    const other = (q: any) => q.innerJoin(sql`(select 1 as one)`.as<'ones'>(sql`ones`) as any, (on: any) => on.onTrue());

    expect(await asked(other).whereHas()).toEqual([{ name: 'Ada' }]);
    const longer = (q: any) =>
      q.innerJoin(sql`(select 1 as id)`.as<'superusers'>(sql`superusers`) as any, (on: any) => on.onTrue());

    expect(await asked(longer).whereHas()).toEqual([{ name: 'Ada' }]);
    const builder = (q: any) => q.innerJoin((eb: any) => eb.selectFrom('users').select('id').as('u'), 'u.id', 'posts.author_id');

    expect(await asked(builder).whereHas()).toEqual([{ name: 'Ada' }]);
  });

  it.each(methods)(
    'refuses %s() when raw SQL that mentions the outer table is the table of the join, whatever its alias',
    async (method) => {
      const body = (q: any) => q.innerJoin(sql`(select id from users)`.as<'u'>('u') as any, 'u.id', 'posts.author_id');
      const cross = (q: any) =>
        q.innerJoin(sql`users cross join (select 1 as one)`.as<'y'>('y') as any, (on: any) => on.onTrue());
      const inner = (q: any) =>
        q.innerJoin(sql`users inner join (select 1 as one) as z on 1 = 1`.as<'y'>('y') as any, (on: any) => on.onTrue());
      const comma = (q: any) => q.innerJoin(sql`users, (select 1 as one)`.as<'y'>('y') as any, (on: any) => on.onTrue());
      const parens = (q: any) =>
        q.innerJoin(sql`(users cross join (select 1 as one))`.as<'y'>('y') as any, (on: any) => on.onTrue());

      for (const join of [body, cross, inner, comma, parens]) await expect(asked(join)[method]()).rejects.toThrow(/raw SQL/);
    },
  );

  // A table function with an alias is a name of its own; its arguments may read the outer row.
  it.runIf(driver === 'sqlite')('keeps a typed table function that reads the outer row working', async () => {
    const each = (q: any) =>
      q.innerJoin(
        (eb: any) => eb.fn('json_each', [eb.fn('json_array', [eb.ref('users.id')])]).as('t'),
        't.value',
        'posts.author_id',
      );

    expect(await asked(each).whereHas()).toEqual([{ name: 'Ada' }]);
  });

  it.runIf(driver === 'pgsql')('keeps a typed table function that reads the outer row working', async () => {
    const series = (q: any) =>
      q.innerJoin(
        (eb: any) => eb.fn('generate_series', [eb.ref('users.id'), eb.ref('users.id')]).as('t'),
        't.t',
        'posts.author_id',
      );

    expect(await asked(series).whereHas()).toEqual([{ name: 'Ada' }]);
  });

  it.each(methods)('refuses %s() when raw SQL in the arguments of a table function names the outer table', async (method) => {
    const raw = (q: any) => q.innerJoin((eb: any) => eb.fn('json_each', [sql`users.id`]).as('t'), 't.value', 'posts.author_id');

    await expect(asked(raw)[method]()).rejects.toThrow(/raw SQL/);
  });

  it('refuses a name written as a literal, a function or an escaped identifier — wherever the database would read it as the outer name', async () => {
    const literal = (q: any) =>
      q.innerJoin(sql`(select id from users)`.as<'users'>(sql.lit('users')) as any, 'users.id', 'posts.author_id');
    const called = (q: any) => q.innerJoin(expressionBuilder<any, any>().fn('users', []) as any, 'users.id', 'posts.author_id');
    const escaped = (q: any) =>
      q.innerJoin(sql`(select id from users)`.as<'users'>(sql`U&"\\0075sers"`) as any, 'users.id', 'posts.author_id');
    const split = (q: any) =>
      q.innerJoin(sql`(select id from users)`.as<'users'>(sql`u${sql.raw('ser')}s`) as any, 'users.id', 'posts.author_id');
    const pieces = (q: any) =>
      q.innerJoin(
        sql`(select id from users)`.as<'users'>(sql`${sql.raw('user')}${sql.raw('s')}`) as any,
        'users.id',
        'posts.author_id',
      );

    for (const join of [literal, called, escaped, split, pieces]) await expect(asked(join).whereHas()).rejects.toThrow(/raw SQL/);
  });

  it('refuses a relation through a pivot when the outer table is named like the pivot', async () => {
    await expect((db.selectFrom('tags as post_tag') as any).select('slug').whereHas('posts').execute()).rejects.toThrow(
      /joins its pivot table "post_tag"/,
    );
  });

  it('does not alias or refuse a table whose name differs from the other only by case — no join was written', async () => {
    expect(await (db.selectFrom('users as Posts') as any).select('name').whereHas('authored_posts').execute()).toEqual([
      { name: 'Ada' },
    ]);
    expect(await (db.selectFrom('posts as Users') as any).select('title').whereHas('author').orderBy('title').execute()).toEqual([
      { title: 'First' },
      { title: 'Second' },
    ]);
  });

  it('refuses a derived table in a join that is named like the outer table', async () => {
    const derived = (q: any) =>
      q.innerJoin((eb: any) => eb.selectFrom('users').select('id').as('users'), 'users.id', 'posts.author_id');

    await expect(asked(derived).whereHas()).rejects.toThrow(refused);
  });

  it('refuses a nested relation whose callback joins the name of its own outer table', async () => {
    await expect(
      db
        .selectFrom('users')
        .select('name')
        .with('authored_posts', (q: any) =>
          q
            .select('posts.id')
            .with('comments', (c: any) => c.innerJoin('posts', 'posts.id', 'comments.post_id').select('comments.id')),
        )
        .execute(),
    ).rejects.toThrow(/joins "posts", the name of the table it is loaded for \(posts\)/);
  });

  it('keeps loading when the join has a name of its own — the correlation stays on the outer row', async () => {
    const alias = (q: any) => q.innerJoin('users as author', 'author.id', 'posts.author_id');

    expect(await asked(alias).with()).toEqual([
      {
        name: 'Ada',
        authored_posts: [{ title: 'First' }, { title: 'Second' }],
      },
      { name: 'Alan', authored_posts: [] },
    ]);
    expect(await asked(alias).withCount()).toEqual([
      { name: 'Ada', authored_posts_count: 2 },
      { name: 'Alan', authored_posts_count: 0 },
    ]);
    expect(await asked(alias).whereHas()).toEqual([{ name: 'Ada' }]);
  });

  it('does not take a join inside a derived table, or a subquery, for the outer table', async () => {
    const derived = (q: any) =>
      q.innerJoin((eb: any) => eb.selectFrom('users').select('id').as('owners'), 'owners.id', 'posts.author_id');

    expect(await asked(derived).whereHas()).toEqual([{ name: 'Ada' }]);
    expect(await asked(derived).withCount()).toEqual([
      { name: 'Ada', authored_posts_count: 2 },
      { name: 'Alan', authored_posts_count: 0 },
    ]);
    const subquery = (q: any) => q.where('posts.author_id', 'in', (eb: any) => eb.selectFrom('users').select('users.id'));

    expect(await asked(subquery).whereHas()).toEqual([{ name: 'Ada' }]);
  });

  // Postgres quotes names, so "Users" is another name than "users"; SQLite and MySQL (by `lower_case_table_names`) may take them for one.
  it('compares a name that differs from the outer table only by case the way the driver does', async () => {
    const cased = (q: any) => q.innerJoin('users as Users', 'Users.id', 'posts.author_id');

    // Postgres does not take it for the outer name: the join is a table of its own, and the relation matches by the outer row as written.
    if (driver === 'pgsql') expect(await asked(cased).whereHas()).toEqual([{ name: 'Ada' }]);
    else await expect(asked(cased).whereHas()).rejects.toThrow(/joins "Users", the name of the table it is loaded for \(users\)/);
  });

  // SQLite folds ASCII letters only: an upper case umlaut and a lower case one are two names there, and the join is not the outer table.
  it.runIf(driver === 'sqlite')(
    'keeps loading when the join differs from the outer name by a letter SQLite does not fold',
    async () => {
      const rows = await (db.selectFrom('users as \u00dc') as any)
        .select('name')
        .whereHas('authored_posts', (q: any) => q.innerJoin('users as \u00fc', '\u00fc.id', 'posts.author_id'))
        .execute();

      expect(rows).toEqual([{ name: 'Ada' }]);
    },
  );

  it('keeps a relation of a table to itself working — its table is aliased, and a callback may name it', async () => {
    const rows = await db
      .selectFrom('categories')
      .select('name')
      .with('categories', (q) => q.select('categories.name').orderBy('categories.name'))
      .withCount('categories', { as: 'kids' })
      .orderBy('name')
      .execute();

    expect(rows).toEqual([
      { name: 'a', categories: [], kids: 0 },
      { name: 'b', categories: [], kids: 0 },
      { name: 'root', categories: [{ name: 'a' }, { name: 'b' }], kids: 2 },
    ]);
    expect(
      await db
        .selectFrom('categories')
        .select('name')
        .whereHas('categories', (q) => q.where('categories.name', '=', 'b'))
        .execute(),
    ).toEqual([{ name: 'root' }]);
    const viaDefinition = await db
      .selectFrom('categories')
      .select('name')
      .withRelation('kids', { table: 'categories', foreignKey: 'parent_id' }, (q) =>
        q.select('categories.name').orderBy('categories.name'),
      )
      .where('categories.name', '=', 'root')
      .execute();

    expect(viaDefinition).toEqual([{ name: 'root', kids: [{ name: 'a' }, { name: 'b' }] }]);
  });

  it('refuses a union in the callback of with() and withRelation() — its other rows would reach every row, soft-deleted ones too', async () => {
    const union = (q: any) => q.select('posts.title').union((eb: any) => eb.selectFrom('posts').select('title'));
    const unionAll = (q: any) => q.select('posts.title').unionAll((eb: any) => eb.selectFrom('posts').select('title'));
    const refusal =
      /loads the related rows its callback's conditions match — (union|unionAll)\(\) in the callback would add rows of other owners/;

    await expect(db.selectFrom('users').select('name').with('authored_posts', union).execute()).rejects.toThrow(refusal);
    await expect(db.selectFrom('users').select('name').with('authored_posts', unionAll).execute()).rejects.toThrow(refusal);
    await expect(
      db.selectFrom('users').select('name').withRelation('posts', { table: 'posts', foreignKey: 'author_id' }, union).execute(),
    ).rejects.toThrow(refusal);
  });

  it.each(['intersect', 'except'] as const)(
    'refuses a union inside the operand of an %s() — Kysely writes the chain flat',
    async (operator) => {
      const nested = (q: any) =>
        q
          .select('posts.title')
          [operator]((eb: any) =>
            eb.selectFrom('posts').select('title').where('title', '=', 'nope').union(eb.selectFrom('posts').select('title')),
          );
      const refusal = /in the callback would add rows of other owners/;

      await expect(db.selectFrom('users').select('name').with('authored_posts', nested).execute()).rejects.toThrow(refusal);
      await expect(
        db
          .selectFrom('users')
          .select('name')
          .withRelation('posts', { table: 'posts', foreignKey: 'author_id' }, nested)
          .execute(),
      ).rejects.toThrow(refusal);
    },
  );

  it('refuses a raw operand of an intersect that holds a union, and keeps one without', async () => {
    const withUnion = (q: any) =>
      q
        .select('posts.title')
        .intersect(sql<{ title: string }>`select title from posts where 1 = 0 UNION select title from posts`);
    const without = (q: any) =>
      q.select('posts.title').intersect(sql<{ title: string }>`select title from posts where title = 'First'`);
    const refusal = /in the callback would add rows of other owners/;

    await expect(db.selectFrom('users').select('name').with('authored_posts', withUnion).execute()).rejects.toThrow(refusal);
    await expect(
      db
        .selectFrom('users')
        .select('name')
        .withRelation('posts', { table: 'posts', foreignKey: 'author_id' }, withUnion)
        .execute(),
    ).rejects.toThrow(refusal);
    const rows = await db.selectFrom('users').select('name').with('authored_posts', without).orderBy('name').execute();

    expect(rows).toEqual([
      { name: 'Ada', authored_posts: [{ title: 'First' }] },
      { name: 'Alan', authored_posts: [] },
    ]);
  });

  it('keeps loading when the callback ends in an intersect or an except — they only take rows away from the linked select', async () => {
    const posts = (eb: any) => eb.selectFrom('posts').select('title').where('title', '=', 'First');
    const intersect = await db
      .selectFrom('users')
      .select('name')
      .with('authored_posts', (q: any) => q.select('posts.title').intersect(posts))
      .orderBy('name')
      .execute();

    expect(intersect).toEqual([
      { name: 'Ada', authored_posts: [{ title: 'First' }] },
      { name: 'Alan', authored_posts: [] },
    ]);
    const except = await db
      .selectFrom('users')
      .select('name')
      .with('authored_posts', (q: any) => q.select('posts.title').except(posts))
      .orderBy('name')
      .execute();

    expect(except).toEqual([
      { name: 'Ada', authored_posts: [{ title: 'Second' }] },
      { name: 'Alan', authored_posts: [] },
    ]);
  });

  it('sorts the list of a self-relation by its own order — the alias of the related side is not the name of a key', async () => {
    const rows = await db
      .selectFrom('categories')
      .select('name')
      .with('categories', (q) => q.select('categories.name').orderBy('categories.name', 'desc'))
      .where('categories.name', '=', 'root')
      .execute();

    expect(rows).toEqual([{ name: 'root', categories: [{ name: 'b' }, { name: 'a' }] }]);
  });

  it.runIf(driver === 'mysql')(
    'refuses an ordered relation that joins the outer name with the error of the join, and a table named like the position key with the reserved name',
    async () => {
      const ordered = (q: any) => q.innerJoin('users', 'users.id', 'posts.author_id').select('posts.title').orderBy('posts.id');

      await expect(db.selectFrom('users').select('name').with('authored_posts', ordered).execute()).rejects.toThrow(refused);
      const reserved = /^\[marmeon:D29\] The name "__marmeon_position" is reserved on MySQL/;

      await expect((db.selectFrom('users as __marmeon_position') as any).select('name').execute()).rejects.toThrow(reserved);
      const named = (q: any) =>
        q
          .innerJoin('users as __MARMEON_Position', '__MARMEON_Position.id', 'posts.author_id')
          .select('posts.title')
          .orderBy('posts.id');

      await expect(db.selectFrom('users').select('name').with('authored_posts', named).execute()).rejects.toThrow(
        /^\[marmeon:D29\] .*__marmeon_position/is,
      );
      await expect(db.selectFrom('users').select('name').whereHas('authored_posts', named).execute()).rejects.toThrow(
        /^\[marmeon:D29\] .*__marmeon_position/is,
      );
    },
  );

  it('refuses a self-relation whose callback joins the table again under its own name', async () => {
    await expect(
      db
        .selectFrom('categories')
        .select('name')
        .with('categories', (q: any) =>
          q.innerJoin('categories', 'categories.id', 'categories.parent_id').select('categories.id'),
        )
        .execute(),
    ).rejects.toThrow(/joins "categories", the name of the table it is loaded for \(categories\)/);
  });
});
