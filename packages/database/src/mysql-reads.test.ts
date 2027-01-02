import { sql, type Kysely } from 'kysely';
import { jsonObjectFrom as mysqlObject } from 'kysely/helpers/mysql';
import { jsonObjectFrom as pgObject } from 'kysely/helpers/postgres';
import { jsonObjectFrom as sqliteObject } from 'kysely/helpers/sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';

// What docs/queries.md#queries-mysql-answers-wrongly says to write instead. Each case holds that the alternative gives the right rows on every
// database, not that MySQL is wrong about the form it replaces, which a release of MySQL may change.
// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
describe.each(drivers)('the forms to write instead on %s', (driver) => {
  let db: Kysely<any>;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const opened = await freshConnections(driver, { managed: false });

    close = opened.close;
    db = opened.connections.get<any>();
    for (const statement of [
      'create table users (id bigint primary key, name varchar(20))',
      `create table posts (id bigint primary key, user_id bigint not null, parent_id bigint null,
        foreign key (user_id) references users(id), foreign key (parent_id) references posts(id))`,
      'create table scores (player_id bigint not null, points int null)',
      "insert into users values (1, 'ada'), (2, 'grace'), (3, 'joan')",
      'insert into posts values (1, 1, null), (2, 2, null)',
      'insert into posts values (3, 1, 1), (4, 2, 1)',
      'insert into scores values (1, 7), (2, 3), (3, 5), (4, 1), (6, 2), (6, 2)',
    ])
      await sql.raw(statement).execute(db);
  });

  afterAll(() => close?.());

  const ids = [1, 2, 3, 4];
  const readers = [1, 2, 3];
  /** The posts each user may see: their own, and the answers to one of theirs. */
  const allowed = [[1, 3, 4], [2, 4], []];
  /** For each user the posts of which the query gives a row, one query a post. */
  const seen = (query: (post: number, user: number) => { execute(): Promise<unknown[]> }) =>
    Promise.all(
      readers.map(async (user) => {
        const found: number[] = [];

        for (const post of ids) if ((await query(post, user).execute()).length) found.push(post);

        return found;
      }),
    );
  const answers = () => db.selectFrom('posts').leftJoin('posts as parent', 'parent.id', 'posts.parent_id');
  const owned = () => answers().select(['posts.id as id', 'parent.user_id as owner']);

  it('asks for the other table with exists() in an or()', async () => {
    const rows = await seen((post, user) =>
      db
        .selectFrom('posts')
        .select('posts.id')
        .where('posts.id', '=', post)
        .where((eb) =>
          eb.or([
            eb('posts.user_id', '=', user),
            eb.exists(
              eb
                .selectFrom('posts as parent')
                .select('parent.id')
                .whereRef('parent.id', '=', 'posts.parent_id')
                .where('parent.user_id', '=', user),
            ),
          ]),
        ),
    );

    expect(rows).toEqual(allowed);
  });

  it('asks for the joined column through coalesce() in an or() and a not()', async () => {
    const either = await seen((post, user) =>
      answers()
        .select('posts.id')
        .where('posts.id', '=', post)
        .where((eb) => eb.or([eb('posts.user_id', '=', user), eb(eb.fn.coalesce('parent.user_id', eb.val(null)), '=', user)])),
    );
    const neither = await seen((post, user) =>
      answers()
        .select('posts.id')
        .where('posts.id', '=', post)
        .where((eb) =>
          eb.not(eb.and([eb('posts.user_id', '!=', user), eb(eb.fn.coalesce('parent.user_id', eb.val(null)), '!=', user)])),
        ),
    );

    expect(either).toEqual(allowed);
    expect(neither).toEqual(allowed);
  });

  const forms = {
    distinct: (rows: () => ReturnType<typeof owned>) => rows().distinct(),
    groupBy: (rows: () => ReturnType<typeof owned>) => rows().groupBy(['posts.id', 'parent.user_id']),
    union: (rows: () => ReturnType<typeof owned>) => rows().union(rows()),
    unionAll: (rows: () => ReturnType<typeof owned>) => rows().unionAll(rows()),
  };
  const answered = [[3, 4], [], []];

  it.each(['distinct', 'groupBy', 'union', 'unionAll'] as const)(
    'asks for the joined column outside a query with %s',
    async (form) => {
      const derived = await seen((post, user) =>
        db
          .selectFrom(forms[form](owned).as('q'))
          .selectAll()
          .where('q.id', '=', post)
          .where((eb) => eb(eb.fn.coalesce('q.owner', eb.val(null)), '=', user)),
      );
      const named = await seen((post, user) =>
        db
          .with('q', () => forms[form](owned))
          .selectFrom('q')
          .selectAll()
          .where('q.id', '=', post)
          .where((eb) => eb(eb.fn.coalesce('q.owner', eb.val(null)), '=', user)),
      );

      expect(derived).toEqual(answered);
      expect(named).toEqual(answered);
    },
  );

  it.each(['distinct', 'groupBy', 'union', 'unionAll'] as const)(
    'asks for the joined column inside a query with %s',
    async (form) => {
      const rows = await seen((post, user) =>
        forms[form](() => owned().where('posts.id', '=', post).where('parent.user_id', '=', user)),
      );

      expect(rows).toEqual(answered);
    },
  );

  it('leaves out a join that never finds a row', async () => {
    const own = await Promise.all(
      readers.map((user) =>
        db.selectFrom('posts').select('posts.id').where('posts.user_id', '=', user).orderBy('posts.id').execute(),
      ),
    );

    expect(own.map((rows) => rows.map(({ id }) => Number(id)))).toEqual([[1, 3], [2, 4], []]);
  });

  it('reads the same rows through one common table expression for each reader', async () => {
    const scores = () => db.selectFrom('scores').select(['player_id', 'points']).distinct();
    const best = (points: number) =>
      db
        .with('ranked', scores)
        .with('wanted', scores)
        .selectFrom('ranked')
        .select(['ranked.player_id', 'ranked.points'])
        .where((eb) => eb.exists(eb.selectFrom('wanted').select('wanted.player_id').where('wanted.points', '=', points)))
        .orderBy('ranked.points', 'desc')
        .limit(3)
        .execute();

    expect(await best(5)).toEqual([
      { player_id: 1, points: 7 },
      { player_id: 3, points: 5 },
      { player_id: 2, points: 3 },
    ]);
    expect(await best(4)).toEqual([]);
  });

  it('gives each row its own values in a grouped query with count(*), a window function and a query', async () => {
    const rows = await db
      .selectFrom('posts')
      .select((eb) => [
        'posts.id',
        eb.fn.countAll().as('count'),
        sql`row_number() over (order by ${sql.ref('posts.id')})`.as('place'),
        eb.selectFrom('posts as same').whereRef('same.id', '=', 'posts.id').select('same.user_id').as('owner'),
      ])
      .groupBy('posts.id')
      .orderBy('posts.id')
      .execute();

    expect(rows.map((row) => [Number(row.place), Number(row.owner)])).toEqual([
      [1, 1],
      [2, 2],
      [3, 1],
      [4, 2],
    ]);
  });

  it('counts and takes the maximum for each row without a limit', async () => {
    const jsonObjectFrom = { sqlite: sqliteObject, pgsql: pgObject, mysql: mysqlObject }[driver];
    const own = (eb: any) => eb.selectFrom('posts').whereRef('posts.user_id', '=', 'users.id').where('posts.id', '<>', 9);
    const highest = (eb: any) => own(eb).select((inner: any) => inner.fn.max('posts.id').as('highest'));
    const users = () => db.selectFrom('users').select('users.id').orderBy('users.id');
    const selected = await users()
      .select((eb) => [
        highest(eb).as('highest'),
        own(eb)
          .select((inner: any) => inner.fn.countAll().as('count'))
          .as('count'),
        jsonObjectFrom(highest(eb)).as('found'),
      ])
      .execute();
    const filtered = await users()
      .where((eb) => eb(highest(eb), '>', 3))
      .execute();
    const ordered = await users()
      .clearOrderBy()
      .where('users.id', '<', 3)
      .orderBy((eb) => highest(eb), 'desc')
      .execute();
    const number = (value: unknown) => (value === null ? null : Number(value));

    expect(selected.map((row: any) => [number(row.highest), Number(row.count)])).toEqual([
      [3, 2],
      [4, 2],
      [null, 0],
    ]);
    expect(selected.map(({ found }: any) => number((typeof found === 'string' ? JSON.parse(found) : found).highest))).toEqual([
      3,
      4,
      null,
    ]);
    expect(filtered.map(({ id }) => Number(id))).toEqual([2]);
    expect(ordered.map(({ id }) => Number(id))).toEqual([2, 1]);
  });

  // One argument: SQLite takes two or more, and only MySQL needs the form.
  it.runIf(driver === 'mysql')('selects an outer column through coalesce() in a subquery of its own', async () => {
    const { rows } = await sql<{ id: number; list: string }>`
      select users.id, (
        select json_arrayagg(json_object('owner', q.owner, 'name', q.name)) from (
          select coalesce(users.id) as owner, (select own.name from users as own where own.id = users.id) as name,
            row_number() over (order by posts.id) as place
          from posts where posts.user_id = users.id and posts.parent_id is null
        ) as q
      ) as list
      from users order by users.id`.execute(db);

    expect(rows.map(({ list }) => (typeof list === 'string' ? JSON.parse(list) : list))).toEqual([
      [{ owner: 1, name: 'ada' }],
      [{ owner: 2, name: 'grace' }],
      null,
    ]);
  });
});
