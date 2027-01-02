import type { InferOutput, ModuleDefinition } from '@marmeon/core';
import { sql, type Generated, type Kysely } from 'kysely';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { appOf, drivers, freshConnections, otherDrivers } from './__fixtures__/databases.ts';
import type { FixtureTables } from './__fixtures__/tables.ts';
import { rules as r } from '@marmeon/validation';
import { testEncrypter } from './__fixtures__/encrypter.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { migratorConnection } from './migrator-connection.ts';
import { keysetPage, ownOrderContext, type KeysetItem } from './pagination.ts';
import {
  cursorPaginate,
  InvalidCursorError,
  Migrator,
  pageQuery,
  paginate,
  type Connections,
  type CursorEncrypter,
  type QueryEvent,
  type Timestamp,
} from './index.ts';

const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: new URL('./__fixtures__/migrations/auth/', import.meta.url) },
  { name: 'blog', migrations: new URL('./__fixtures__/migrations/blog/', import.meta.url) },
];

describe.each(otherDrivers)('pagination on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<FixtureTables>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator(appOf(modules, '/'), connections).migrate();
    db = connections.get<FixtureTables>();
    for (let i = 1; i <= 12; i++) {
      const user = await db
        .insertInto('users')
        .values({ name: `User ${String(i).padStart(2, '0')}`, email: `u${i}@example.com` })
        .returning('id')
        .executeTakeFirstOrThrow();

      if (i <= 2)
        await db
          .insertInto('articles')
          .values([
            { user_id: user.id, title: 'a' },
            { user_id: user.id, title: 'b' },
          ])
          .execute();
    }
  });
  afterAll(() => close());

  const people = () =>
    db
      .selectFrom('users')
      .select('users.name')
      .withRelation('articles', { table: 'articles', foreignKey: 'user_id' }, (q) => q.select(['articles.title']))
      .orderBy('users.name');

  it('returns a page and where it stands — counting without ordering or relations', async () => {
    const queries: QueryEvent[] = [];
    const stop = connections.onQuery((query) => queries.push(query));
    const page = await paginate(db, people(), { page: 2, perPage: 5 });

    stop();
    expect(page.data.map((person) => person.name)).toEqual(['User 06', 'User 07', 'User 08', 'User 09', 'User 10']);
    expect(page.meta).toEqual({ page: 2, perPage: 5, total: 12, lastPage: 3, from: 6, to: 10 });
    expectTypeOf(page.data[0]!).toEqualTypeOf<{ name: string } & { articles: { title: string }[] }>();
    const count = queries.find((query) => /count\(\*\)/.test(query.sql))!.sql;

    expect(count).not.toMatch(/order by|json/i);
  });

  it('keeps the filter in the count, and answers past the last page with no rows', async () => {
    const filtered = await paginate(db, people().where('users.name', 'like', 'User 1%'), { perPage: 2 });

    expect(filtered.meta).toEqual({ page: 1, perPage: 2, total: 3, lastPage: 2, from: 1, to: 2 });
    expect((await paginate(db, people(), { page: 9, perPage: 5 })).meta).toEqual({
      page: 9,
      perPage: 5,
      total: 12,
      lastPage: 3,
      from: null,
      to: null,
    });
    expect((await paginate(db, people().where('users.name', '=', 'nobody'))).meta).toMatchObject({
      total: 0,
      lastPage: 1,
      from: null,
    });
    await expect(paginate(db, people(), { page: 0 })).rejects.toThrow('page must be a whole number ≥ 1');
  });

  it('counts the pages of a distinct() query by its distinct rows', async () => {
    // 4 articles by 2 authors: the same author twice is still one row of distinct author ids.
    const authors = () => db.selectFrom('articles').select('articles.user_id').distinct().orderBy('articles.user_id');
    const page = await paginate(db, authors(), { perPage: 1 });

    expect(page.meta).toMatchObject({ total: 2, lastPage: 2 });
    expect(page.data).toHaveLength(1);
  });

  it.runIf(driver === 'pgsql')('counts the pages of a distinctOn() query by its distinct rows', async () => {
    const authors = db
      .selectFrom('articles')
      .select(['articles.user_id', 'articles.title'])
      .distinctOn('articles.user_id')
      .orderBy('articles.user_id')
      .orderBy('articles.title');

    expect((await paginate(db, authors, { perPage: 1 })).meta).toMatchObject({ total: 2, lastPage: 2 });
  });

  const encrypter = testEncrypter();

  it('pages by cursor through large tables — stable while rows are added', async () => {
    const ids = db.selectFrom('users').select(['id', 'name']);
    const first = await cursorPaginate(ids, { column: 'id', perPage: 5, encrypter });

    expect(first.data.map((u) => u.name)).toEqual(['User 01', 'User 02', 'User 03', 'User 04', 'User 05']);
    await db.insertInto('users').values({ name: 'User 00 (late)', email: 'late@example.com' }).execute(); // appended at the end
    const second = await cursorPaginate(ids, { column: 'id', perPage: 5, cursor: first.meta.nextCursor, encrypter });

    expect(second.data.map((u) => u.name)).toEqual(['User 06', 'User 07', 'User 08', 'User 09', 'User 10']);
    const third = await cursorPaginate(ids, { column: 'id', perPage: 5, cursor: second.meta.nextCursor, encrypter });

    expect(third.data.map((u) => u.name)).toEqual(['User 11', 'User 12', 'User 00 (late)']);
    expect(third.meta.nextCursor).toBeNull();
    const backwards = await cursorPaginate(ids, { column: 'id', perPage: 2, direction: 'desc', encrypter });

    expect(backwards.data.map((u) => u.name)).toEqual(['User 00 (late)', 'User 12']);
  });

  it('orders by its own columns only — an orderBy of the query does not come first', async () => {
    const page = await cursorPaginate(db.selectFrom('users').select(['id', 'name']).orderBy('email', 'desc'), {
      column: 'id',
      perPage: 3,
      encrypter,
    });

    expect(
      page.data.map((u) => u.name),
      'the query’s order came first',
    ).toEqual(['User 01', 'User 02', 'User 03']);
    const next = await cursorPaginate(db.selectFrom('users').select(['id', 'name']).orderBy('email', 'desc'), {
      column: 'id',
      perPage: 3,
      cursor: page.meta.nextCursor,
      encrypter,
    });

    expect(next.data.map((u) => u.name)).toEqual(['User 04', 'User 05', 'User 06']);
  });

  it('pages by a column that is not unique: the key (id) breaks the tie by itself — no row twice, none skipped', async () => {
    // Three people of the same name, across a page boundary (page 2 ends with the first of the four "User 05").
    for (const email of ['twin1@example.com', 'twin2@example.com', 'twin3@example.com'])
      await db.insertInto('users').values({ name: 'User 05', email }).execute();
    const byName = db.selectFrom('users').select(['id', 'name', 'email']).where('email', 'not like', 'late%');
    const seen: string[] = [];
    let cursor: string | null = null;

    do {
      const page: { data: { email: string }[]; meta: { nextCursor: string | null } } = await cursorPaginate(byName, {
        column: 'name',
        perPage: 3,
        cursor,
        encrypter,
      });

      seen.push(...page.data.map((u) => u.email));
      cursor = page.meta.nextCursor;
    } while (cursor);

    expect(seen).toHaveLength(15);
    expect(new Set(seen).size).toBe(15);
    expect(seen.slice(4, 8)).toEqual(['u5@example.com', 'twin1@example.com', 'twin2@example.com', 'twin3@example.com']);
  });

  it('pages by a nullable column: NULLs last in both directions, and a NULL is a cursor like any other (never page 1 again)', async () => {
    // Birthdays for some; the others have none — two pages of NULLs.
    const born = ['1990-05-01', '1985-01-01', null, '1990-05-01', null, '2001-12-24', null, null, '1970-07-07', null, null, null];

    for (const [index, day] of born.entries())
      await db
        .updateTable('users')
        .set({ born_on: day })
        .where('email', '=', `u${index + 1}@example.com`)
        .execute();
    const byBirthday = db.selectFrom('users').select(['id', 'email', 'born_on']).where('email', 'like', 'u%@example.com');

    for (const direction of ['asc', 'desc'] as const) {
      const seen: { email: string; born_on: string | null }[] = [];
      const cursors: string[] = [];
      let cursor: string | null = null;

      do {
        const page: { data: { email: string; born_on: string | null }[]; meta: { nextCursor: string | null } } =
          await cursorPaginate(byBirthday, {
            column: 'born_on',
            perPage: 2,
            cursor,
            direction,
            encrypter,
          });

        seen.push(...page.data);
        cursor = page.meta.nextCursor;
        if (cursor) cursors.push(cursor);
        expect(cursors.length, 'paging never ends: a NULL cursor starts over').toBeLessThan(10);
      } while (cursor);

      expect(seen.map((row) => row.email).sort()).toEqual(born.map((_, index) => `u${index + 1}@example.com`).sort());
      const days = seen.map((row) => (row.born_on === null ? null : String(row.born_on).slice(0, 10)));
      const dated = born.filter((day) => day !== null).sort();

      expect(days).toEqual([...(direction === 'asc' ? dated : dated.reverse()), null, null, null, null, null, null, null]);
    }
  });

  it('encrypts the cursor: no value of the last row can be read from it', async () => {
    const byEmail = db.selectFrom('users').select(['id', 'email']).where('email', 'like', 'u%@example.com');
    const { meta } = await cursorPaginate(byEmail, { column: 'email', perPage: 1, encrypter });
    // The cursor read as plain base64url holds no value of the row it ends at.
    const readable = Buffer.from(meta.nextCursor!, 'base64url').toString('latin1');

    expect(readable, 'the cursor shows the last row').not.toContain('"u10@example.com"');
    expect(readable).not.toContain('@example.com');
  });

  it('a cursor that was changed, made up, of the old format, of another list or another key is a 400 — never page 1 again', async () => {
    const byEmail = db.selectFrom('users').select(['id', 'email']).where('email', 'like', 'u%@example.com');
    const cursor = (await cursorPaginate(byEmail, { column: 'email', perPage: 1, encrypter })).meta.nextCursor!;
    const rejected = async (value: string, options: { direction?: 'asc' | 'desc'; encrypter?: CursorEncrypter } = {}) => {
      const failure = await cursorPaginate(byEmail, { column: 'email', perPage: 1, cursor: value, encrypter, ...options }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure, `cursor ${value.slice(0, 12)}… was taken`).toBeInstanceOf(InvalidCursorError);
      expect((failure as InvalidCursorError).status).toBe(400);
    };

    await rejected(`${cursor.slice(0, -2)}${cursor.at(-2) === 'A' ? 'B' : 'A'}${cursor.at(-1)}`);
    await rejected('not-a-cursor');
    await rejected(Buffer.from(JSON.stringify(['u10@example.com', 10])).toString('base64url'));
    await rejected(cursor, { direction: 'desc' });
    await rejected(cursor, { encrypter: testEncrypter() });
    // A cursor of the right list goes on.
    expect((await cursorPaginate(byEmail, { column: 'email', perPage: 1, cursor, encrypter })).data).toHaveLength(1);
  });

  it('a named list takes only its own cursors — another list with the same order is a 400', async () => {
    const byEmail = db.selectFrom('users').select(['id', 'email']).where('email', 'like', 'u%@example.com');
    const page = (list: string | undefined, cursor?: string) =>
      cursorPaginate(byEmail, {
        column: 'email',
        perPage: 1,
        encrypter,
        ...(list === undefined ? {} : { name: list }),
        ...(cursor ? { cursor } : {}),
      });
    const members = (await page('table:members')).meta.nextCursor!;
    const staff = (await page('table:staff')).meta.nextCursor!;

    // Its own goes on; another list's — the same columns, the same direction — does not decrypt.
    expect((await page('table:members', members)).data).toHaveLength(1);
    await expect(page('table:members', staff)).rejects.toBeInstanceOf(InvalidCursorError);
    // Neither does an unnamed list's, nor one of a name that only reads like a prefix of it.
    await expect(page('table:members', (await page(undefined)).meta.nextCursor!)).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(page(undefined, members)).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(page('table:members:asc:email', members)).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('needs the key selected — it orders by it last', async () => {
    await expect(
      cursorPaginate(db.selectFrom('users').select(['name']), { column: 'name', perPage: 1, encrypter }),
    ).rejects.toThrow('does not select it');
  });

  it('reads every fixture of the cursor: the plain payload and the context it is sealed under', async () => {
    const directory = new URL('./__fixtures__/formats/cursor/', import.meta.url);
    const names = readdirSync(directory).filter((name) => name.endsWith('.json'));

    expect(names).toEqual(expect.arrayContaining(['v1.json', 'v1-named.json']));
    for (const name of names) {
      const fixture = JSON.parse(readFileSync(new URL(name, directory), 'utf8')) as {
        name?: string;
        context: string;
        columns: string[];
        payload: string;
      };
      // The encrypter hands back the payload only for the context the fixture was sealed under, as the real one does.
      const sealed: CursorEncrypter = {
        encrypt: async (plaintext) => plaintext,
        decrypt: async (_cursor, context) => {
          if (context !== fixture.context) throw new Error('The payload is invalid.');

          return fixture.payload;
        },
      };
      const page = await cursorPaginate(db.selectFrom('users').select(['id', 'email']).where('email', 'like', 'u%@example.com'), {
        column: fixture.columns[0] as 'email',
        perPage: 2,
        cursor: 'sealed',
        encrypter: sealed,
        ...(fixture.name === undefined ? {} : { name: fixture.name }),
      });

      expect(
        page.data.map((user) => user.email),
        name,
      ).toEqual(['u6@example.com', 'u7@example.com']);
      // What the code writes for the same page is the payload's form again.
      expect(page.meta.nextCursor, name).toBe('["u7@example.com",7]');
    }
  });

  it('pages by ctx.query: what pageQuery() parses', async () => {
    const { parseQuery } = await import('@marmeon/router');
    const schema = r.query({ ...pageQuery({ perPage: [5, 10] }), q: r.string().default('') });
    const parsed = await parseQuery(schema, new URLSearchParams('page=2&per_page=5&q=x'));

    expect(parsed.value).toEqual({ page: 2, per_page: 5, q: 'x' });
    const page = await paginate(db, people(), parsed.value as InferOutput<typeof schema>);

    expect(page.meta).toMatchObject({ page: 2, perPage: 5 });
    // Invalid values fall back to their defaults (the first size); the defaults stay out of the canonical query.
    const fallback = await parseQuery(schema, new URLSearchParams('page=-1&per_page=100000'));

    expect(fallback.value).toEqual({ page: 1, per_page: 5, q: '' });
    expect(fallback.canonical).toEqual({});
    expect((await paginate(db, people(), fallback.value as InferOutput<typeof schema>)).meta).toMatchObject({
      page: 1,
      perPage: 5,
    });
  });
});

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL; the rows are written without `returning`, which MySQL has not.
describe.each(drivers)('cursor pages with NULLs last on %s', (driver) => {
  interface Tables {
    tasks: { id: number; label: string | null };
  }
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<Tables>;
  const encrypter = testEncrypter();

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await migratorConnection(connections)
      .schema.createTable('tasks')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('label', 'varchar(20)')
      .execute();
    db = connections.get<Tables>();
    const labels = ['b', null, 'a', 'b', null, 'c', 'a'];

    await db
      .insertInto('tasks')
      .values(labels.map((label, index) => ({ id: index + 1, label })))
      .execute();
  }, 60_000);
  afterAll(() => close());

  async function ids(column: 'label', direction: 'asc' | 'desc', perPage: number): Promise<number[]> {
    const seen: number[] = [];
    let cursor: string | null = null;

    do {
      const page: { data: { id: number }[]; meta: { nextCursor: string | null } } = await cursorPaginate(
        db.selectFrom('tasks').select(['id', column]),
        { column, perPage, cursor, direction, encrypter },
      );

      seen.push(...page.data.map((row) => row.id));
      cursor = page.meta.nextCursor;
      expect(seen.length, 'paging never ends').toBeLessThanOrEqual(7);
    } while (cursor);

    return seen;
  }

  it('orders a nullable column with its NULLs last in both directions, one key per page boundary', async () => {
    expect(await ids('label', 'asc', 2)).toEqual([3, 7, 1, 4, 6, 2, 5]);
    expect(await ids('label', 'desc', 2)).toEqual([6, 4, 1, 7, 3, 5, 2]);
    // The whole list in one page gives the same order as the pages did.
    expect(await ids('label', 'asc', 7)).toEqual([3, 7, 1, 4, 6, 2, 5]);
  });

  it('orders by nullsFirst() too, as the other drivers do', async () => {
    const order = async (direction: 'asc' | 'desc') =>
      (
        await db
          .selectFrom('tasks')
          .select('id')
          .orderBy('label', (o) => o[direction]().nullsFirst())
          .orderBy('id')
          .execute()
      ).map((row) => row.id);

    expect(await order('asc')).toEqual([2, 5, 3, 7, 1, 4, 6]);
    expect(await order('desc')).toEqual([2, 5, 6, 1, 4, 3, 7]);
  });

  // `order by label` names the select list's `label` on SQLite and Postgres, but a column of the table in MySQL's NULL test: where the two
  // give other rows, MySQL refuses the statement instead of sorting them differently.
  it('orders by a select alias that shares a column name as the other drivers do, or refuses it', async () => {
    const read = () =>
      db
        .selectFrom('tasks')
        .select(['id', sql<string>`coalesce(label, '')`.as('label')])
        .orderBy('label', (o) => o.asc().nullsLast())
        .orderBy('id')
        .execute();

    if (driver === 'mysql') await expect(read()).rejects.toThrow(/^\[marmeon:D29\] .*names an expression "label"/);
    else expect((await read()).map((row) => row.id)).toEqual([2, 5, 3, 7, 1, 4, 6]);
    // The same column under its own name is read the same everywhere; an expression under any other name is refused on MySQL, which cannot tell it from a column.
    const same = await db
      .selectFrom('tasks')
      .select(['id', 'label'])
      .orderBy('label', (o) => o.asc().nullsLast())
      .orderBy('id')
      .execute();

    expect(same.map((row) => row.id)).toEqual([3, 7, 1, 4, 6, 2, 5]);
  });

  it('compiles the order as the driver spells it', () => {
    const text = db
      .selectFrom('tasks')
      .select('id')
      .orderBy('label', (o) => o.asc().nullsLast())
      .orderBy('id', (o) => o.desc().nullsFirst())
      .compile().sql;

    if (driver === 'mysql')
      expect(text).toMatch(/order by \(`label` is null\) asc, `label` asc, \(`id` is null\) desc, `id` desc$/);
    else expect(text).toMatch(/nulls last, "id" desc nulls first$/);
  });
});

// The fixture's tables are made for Postgres and MySQL (SQLite cannot add the foreign keys it holds).
describe.each(drivers.filter((driver) => driver !== 'sqlite'))('cursor pages by a timestamp on %s', (driver) => {
  interface Ledger {
    ledger: { id: Generated<number>; body: string; seen_at: Timestamp | null };
  }
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<Ledger>;
  const encrypter = testEncrypter();

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator(
      appOf(
        [{ name: 'keys', migrations: new URL('./__fixtures__/migrations/mysql-keys/', import.meta.url) }],
        workspaceTempDir('marmeon-pagination-'),
      ),
      connections,
    ).migrate();
    db = connections.get<Ledger>();
    // Four rows share one instant to the millisecond, which a `datetime(3)` column keeps exactly; one is earlier, two have none.
    const at = (index: number) =>
      [2, 4, 7, 5].includes(index) ? '2026-10-01T12:00:00.123Z' : index === 1 ? '2026-09-30T00:00:00.000Z' : null;

    await db
      .insertInto('ledger')
      .values([1, 2, 3, 4, 5, 6, 7].map((index) => ({ id: index, body: `row ${index}`, seen_at: at(index) })))
      .execute();
  }, 60_000);
  afterAll(() => close());

  async function ids(direction: 'asc' | 'desc', perPage: number): Promise<number[]> {
    const seen: number[] = [];
    let cursor: string | null = null;

    do {
      const page: { data: { id: number }[]; meta: { nextCursor: string | null } } = await cursorPaginate(
        db.selectFrom('ledger').select(['id', 'seen_at']),
        { column: 'seen_at', perPage, cursor, direction, encrypter },
      );

      seen.push(...page.data.map((row) => row.id));
      cursor = page.meta.nextCursor;
      expect(seen.length, 'paging never ends').toBeLessThanOrEqual(7);
    } while (cursor);

    return seen;
  }

  it('breaks a tie of equal timestamps by the key, so no row is read twice or skipped across a page boundary', async () => {
    // Ids 2, 4, 5 and 7 share the instant; 1 is earlier; 3 and 6 have none and come last.
    expect(await ids('asc', 2)).toEqual([1, 2, 4, 5, 7, 3, 6]);
    expect(await ids('asc', 1)).toEqual([1, 2, 4, 5, 7, 3, 6]);
    expect(await ids('desc', 3)).toEqual([7, 5, 4, 2, 1, 6, 3]);
  });
});

describe.each(drivers)('a page ordered by a secret column on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const accounts: ModuleDefinition[] = [
      ...modules,
      { name: 'accounts', migrations: new URL('./__fixtures__/migrations/accounts/', import.meta.url) },
    ];

    await new Migrator(appOf(accounts, workspaceTempDir('marmeon-pagination-')), connections).migrate();
  }, 60_000);
  afterAll(() => close());

  const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => undefined,
      (error: unknown) => error,
    );

  it('sends an order by a secret column that is not selected, with nullsLast as without: the rows carry no secret column', async () => {
    await connections
      .get<any>()
      .insertInto('accounts')
      .values({ email: 'ada@example.com', password: HASH, totp_secret: 'JBSWY3DP' })
      .execute();
    for (const read of [
      (q: any) => q.orderBy('totp_secret'),
      (q: any) => q.orderBy('totp_secret', (o: any) => o.asc().nullsLast()),
    ]) {
      const rows = await read(connections.get<any>().selectFrom('accounts').select(['id', 'email'])).execute();

      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]).sort()).toEqual(['email', 'id']);
    }
  });

  it('refuses an order whose subquery reads a secret column with D9, with nullsLast as without', async () => {
    const leak = (eb: any) => eb.selectFrom('accounts as other').select('other.totp_secret').limit(1);
    const accounts = () => connections.get<any>().selectFrom('accounts').select('id');
    const plain = await failure(accounts().orderBy(leak).execute());
    const withNulls = await failure(
      accounts()
        .orderBy(leak, (o: any) => o.asc().nullsLast())
        .execute(),
    );

    expect((plain as Error).message).toMatch(/^\[marmeon:D9\] /);
    expect((withNulls as Error).message).toBe((plain as Error).message);
  });
});

describe('the page of a request', () => {
  it("comes from the route's parsed query alone — pageQuery() in its schema, paginate(ctx.query); nothing reads the search params", async () => {
    expect(Object.keys(await import('./index.ts'))).not.toContain('paginationFrom');
  });
});

describe.each(drivers)('pages by keyset along an order of its own on %s', (driver) => {
  interface Tables {
    items: { id: number; rank: number | null; label: string | null };
    events: { id: number; happened: string; serial: string };
  }
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<Tables>;
  const encrypter = testEncrypter();
  const directions = ['asc', 'desc'] as const;
  const places = ['first', 'last'] as const;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    const schema = migratorConnection(connections).schema;

    await schema
      .createTable('items')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('rank', 'integer')
      .addColumn('label', 'varchar(20)')
      .execute();
    await schema
      .createTable('events')
      .addColumn('id', 'integer', (c) => c.primaryKey())
      .addColumn('happened', driver === 'pgsql' ? sql`timestamptz(6)` : driver === 'mysql' ? sql`datetime(6)` : sql`text`)
      .addColumn('serial', 'bigint')
      .execute();
    db = connections.get<Tables>();
    const ranks = [2, null, 1, 2, null, 3, 1, 2, null];
    const labels = ['b', 'a', null, null, 'c', 'a', 'a', 'b', null];

    await db
      .insertInto('items')
      .values(ranks.map((rank, index) => ({ id: index + 1, rank, label: labels[index]! })))
      .execute();
    // Microseconds and integers above 2^53 that a number or a Date cannot tell apart.
    await db
      .insertInto('events')
      .values(
        [3, 1, 5, 2, 4, 6].map((step, index) => ({
          id: index + 1,
          happened: `2026-03-01 10:00:00.00000${step}`,
          serial: `900719925474099${step}`,
        })),
      )
      .execute();
  }, 60_000);
  afterAll(() => close());

  async function walk<O extends Record<string, unknown> & { id: number }>(
    query: Parameters<typeof keysetPage<Tables, keyof Tables, O>>[0],
    order: readonly KeysetItem[],
    rows: number,
  ): Promise<number[]> {
    const context = ownOrderContext(
      'items',
      order.map((item) => ({ ...item, label: item.name })),
    );
    const seen: number[] = [];
    let cursor: string | null = null;

    do {
      const page: { data: O[]; meta: { nextCursor: string | null } } = await keysetPage(query, order, {
        cursor,
        perPage: 1,
        encrypter,
        context,
        name: 'items',
      });

      seen.push(...page.data.map((row) => row.id));
      cursor = page.meta.nextCursor;
      expect(seen.length, 'paging never ends').toBeLessThanOrEqual(rows);
    } while (cursor);

    return seen;
  }

  it('orders by items of opposite directions, NULLs first or last in each', async () => {
    for (const direction of directions) {
      for (const rankNulls of places) {
        for (const labelNulls of places) {
          const other = direction === 'asc' ? 'desc' : 'asc';
          const order: KeysetItem[] = [
            { name: 'rank', direction, nulls: rankNulls },
            { name: 'label', direction: other, nulls: labelNulls },
            { name: 'id', direction: 'asc', nulls: 'last' },
          ];
          const whole = await db
            .selectFrom('items')
            .select('id')
            .orderBy('rank', (o) => (rankNulls === 'first' ? o[direction]().nullsFirst() : o[direction]().nullsLast()))
            .orderBy('label', (o) => (labelNulls === 'first' ? o[other]().nullsFirst() : o[other]().nullsLast()))
            .orderBy('id')
            .execute();

          expect(
            await walk(db.selectFrom('items').select(['id', 'rank', 'label']), order, 9),
            `${direction} ${rankNulls} ${labelNulls}`,
          ).toEqual(whole.map((row) => row.id));
        }
      }
    }
  });

  // SQLite keeps the native value: a cast there loses digits of a real.
  it.runIf(driver !== 'sqlite')('goes on from a position held as text, without losing digits', async () => {
    const asText = (column: 'happened' | 'serial') =>
      sql<string>`cast(${sql.ref(column)} as ${sql.raw(driver === 'mysql' ? 'char' : 'text')})`;

    for (const column of ['happened', 'serial'] as const) {
      for (const direction of directions) {
        const query = db.selectFrom('events').select(['id', asText(column).as('position')]);
        const order: KeysetItem[] = [
          { name: column, direction, nulls: 'last', held: 'position' },
          { name: 'id', direction, nulls: 'last' },
        ];
        const ascending = [2, 4, 1, 5, 3, 6];

        expect(await walk(query, order, 6), `${column} ${direction}`).toEqual(
          direction === 'asc' ? ascending : ascending.toReversed(),
        );
      }
    }
  });

  it('takes a cursor of its own order and name only', async () => {
    const order: KeysetItem[] = [
      { name: 'rank', direction: 'asc', nulls: 'last' },
      { name: 'id', direction: 'asc', nulls: 'last' },
    ];
    const labelled = order.map((item) => ({ ...item, label: item.name }));
    const context = ownOrderContext('items', labelled);
    const query = db.selectFrom('items').select(['id', 'rank']);
    const page = (cursor: string | null, under: string) =>
      keysetPage(query, order, { cursor, perPage: 1, encrypter, context: under, name: 'items' });
    const own = (await page(null, context)).meta.nextCursor!;

    expect((await page(own, context)).data).toHaveLength(1);
    const others = [
      ownOrderContext('other', labelled),
      ownOrderContext('items', [{ ...labelled[0]!, direction: 'desc' }, labelled[1]!]),
      ownOrderContext('items', [{ ...labelled[0]!, nulls: 'first' }, labelled[1]!]),
      ownOrderContext('items', [{ ...labelled[0]!, label: 'label' }, labelled[1]!]),
    ];

    for (const other of others) await expect(page(own, other), other).rejects.toBeInstanceOf(InvalidCursorError);
    const plain = await cursorPaginate(query, { column: 'rank', perPage: 1, encrypter, name: 'items' });

    await expect(page(plain.meta.nextCursor, context)).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      cursorPaginate(query, { column: 'rank', perPage: 1, encrypter, name: 'items', cursor: own }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('refuses to go on from a position that does not move', async () => {
    const order: KeysetItem[] = [{ name: 'id', direction: 'asc', nulls: 'last', held: 'position' }];
    const context = ownOrderContext('items', [{ label: 'id', direction: 'asc', nulls: 'last' }]);
    const query = db.selectFrom('items').select(['id', sql<number>`0`.as('position')]);
    const page = (cursor: string | null) => keysetPage(query, order, { cursor, perPage: 2, encrypter, context, name: 'items' });
    const first = await page(null);

    await expect(page(first.meta.nextCursor)).rejects.toThrow(
      '"items": paging does not move, the position after the rows read is the one they were read from. Order by columns that hold the same value on every run.',
    );
  });

  it('builds a context no label or name can be read into another', () => {
    const item = { direction: 'asc', nulls: 'last' } as const;

    expect(ownOrderContext('a:own:b', [{ ...item, label: 'x' }])).toBe('marmeon:cursor@a%3Aown%3Ab:own:asc:last:x');
    expect(ownOrderContext('t', [{ ...item, label: 'x,asc:last:y' }])).not.toBe(
      ownOrderContext('t', [
        { ...item, label: 'x' },
        { ...item, label: 'y' },
      ]),
    );
  });
});
