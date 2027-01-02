import type { Gate } from '@marmeon/auth';
import { Connections, secret, sql, type Connection } from '@marmeon/database';
import { parseQuery } from '@marmeon/router';
import { afterEach, describe, expect, it } from 'vitest';
import { ansi, drivers, endpoint, ORDERED, tableApp, type TableTestApp, type TestDriver } from './__fixtures__/app.ts';
import { column, defineTable, type DataTable } from './define.ts';
import { openTable, type RowServices } from './rows.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

let open: TableTestApp | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

const ADA = 1; // admin of team 1: sees e-mails
const ALAN = 2; // member of team 1

async function app(driver: TestDriver): Promise<TableTestApp> {
  open = await tableApp(driver);

  return open;
}

type Query = Readonly<Record<string, string>>;
type Tables = { readonly offset: DataTable; readonly cursor: DataTable };

const search = (query: Query) => {
  const text = new URLSearchParams(query).toString();

  return text ? `?${text}` : '';
};

interface Props {
  rows: ({ id: number } & Record<string, unknown>)[];
  columns: { name: string; sort: string | null }[];
  sort: { column: string; direction: string } | null;
  state: Record<string, string>;
  ownOrder?: true;
  exports: { url: string }[];
  page: { nextCursor?: string | null };
}

async function props(table: DataTable, user: number, query: Query = {}): Promise<{ status: number; table: Props }> {
  const response = await open!.request(`/teams/1/${table.definition.name}${search(query)}`, { user });

  return {
    status: response.status,
    table: response.status === 200 ? ((await response.json()) as { table: Props }).table : (undefined as never),
  };
}

const pageIds = async (table: DataTable, user = ADA, query: Query = {}) => {
  const { status, table: data } = await props(table, user, query);

  expect(status).toBe(200);

  return data.rows.map((row) => row.id);
};

/** Every page of a cursor table, following `nextCursor` for at most 10 pages. */
async function cursorIds(table: DataTable, user = ADA, query: Query = {}): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < 10; page++) {
    const { status, table: data }: { status: number; table: Props } = await props(table, user, {
      ...query,
      ...(cursor ? { cursor } : {}),
    });

    expect(status).toBe(200);
    ids.push(...data.rows.map((row) => row.id));
    cursor = data.page.nextCursor ?? null;
    if (cursor === null) return ids;
  }

  throw new Error(`paging never ends: ${ids.join()}`);
}

async function csvText(table: DataTable, user = ADA, query: Query = {}, name = 'csv') {
  const response = await open!.request(`${endpoint(table, 'export', name)}${search(query)}`, { user });

  expect(response.status).toBe(200);

  return response.text();
}

/** The first cell of each line under the heading. */
const csvIds = (text: string) =>
  text
    .split('\r\n')
    .slice(1)
    .filter((line) => line !== '')
    .map((line) => Number(line.split(',')[0]!.replaceAll('"', '')));

const fileIds = async (table: DataTable, user = ADA, query: Query = {}, name = 'csv') =>
  csvIds(await csvText(table, user, query, name));

async function bulkIds(table: DataTable, user = ADA, query: Query = {}): Promise<number[]> {
  const { recorder } = open!;

  recorder.batches.length = 0;
  const response = await open!.request(endpoint(table, 'bulk', 'touch'), {
    method: 'POST',
    user,
    action: true,
    json: { all: true, query },
  });

  expect(response.status, await response.text()).toBe(200);

  return (recorder.batches.at(-1) ?? []) as number[];
}

/** The four paths to a table's rows: offset page, cursor pages, "all matching" and the CSV file. */
async function paths(tables: Tables, user = ADA, query: Query = {}) {
  return {
    page: await pageIds(tables.offset, user, query),
    cursor: await cursorIds(tables.cursor, user, query),
    all: await bulkIds(tables.offset, user, query),
    csv: await fileIds(tables.offset, user, query),
    cursorCsv: await fileIds(tables.cursor, user, query),
  };
}

/** Alan, who may not see e-mails, gets the default sort on every path, and the props say so. */
async function hides(tables: Tables, ids: readonly number[]) {
  expect(await paths(tables, ALAN)).toEqual(everywhere(ids));
  for (const table of [tables.offset, tables.cursor]) {
    const { table: data } = await props(table, ALAN);

    expect(data.sort).toEqual({ column: 'name', direction: 'asc' });
    expect(Object.keys(data)).not.toContain('ownOrder');
  }
}

const everywhere = (ids: readonly number[]) => ({ page: ids, cursor: ids, all: ids, csv: ids, cursorCsv: ids });

/** The paths of an order a cursor cannot hold: the offset page and "all" in it, the cursor table and every file in the default sort. */
const unheld = (own: readonly number[], sorted: readonly number[]) => ({ ...everywhere(sorted), page: own, all: own });

describe.each(drivers)("a base query's orderBy() is the table's order while ?sort= names none (%s)", (driver) => {
  describe.each([
    ['with a defaultSort', ORDERED.newest],
    ['with an implicit default sort', ORDERED.implicit],
  ])('%s', (_name, tables) => {
    it('orders every path by it, and by the chosen column alone', async () => {
      await app(driver);
      expect(await paths(tables)).toEqual(everywhere([4, 3, 2, 1]));
      expect(await paths(tables, ADA, { sort: 'name' })).toEqual(everywhere([1, 2, 4, 3]));
      expect(await paths(tables, ADA, { sort: '-name' })).toEqual(everywhere([3, 4, 2, 1]));
    });
  });

  it('keeps the order with a filter', async () => {
    await app(driver);
    expect(await paths(ORDERED.newest, ADA, { 'filter[role]': 'member' })).toEqual(everywhere([4, 3, 2]));
  });

  it('says in the props that no column is chosen, and keeps a chosen default sort in the state', async () => {
    await app(driver);
    for (const table of [ORDERED.newest.offset, ORDERED.newest.cursor]) {
      const { table: own } = await props(table, ADA);

      expect(own.sort).toBeNull();
      expect(own.columns.map((entry) => entry.sort)).toEqual([null, null]);
      expect(own.ownOrder).toBe(true);
      expect(own.state).toEqual({});
      expect(own.exports[0]!.url).not.toContain('sort');
      const { table: chosen } = await props(table, ADA, { sort: 'name' });

      expect(chosen.sort).toEqual({ column: 'name', direction: 'asc' });
      expect(chosen.state).toEqual({ sort: 'name' });
      expect(chosen.exports[0]!.url).toContain('sort=name');
      const response = await open!.request(chosen.exports[0]!.url, { user: ADA });

      expect(csvIds(await response.text())).toEqual([1, 2, 4, 3]);
      expect(await bulkIds(table, ADA, chosen.state)).toEqual([1, 2, 4, 3]);
    }
  });

  it('leaves the props of a table without orderBy() as they were', async () => {
    await app(driver);
    const response = await open!.request('/teams/1/members?sort=name', { user: ADA });
    const { members } = (await response.json()) as { members: Props };

    expect(members.state).toEqual({});
    expect(Object.keys(members)).not.toContain('ownOrder');
    expect(members.sort).toEqual({ column: 'name', direction: 'asc' });
  });

  const nulls = driver === 'pgsql';

  it.each([
    ['asc', ORDERED.seenAsc, nulls ? [1, 3, 2, 4] : [2, 4, 1, 3]],
    ['desc', ORDERED.seenDesc, nulls ? [4, 2, 3, 1] : [3, 1, 4, 2]],
    ['desc nullsLast()', ORDERED.seenDescLast, [3, 1, 4, 2]],
    ['asc nullsFirst()', ORDERED.seenAscFirst, [2, 4, 1, 3]],
  ] as const)("puts NULLs of %s where the page's order puts them, on every path", async (_name, tables, ids) => {
    await app(driver);
    expect(await paths(tables)).toEqual(everywhere(ids));
  });

  it('orders by several items, and stops at the key', async () => {
    await app(driver);
    expect(await paths(ORDERED.two)).toEqual(everywhere([1, 4, 3, 2]));
    expect(await paths(ORDERED.byKey)).toEqual(everywhere([4, 3, 2, 1]));
  });

  it("breaks ties by the key in the last item's direction", async () => {
    await app(driver);
    await open!.connections.get().updateTable('members').set({ created_at: '2026-01-01 00:00:00' }).execute();
    expect(await paths(ORDERED.newest)).toEqual(everywhere([4, 3, 2, 1]));
    expect(await paths(ORDERED.oldest)).toEqual(everywhere([1, 2, 3, 4]));
  });

  it('orders by a value the query selects, also when the file leaves it out, and by a selected aggregate', async () => {
    await app(driver);
    expect(await paths(ORDERED.size)).toEqual(everywhere([2, 1]));
    expect(await fileIds(ORDERED.size.offset, ADA, {}, 'bare')).toEqual([2, 1]);
    expect(await fileIds(ORDERED.size.cursor, ADA, {}, 'bare')).toEqual([2, 1]);
    expect(await paths(ORDERED.grouped)).toEqual(everywhere([2, 1]));
  });

  it('keeps a column the table does not define out of rows, file and cursor', async () => {
    await app(driver);
    const { table } = await props(ORDERED.newest.cursor, ADA);

    expect(table.rows.map((row) => Object.keys(row).sort())).toEqual([
      ['can', 'id', 'name'],
      ['can', 'id', 'name'],
    ]);
    const text = await csvText(ORDERED.newest.offset);

    expect(text.split('\r\n')[0]).toMatch(/^"?id"?,"?name"?$/);
    expect(text).not.toContain('2026');
    const body = JSON.stringify(table);

    expect(body).toContain('Edsger');
    expect(body).not.toMatch(/__marmeon|2026/);
    expect(Buffer.from(table.page.nextCursor!, 'base64url').toString('latin1')).not.toContain('2026');
  });

  it('does not order a user by a column they may not see', async () => {
    await app(driver);
    expect(await paths(ORDERED.hidden)).toEqual(everywhere([3, 4, 2, 1]));
    open!.queries.length = 0;
    expect(await paths(ORDERED.hidden, ALAN)).toEqual(everywhere([1, 2, 4, 3]));
    const statements = open!.queries.map((query) => ansi(query.sql)).filter((text) => text.includes('from "members"'));

    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter((text) => text.includes('"email"'))).toEqual([]);
    for (const table of [ORDERED.hidden.offset, ORDERED.hidden.cursor]) {
      const { table: data } = await props(table, ALAN);

      expect(data.sort).toEqual({ column: 'name', direction: 'asc' });
      expect(Object.keys(data)).not.toContain('ownOrder');
    }
  });

  it('does not order a user by a selected value they may not see, on any path or by key', async () => {
    await app(driver);
    expect(await paths(ORDERED.hiddenSize)).toEqual(everywhere([2, 1]));
    expect(await paths(ORDERED.hiddenSize, ALAN)).toEqual(everywhere([1, 2]));
    for (const [kind, name, body] of [
      ['bulk', 'touch', { keys: [1] }],
      ['action', 'deactivate', { key: 1 }],
    ] as const) {
      const response = await open!.request(endpoint(ORDERED.hiddenSize.offset, kind, name), {
        method: 'POST',
        user: ALAN,
        action: true,
        json: body,
      });

      expect(response.status, await response.text()).toBe(200);
    }
  });

  it('never selects a column the schema does not list (a secret one)', async () => {
    await app(driver);
    const secretive = (query: (db: Connection<any>) => unknown) =>
      defineTable({
        name: 'secretive',
        query: query as never,
        key: 'members.id',
        columns: { name: column('members.name' as never).sortable() },
        pagination: { perPage: 10, cursor: true },
      });
    const Secretive = secretive((db) => db.selectFrom('members').orderBy('members.password' as never));
    const columns = ['id', 'team_id', 'name', 'email', 'role', 'created_at', 'last_seen_at', 'active'];
    const services: RowServices = {
      db: open!.application.container.make(Connections).get(),
      gate: () => undefined as unknown as Gate,
      resolve: (Class) => open!.application.container.make(Class),
      metadata: () => ({
        fresh: true,
        relations: { get: () => undefined },
        columns: { get: (table) => (table === 'members' ? columns : undefined) },
        primaryKeys: { get: () => ['id'] },
        types: { get: () => undefined },
      }),
      translator: () => undefined,
    };
    const matching = async (table: ReturnType<typeof secretive>) =>
      (await (await openTable(services, table.definition, {} as never)).view()).matching([]);

    // A table named with its schema is looked up by its bare name, and an alias of the secret column is that column.
    for (const query of [
      (db: Connection<any>) => db.selectFrom('public.members' as never).orderBy('members.password' as never),
      (db: Connection<any>) =>
        db
          .selectFrom('members')
          .select('members.password as v' as never)
          .orderBy('v' as never),
      (db: Connection<any>) =>
        db
          .selectFrom(
            db
              .selectFrom('members')
              .select((eb) => ['members.id', 'members.name', secret(eb as never, 'members.password' as never)] as never)
              .as('rows'),
          )
          .orderBy('rows.password' as never),
      (db: Connection<any>) =>
        db
          .with('held', (inner) =>
            inner
              .selectFrom('members')
              .select((eb) => ['members.id', 'members.name', secret(eb as never, 'members.password' as never)] as never),
          )
          .selectFrom('held' as never)
          .orderBy('held.password' as never),
      (db: Connection<any>) =>
        db
          .with('held', (inner) =>
            inner
              .selectFrom('members')
              .select((eb) => ['members.id', 'members.name', secret(eb as never, 'members.password' as never)] as never),
          )
          .selectFrom(
            db
              .selectFrom('held' as never)
              .selectAll()
              .as('rows'),
          )
          .orderBy('rows.password' as never),
      // Renamed by a second with(), and a with() whose name differs from the table's only by case.
      (db: Connection<any>) =>
        db
          .with('held', (inner) =>
            inner
              .selectFrom('members')
              .select((eb) => ['members.id', 'members.name', secret(eb as never, 'members.password' as never)] as never),
          )
          .with('renamed', (inner) =>
            inner.selectFrom('held' as never).select(['held.id', 'held.name', 'held.password as pw'] as never),
          )
          .selectFrom('renamed' as never)
          .orderBy('renamed.pw' as never),
      (db: Connection<any>) =>
        db
          .with('MEMBERS', (inner) => inner.selectFrom('teams').select('teams.id'))
          .selectFrom('members')
          .orderBy('members.password' as never),
    ])
      expect(await (await matching(secretive(query))).ownOrder()).toBe(false);
    const matched = await matching(Secretive);

    expect(await matched.ownOrder()).toBe(false);
    const pages = await matched.pages();

    expect(pages.sort).toEqual({ column: 'name', direction: 'asc' });
    const result = await pages.read({
      cursor: undefined,
      perPage: 10,
      encrypter: { encrypt: async (text) => text, decrypt: async (text) => text },
      name: 'secretive',
    });

    expect(result.data.map((row) => row.name)).toEqual(['Ada', 'Alan', 'Edsger', 'Grace', 'Mallory']);
  });

  it('uses an order it cannot hold on an offset page only, and on no path of a cursor table', async () => {
    await app(driver);
    expect(await pageIds(ORDERED.raw.offset)).toEqual([3, 4, 2, 1]);
    expect(await bulkIds(ORDERED.raw.offset)).toEqual([3, 4, 2, 1]);
    expect(await fileIds(ORDERED.raw.offset)).toEqual([1, 2, 4, 3]);
    expect(await cursorIds(ORDERED.raw.cursor)).toEqual([1, 2, 4, 3]);
    expect(await bulkIds(ORDERED.raw.cursor)).toEqual([1, 2, 4, 3]);
    expect(await fileIds(ORDERED.raw.cursor)).toEqual([1, 2, 4, 3]);
    expect((await props(ORDERED.raw.offset, ADA)).table.sort).toBeNull();
    const { table } = await props(ORDERED.raw.cursor, ADA);

    expect(table.sort).toEqual({ column: 'name', direction: 'asc' });
    expect(Object.keys(table)).not.toContain('ownOrder');
  });

  it('keeps the rows of a distinct() query, whose file takes the default sort', async () => {
    await app(driver);
    expect(await pageIds(ORDERED.distinct.offset)).toEqual([3, 4, 2, 1]);
    expect(await fileIds(ORDERED.distinct.offset)).toEqual([1, 2, 4, 3]);
  });

  it('reads a union with an order as before', async () => {
    await app(driver);
    expect(await cursorIds(ORDERED.union)).toEqual([1, 2, 3, 4]);
    expect(await fileIds(ORDERED.union)).toEqual([1, 2, 3, 4]);
  });

  it('keeps the rows a limit() chose with the order', async () => {
    await app(driver);
    expect(await cursorIds(ORDERED.limit.cursor)).toEqual([4, 3]);
    expect(await fileIds(ORDERED.limit.cursor)).toEqual([4, 3]);
    expect(await cursorIds(ORDERED.limit.cursor, ADA, { sort: '-name' })).toEqual([3, 4]);
    expect(await fileIds(ORDERED.limit.cursor, ADA, { sort: '-name' })).toEqual([3, 4]);
    expect((await props(ORDERED.limit.offset, ADA)).status).toBe(500);
  });

  it.runIf(driver === 'pgsql')('keeps the rows distinctOn() chose, whatever the sort', async () => {
    await app(driver);
    expect(await paths(ORDERED.distinctOn)).toEqual(everywhere([1, 4]));
    expect(await paths(ORDERED.distinctOn, ADA, { sort: '-name' })).toEqual(everywhere([4, 1]));
  });

  it.runIf(driver !== 'sqlite')('pages on through equal times with microseconds', async () => {
    await app(driver);
    const db = open!.connections.get();

    await (
      driver === 'pgsql'
        ? sql`alter table members alter column created_at type timestamptz(6)`
        : sql`alter table members modify created_at datetime(6) not null`
    ).execute(db);
    await db.updateTable('members').set({ created_at: '2026-01-01 00:00:00.123456' }).execute();
    expect(await cursorIds(ORDERED.newest.cursor)).toEqual([4, 3, 2, 1]);
  });

  it('writes every row once and in order over more than one batch', async () => {
    await app(driver);
    await open!.insert(
      Array.from({ length: 501 }, (_, index) => ({
        id: 100 + index,
        team_id: 1,
        name: `Member ${index}`,
        email: `m${index}@example.com`,
        role: 'member',
        created_at: index % 2 ? '2026-04-01 00:00:00' : `2026-05-01 00:${String(index % 60).padStart(2, '0')}:00`,
        last_seen_at: null,
      })),
    );
    const expected = await open!.connections
      .get()
      .selectFrom('members')
      .select('id')
      .where('team_id', '=', 1)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();

    expect(expected).toHaveLength(505);
    expect(await fileIds(ORDERED.newest.offset)).toEqual(expected.map((row) => row.id));
  });

  it('does not order a user by a hidden column that a later item names', async () => {
    await app(driver);
    expect(await paths(ORDERED.laterHidden)).toEqual(everywhere([1, 3, 4, 2]));
    open!.queries.length = 0;
    await hides(ORDERED.laterHidden, [1, 2, 4, 3]);
    expect(open!.queries.map((query) => ansi(query.sql)).filter((text) => text.includes('"email"'))).toEqual([]);
  });

  it.each([
    ['selects as a value of its own', ORDERED.contact],
    ['computes a value from', ORDERED.computedContact],
  ])('does not order a user by a column that a hidden column %s', async (_name, tables) => {
    await app(driver);
    expect(await paths(tables)).toEqual(everywhere([3, 4, 2, 1]));
    await hides(tables, [1, 2, 4, 3]);
  });

  it.each([
    ['a subquery', ORDERED.subquery],
    ['raw SQL', ORDERED.rawHidden],
  ])('does not order a user by %s that may read a hidden column', async (_name, table) => {
    await app(driver);
    expect(await pageIds(table)).toEqual([3, 4, 2, 1]);
    expect(await pageIds(table, ALAN)).toEqual([1, 2, 4, 3]);
    expect(await bulkIds(table, ALAN)).toEqual([1, 2, 4, 3]);
    expect((await props(table, ALAN)).table.sort).toEqual({ column: 'name', direction: 'asc' });
  });

  it('keeps an order by a count for a user with a hidden column: a count is no raw SQL', async () => {
    await app(driver);
    expect(await paths(ORDERED.counted, ALAN)).toEqual(everywhere([2, 1]));
    expect((await props(ORDERED.counted.offset, ALAN)).table.ownOrder).toBe(true);
  });

  it.runIf(driver === 'pgsql')(
    'keeps the rows of a distinctOn() query in key order for a user the order hides from',
    async () => {
      await app(driver);
      expect(await pageIds(ORDERED.distinctOnHidden)).toEqual([3, 1]);
      expect(await pageIds(ORDERED.distinctOnHidden, ALAN)).toEqual([1, 3]);
      expect(await bulkIds(ORDERED.distinctOnHidden, ALAN)).toEqual([1, 3]);
      expect(await fileIds(ORDERED.distinctOnHidden, ALAN)).toEqual([1, 3]);
    },
  );

  it('keeps the rows a limit written as raw SQL chose with the order', async () => {
    await app(driver);
    expect(await cursorIds(ORDERED.rawLimit)).toEqual([4, 3]);
    expect(await fileIds(ORDERED.rawLimit)).toEqual([4, 3]);
    expect(await cursorIds(ORDERED.rawLimit, ADA, { sort: '-name' })).toEqual([3, 4]);
    expect(await fileIds(ORDERED.rawLimit, ADA, { sort: '-name' })).toEqual([3, 4]);
  });

  it('orders by a value only a file shows, on the page and by key too', async () => {
    await app(driver);
    expect(await paths(ORDERED.exportOnly)).toEqual(everywhere([2, 1]));
    const { table } = await props(ORDERED.exportOnly.offset, ADA);

    expect(table.rows.map((row) => Object.keys(row).sort())).toEqual([
      ['can', 'id', 'name'],
      ['can', 'id', 'name'],
    ]);
    for (const [kind, name, body] of [
      ['bulk', 'touch', { keys: [1] }],
      ['action', 'deactivate', { key: 1 }],
    ] as const) {
      const response = await open!.request(endpoint(ORDERED.exportOnly.offset, kind, name), {
        method: 'POST',
        user: ADA,
        action: true,
        json: body,
      });

      expect(response.status, await response.text()).toBe(200);
    }
  });

  it.each([
    ['a type', ORDERED.gaugeFlavor],
    ['another type', ORDERED.gaugeRatio],
    ['such a column under another name', ORDERED.gaugeAlias],
    ['such a column through a derived table', ORDERED.gaugeDerived],
  ])('takes the default sort on a cursor table ordered by %s a cursor cannot hold', async (_name, tables) => {
    await app(driver);
    expect(await cursorIds(tables.cursor)).toEqual([2, 4, 1, 3]);
    expect(await fileIds(tables.cursor)).toEqual([2, 4, 1, 3]);
    const { table } = await props(tables.cursor, ADA);

    expect(table.sort).toEqual({ column: 'name', direction: 'asc' });
    expect(Object.keys(table)).not.toContain('ownOrder');
  });

  it('goes on from integers above 2^53 without losing a digit', async () => {
    await app(driver);
    expect(await paths(ORDERED.gaugeBig)).toEqual(everywhere([3, 1, 4, 2]));
  });

  it('takes a cursor of its own order only', async () => {
    await app(driver);
    const table = ORDERED.byUser;
    const cursor = (await props(table, ADA)).table.page.nextCursor!;

    expect((await props(table, ADA, { cursor })).status).toBe(200);
    // Another user, another order.
    expect((await props(table, ALAN, { cursor })).status).toBe(400);
    expect((await props(table, ADA, { cursor, sort: 'name' })).status).toBe(400);
  });

  it('sees a hidden column also where a plugin renames it', async () => {
    await app(driver);
    expect(await paths(ORDERED.renamed)).toEqual(everywhere(driver === 'pgsql' ? [4, 2, 3, 1] : [3, 1, 4, 2]));
    await hides(ORDERED.renamed, [1, 2, 4, 3]);
  });

  it('tells the export recorder no sort in the own order, and the chosen one otherwise', async () => {
    await app(driver);
    await fileIds(ORDERED.newest.offset);
    await fileIds(ORDERED.newest.offset, ADA, { sort: 'name' });
    expect(open!.recorder.exports.map(([info]) => info.state.sort)).toEqual([undefined, { column: 'name', direction: 'asc' }]);
  });

  it('ends the order at the key: what follows it orders nothing', async () => {
    await app(driver);
    expect(await cursorIds(ORDERED.stopAtKey)).toEqual([4, 3, 2, 1]);
    expect(await fileIds(ORDERED.stopAtKey)).toEqual([4, 3, 2, 1]);
  });

  it.each([['the name of a column of the table', ORDERED.aliasName]])('orders by %s', async (_name, tables) => {
    await app(driver);
    expect(await paths(tables)).toEqual(everywhere([4, 3, 2, 1]));
  });

  it('orders by a column of a with() table, except on MySQL, where its type cannot be read', async () => {
    await app(driver);
    expect(await paths(ORDERED.cte)).toEqual(driver === 'mysql' ? unheld([4, 3, 2, 1], [1, 2, 4, 3]) : everywhere([4, 3, 2, 1]));
  });

  it.runIf(driver === 'mysql')('takes the default sort where a float is ordered through a with()', async () => {
    await app(driver);
    expect(await cursorIds(ORDERED.gaugeWith)).toEqual([2, 4, 1, 3]);
    expect(await fileIds(ORDERED.gaugeWith)).toEqual([2, 4, 1, 3]);
    expect(Object.keys((await props(ORDERED.gaugeWith, ADA)).table)).not.toContain('ownOrder');
  });

  it("reads a with() of a table's name as that with(), not as the table", async () => {
    await app(driver);
    expect(await paths(ORDERED.withShadow)).toEqual(
      driver === 'mysql' ? unheld([4, 3, 2, 1], [1, 2, 4, 3]) : everywhere([4, 3, 2, 1]),
    );
  });

  it.each([
    ['a derived table holds under another name', ORDERED.derivedTwin],
    ['a derived table computes with raw SQL', ORDERED.derivedRaw],
    ['a second alias of its table reads', ORDERED.secondAlias],
    ['a with() holds under another name', ORDERED.withTwin],
    ['a direction written as raw SQL names', ORDERED.rawDirection],
    ['raw SQL computes beside it', ORDERED.rawValue],
    ['a value of another name, ordered by that name', ORDERED.byHiddenName],
    ['goes by the name the order writes', ORDERED.hiddenName],
    ['goes by the name the order writes, which is no column of the source', ORDERED.hiddenAlias],
    ['a derived table holds, beside the table itself', ORDERED.derivedNames],
    ['a derived table holds under a name without a table', ORDERED.derivedBare],
    ['a value read out of a with() may read', ORDERED.withValue],
    ['raw SQL computes beside another hidden column', ORDERED.rawBesideHidden],
    ['a derived table holds, ordered by a name without a table', ORDERED.bareValue],
    ['a joined derived table holds', ORDERED.joinedValue],
    ['a value out of a derived table may read', ORDERED.derivedValue],
  ])('does not order a user by a hidden column that %s', async (_name, tables) => {
    await app(driver);
    await hides(tables, [1, 2, 4, 3]);
  });

  it('takes the default sort on the page and the file where a column only a file has goes by the ordered name', async () => {
    await app(driver);
    expect(await paths(ORDERED.exportName)).toEqual(everywhere([1, 2, 4, 3]));
  });

  it('pages by a column that the query selects itself', async () => {
    await app(driver);
    expect(await paths(ORDERED.selectsColumn)).toEqual(everywhere([4, 3, 2, 1]));
  });

  it('keeps the order by a column only a file has under its own name', async () => {
    await app(driver);
    expect(await paths(ORDERED.exportSame)).toEqual(everywhere([4, 3, 2, 1]));
  });

  it.runIf(driver === 'pgsql')('does not order a user by a column a hidden value reads with the whole row', async () => {
    await app(driver);
    await hides(ORDERED.wholeRow, [1, 2, 4, 3]);
  });

  it.runIf(driver === 'sqlite')("reads a with() of a table's name in another case as that with()", async () => {
    await app(driver);
    await hides(ORDERED.withCase, [1, 2, 4, 3]);
  });

  it.runIf(driver === 'pgsql')('takes a chosen sort over a distinctOn() without an order', async () => {
    await app(driver);
    expect(await pageIds(ORDERED.distinctUnordered, ADA, { sort: 'name' })).toHaveLength(2);
  });

  it.each([
    ['a column of a self-join that the user sees', ORDERED.selfJoin, [3, 4, 2, 1]],
    ['a column the table does not define', ORDERED.undefinedColumn, [4, 3, 2, 1]],
    ['a column beside a hidden count', ORDERED.besideCount, [4, 3, 2, 1]],
  ])('keeps an order by %s for a user with a hidden column', async (_name, tables, ids) => {
    await app(driver);
    expect(await paths(tables, ALAN)).toEqual(everywhere(ids));
    expect((await props(tables.cursor, ALAN)).table.ownOrder).toBe(true);
  });

  it.each([
    ['modifyFront()', ORDERED.frontModifier],
    ['modifyEnd()', ORDERED.endModifier],
  ])('puts a chosen sort over the order a %s query keeps', async (_name, tables) => {
    await app(driver);
    expect(await paths(tables, ADA, { sort: 'name' })).toEqual(everywhere([1, 2, 4, 3]));
  });

  it.runIf(driver === 'pgsql')('keeps the rows a distinct on of modifyFront() chooses, under a chosen sort', async () => {
    await app(driver);
    const chosen = await pageIds(ORDERED.frontDistinct);

    expect(chosen).toHaveLength(2);
    expect((await pageIds(ORDERED.frontDistinct, ADA, { sort: 'name' })).toSorted()).toEqual(chosen.toSorted());
    expect((await bulkIds(ORDERED.frontDistinct, ADA, { sort: 'name' })).toSorted()).toEqual(chosen.toSorted());
  });

  it('does not rank the rows of a modifyEnd() query by a hidden column, on a page or in "all"', async () => {
    await app(driver);
    expect(await pageIds(ORDERED.endModifier.offset, ALAN)).toEqual([1, 2, 4, 3]);
    expect(await bulkIds(ORDERED.endModifier.offset, ALAN)).toEqual([1, 2, 4, 3]);
    expect(await fileIds(ORDERED.endModifier.offset, ALAN)).toEqual([1, 2, 4, 3]);
  });

  it.each([
    ['a value only a file shows', ORDERED.keptExportOnly, ADA, ['can', 'id', 'name']],
    ['a value the user may not see', ORDERED.keptHidden, ALAN, ['can', 'id', 'name']],
  ])('keeps %s in the order that chooses the rows, and out of them', async (_name, tables, user, fields) => {
    await app(driver);
    open!.queries.length = 0;
    for (const table of [tables.offset, tables.cursor]) {
      const { status, table: data } = await props(table, user, { sort: 'name' });

      expect(status, table.definition.name).toBe(200);
      expect(Object.keys(data.rows[0]!).sort()).toEqual(fields);
      expect((await csvText(table, user, { sort: 'name' })).split('\n')[1]).toBeDefined();
    }
    // No statement hands on all of the inner query's values.

    expect(open!.queries.map((query) => ansi(query.sql)).filter((text) => text.startsWith('select * from'))).toEqual([]);
  });

  it("keeps a named default sort in the page's query", async () => {
    const parsed = await parseQuery(ORDERED.newest.offset.query, new URLSearchParams('sort=name&page=1'));

    expect(parsed.canonical).toEqual({ sort: 'name' });
  });
});
