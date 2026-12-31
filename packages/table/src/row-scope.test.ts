import { join } from 'node:path';
import { Logger, type Application } from '@marmeon/core';
import { Connections, Migrator, Repository, sql, type Connection, type ConnectionOptions } from '@marmeon/database';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { tempDir, workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import {
  ansi,
  BOUNDED,
  drivers,
  endpoint,
  freshDatabase,
  GROUPED,
  ProtectedTable,
  ROLE_UNIONS,
  silent,
  tableApp,
  type TableTestApp,
  type TestDriver,
} from './__fixtures__/app.ts';
import { column, defineTable, filter, type DataTable } from './define.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

let open: TableTestApp | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await open?.close();
  open = undefined;
});

const ADA = 1; // admin of team 1: sees e-mails
const ALAN = 2; // member of team 1
const EDSGER = 4; // the protected table refuses him
const MALLORY = 9; // team 2

async function app(driver: TestDriver): Promise<TableTestApp> {
  open = await tableApp(driver);

  return open;
}

const search = (query: Readonly<Record<string, string>>) => {
  const text = new URLSearchParams(query).toString();

  return text ? `?${text}` : '';
};

/** The first cell of each line under the heading (quoted or not): the files of these tables start with the key. */
const csvIds = (text: string) =>
  text
    .split('\r\n')
    .slice(1)
    .filter((line) => line !== '')
    .map((line) => Number(line.split(',')[0]!.replaceAll('"', '')));

interface Read {
  readonly status: number;
  readonly ids: readonly number[];
}

/** What the page, the CSV export and the bulk action over all matching rows give one request. */
async function everyPath(table: DataTable, user: number, team: number, query: Readonly<Record<string, string>> = {}) {
  return {
    page: await pageRead(table, user, team, query),
    csv: await csvRead(table, user, team, query),
    bulk: await bulkAll(table, user, team, query),
  };
}

async function pageRead(
  table: DataTable,
  user: number,
  team: number,
  query: Readonly<Record<string, string>> = {},
): Promise<Read> {
  const response = await open!.request(`/teams/${team}/${table.definition.name}${search(query)}`, { user });
  const body = response.status === 200 ? ((await response.json()) as { table: { rows: { id: number }[] } }) : undefined;

  return { status: response.status, ids: body?.table.rows.map((row) => row.id) ?? [] };
}

async function csvRead(
  table: DataTable,
  user: number,
  team: number,
  query: Readonly<Record<string, string>> = {},
  name = 'csv',
): Promise<Read> {
  const response = await open!.request(`${endpoint(table, 'export', name, team)}${search(query)}`, { user });

  return { status: response.status, ids: response.status === 200 ? csvIds(await response.text()) : [] };
}

/** Posts to the bulk action `touch`, or to the row action — `ids` are the rows the handler was given by this call. */
async function post(table: DataTable, kind: 'action' | 'bulk', user: number, team: number, body: unknown) {
  const { recorder } = open!;

  recorder.batches.length = 0;
  recorder.deactivated.length = 0;
  const response = await open!.request(endpoint(table, kind, kind === 'action' ? 'deactivate' : 'touch', team), {
    method: 'POST',
    user,
    action: true,
    json: body,
  });
  const text = await response.text();

  return {
    status: response.status,
    ids: (kind === 'action' ? recorder.deactivated : (recorder.batches.at(-1) ?? [])) as number[],
    body: response.status === 200 ? (JSON.parse(text) as Record<string, unknown>) : undefined,
  };
}

async function bulkAll(
  table: DataTable,
  user: number,
  team: number,
  query: Readonly<Record<string, string>> = {},
): Promise<Read> {
  const { status, ids } = await post(table, 'bulk', user, team, { all: true, query });

  return { status, ids };
}

const sameEverywhere = (read: Awaited<ReturnType<typeof everyPath>>, ids: readonly number[]) => {
  expect(read.page).toEqual({ status: 200, ids });
  expect(read.csv).toEqual({ status: 200, ids });
  expect(read.bulk).toEqual({ status: 200, ids });
};

/** One call of one path. */
function call(
  table: DataTable,
  path: 'page' | 'file' | 'all matching' | 'keys' | 'action',
  query: Readonly<Record<string, string>>,
  key: number,
  user: number = ADA,
): Promise<{ status: number }> {
  if (path === 'page') return pageRead(table, user, 1, query);
  if (path === 'file') return csvRead(table, user, 1, query);
  if (path === 'all matching') return bulkAll(table, user, 1, query);

  return post(table, path === 'keys' ? 'bulk' : 'action', user, 1, path === 'keys' ? { keys: [key] } : { key });
}

const rowsRead = () =>
  open!.queries.map((query) => ansi(query.sql)).filter((sql) => sql.includes('from "members"') || sql.includes('from "teams"'));

/** Nothing of the table's rows was read, no handler ran, nothing was recorded. */
const nothingDone = () => {
  expect(open!.recorder.batches).toEqual([]);
  expect(open!.recorder.deactivated).toEqual([]);
  expect(open!.recorder.exports).toEqual([]);
  expect(rowsRead()).toEqual([]);
};

const everyPathRefuses = async (status: number, user: number, query: Readonly<Record<string, string>> = {}) => {
  open!.queries.length = 0;
  open!.recorder.batches.length = 0;
  const read = await everyPath(ProtectedTable, user, 1, query);

  expect(read).toEqual({ page: { status, ids: [] }, csv: { status, ids: [] }, bulk: { status, ids: [] } });
  nothingDone();
};

/** A refusal is a 500 whose log names the part, before any row is read. */
async function refused(part: string, call: () => Promise<{ status: number }>) {
  const logged = vi.spyOn(open!.application.container.make(Logger), 'error');

  open!.queries.length = 0;
  open!.recorder.batches.length = 0;
  open!.recorder.deactivated.length = 0;
  open!.recorder.exports.length = 0;
  expect((await call()).status).toBe(500);
  expect(JSON.stringify(logged.mock.calls)).toContain(part);
  nothingDone();
  logged.mockRestore();
}

const filtered = { 'filter[role]': 'member' };

/** Every call that adds a condition to the query. */
const narrowing = (table: DataTable, query: Readonly<Record<string, string>> = filtered) => [
  () => pageRead(table, ADA, 1, query),
  () => csvRead(table, ADA, 1, query),
  () => bulkAll(table, ADA, 1, query),
];
const byKey = (table: DataTable) => [
  () => post(table, 'bulk', ADA, 1, { keys: [4] }),
  () => post(table, 'action', ADA, 1, { key: 4 }),
];

describe.each(drivers)('a table holds its rows to one scope (%s)', (driver) => {
  describe('the same rows on the page, in the file and for "all matching"', () => {
    it("gives the user's team and never another's", async () => {
      await app(driver);
      sameEverywhere(await everyPath(ProtectedTable, ADA, 1), [1, 2, 3, 4]);
    });

    it('gives the other team its own row', async () => {
      await app(driver);
      sameEverywhere(await everyPath(ProtectedTable, MALLORY, 2), [9]);
    });

    it('narrows by a filter', async () => {
      await app(driver);
      sameEverywhere(await everyPath(ProtectedTable, ADA, 1, { 'filter[role]': 'member' }), [2, 3, 4]);
    });

    it('searches the columns the user sees, and only those', async () => {
      await app(driver);
      sameEverywhere(await everyPath(ProtectedTable, ADA, 1, { search: 'example.com' }), [1, 2, 3, 4]);
      sameEverywhere(await everyPath(ProtectedTable, ALAN, 1, { search: 'example.com' }), []);
    });

    it('refuses forged names before anything is read', async () => {
      await app(driver);

      const forged: Readonly<Record<string, string>>[] = [
        { 'filter[password]': 'x' },
        { 'filter[constructor]': 'x' },
        { sort: 'password' },
        { sort: 'members.name' },
      ];

      for (const query of forged) await everyPathRefuses(400, ADA, query);
    });

    it('refuses a sort by a hidden column', async () => {
      await app(driver);
      await everyPathRefuses(400, ALAN, { sort: 'email' });
    });

    it('refuses a hidden filter', async () => {
      await app(driver);
      await everyPathRefuses(400, ALAN, { 'filter[joined]': '2026-02-01..' });
      sameEverywhere(await everyPath(ProtectedTable, ADA, 1, { 'filter[joined]': '2026-02-01..' }), [2, 3, 4]);
    });

    it('refuses a user the table refuses', async () => {
      await app(driver);
      await everyPathRefuses(403, EDSGER);
    });

    it("leaves another team's key out of the chosen rows and answers a 404 to its row action", async () => {
      await app(driver);
      const chosen = await post(ProtectedTable, 'bulk', ADA, 1, { keys: [2, 9] });

      expect(chosen).toMatchObject({ status: 200, ids: [2], body: { done: 1, missing: 1 } });
      expect(await post(ProtectedTable, 'action', ADA, 1, { key: 9 })).toMatchObject({ status: 404, ids: [] });
    });

    it('never selects a hidden column, for the page or the file', async () => {
      const application = await app(driver);
      const page = await application.request('/teams/1/protected', { user: ALAN });
      const file = await application.request(endpoint(ProtectedTable, 'export', 'csv'), { user: ALAN });

      expect([page.status, file.status]).toEqual([200, 200]);
      const { table } = (await page.json()) as { table: { columns: { name: string }[]; rows: Record<string, unknown>[] } };
      const members = [
        [1, 'Ada'],
        [2, 'Alan'],
        [3, 'Grace'],
        [4, 'Edsger'],
      ] as const;

      expect(await file.text()).toBe(['"id","name"', ...members.map(([id, name]) => `"${id}","${name}"`), ''].join('\r\n'));
      expect(table.columns.map((entry) => entry.name)).toEqual(['id', 'name']);
      expect(table.rows).toEqual(members.map(([id, name]) => ({ id, name, can: { deactivate: true } })));
      expect(rowsRead().length).toBeGreaterThan(0);
      expect(rowsRead().filter((sql) => sql.includes('"email"'))).toEqual([]);
    });
  });

  describe('a base query the table cannot narrow', () => {
    it.each([
      // The search term matches one member the base query leaves out.
      ['limit', 'limit()', [1, 2], 'grace'],
      ['offset', 'limit() and offset()', [3, 4], 'ada'],
    ] as const)(
      'refuses an offset page, "all matching", keys and filters over %s(), and gives a plain export its rows',
      async (shape, bound, rows, term) => {
        const part = `its query has ${bound}`;

        await app(driver);
        const table = BOUNDED[shape];

        expect(await csvRead(table, ADA, 1)).toEqual({ status: 200, ids: rows });
        await refused(part, () => pageRead(table, ADA, 1));
        await refused(part, () => bulkAll(table, ADA, 1));
        for (const call of byKey(table)) await refused(part, call);
        for (const call of narrowing(table)) await refused(part, call);
        for (const call of narrowing(table, { search: term })) await refused(part, call);
      },
    );

    it('gives a cursor page over limit() its rows, and refuses it a filter', async () => {
      await app(driver);
      expect(await pageRead(BOUNDED.cursor, ADA, 1)).toEqual({ status: 200, ids: [1, 2] });
      await refused('its query has limit()', () => pageRead(BOUNDED.cursor, ADA, 1, filtered));
      // "All matching" sets its own limit, whatever the page pages by.
      await refused('its query has limit()', () => bulkAll(BOUNDED.cursor, ADA, 1));
    });

    // Only Postgres has `distinct on`.
    it.runIf(driver === 'pgsql')('gives the unfiltered reads over distinctOn() their rows', async () => {
      await app(driver);
      sameEverywhere(await everyPath(BOUNDED.distinctOn, ADA, 1), [1]);
    });

    it('refuses keys and filters over distinctOn()', async () => {
      await app(driver);
      for (const call of byKey(BOUNDED.distinctOn)) await refused('its query has distinctOn()', call);
      for (const call of narrowing(BOUNDED.distinctOn)) await refused('its query has distinctOn()', call);
    });

    it('refuses keys and filters over union()', async () => {
      await app(driver);
      for (const call of byKey(BOUNDED.union)) await refused('its query has union()', call);
      for (const call of narrowing(BOUNDED.union)) await refused('its query has union()', call);
    });

    it('gives the unfiltered file over union() its rows', async () => {
      await app(driver);
      expect(await csvRead(BOUNDED.union, ADA, 1)).toEqual({ status: 200, ids: [1, 2, 3, 4] });
    });

    // MySQL takes no expression in the order of a union, and sorting by a value the query selects is one there.
    it.runIf(driver !== 'mysql')('gives "all matching" over union() its rows', async () => {
      await app(driver);
      expect(await bulkAll(BOUNDED.union, ADA, 1)).toEqual({ status: 200, ids: [1, 2, 3, 4] });
    });

    it('holds every read to the rows of a bounded query taken as a derived table', async () => {
      await app(driver);
      sameEverywhere(await everyPath(BOUNDED.derived, ADA, 1), [1, 2]);
      sameEverywhere(await everyPath(BOUNDED.derived, ADA, 1, filtered), [2]);
      expect(await post(BOUNDED.derived, 'bulk', ADA, 1, { keys: [4] })).toMatchObject({
        status: 200,
        ids: [],
        body: { done: 0, missing: 1 },
      });
      expect(await post(BOUNDED.derived, 'action', ADA, 1, { key: 4 })).toMatchObject({ status: 404, ids: [] });
    });
  });

  describe('a distinct base query', () => {
    it("counts the file's own rows against the export's limit", async () => {
      const application = await app(driver);

      expect(await csvRead(BOUNDED.distinct, ADA, 1, {}, 'small')).toEqual({ status: 422, ids: [] });
      expect(application.recorder.exports).toEqual([]);
      expect(await csvRead(BOUNDED.distinct, ADA, 1, {}, 'csv')).toEqual({ status: 200, ids: [1, 2, 3, 4] });
      expect(application.recorder.exports.map(([info]) => info.rows)).toEqual([4]);
    });
  });
});

describe('rows.ts', () => {
  it('exports no class: openTable is the only value that makes one, and the rest are small helpers', async () => {
    expect(Object.keys(await import('./rows.ts')).sort()).toEqual(['fileColumnsOf', 'forbidden', 'keyNameOf', 'openTable']);
  });

  it('selects no column by name that the request may not see', async () => {
    const { openTable } = await import('./rows.ts');
    // Every policy says no, `viewEmails` among them. No query runs, so there is no database.
    const opened = await openTable(
      {
        db: {} as never,
        gate: () => ({ allows: async () => false }) as never,
        resolve: (() => undefined) as never,
        metadata: undefined,
        translator: () => undefined,
      },
      ProtectedTable.definition,
      { user: { id: ALAN } } as never,
    );
    const matched = await (await opened.view()).matching([]);

    await expect(async () => matched.rows(['email'])).rejects.toThrow(
      `Table "protected": the column 'email' is not visible to this request.`,
    );
  });
});

describe.each(drivers)('a grouped base query (%s)', (driver) => {
  // [the call, the table, what the refusal says, the path, the query]
  it.each([
    ...(['page', 'file', 'all matching'] as const).flatMap((path) => [
      [`a filter on a joined column, ${path}`, GROUPED.having, 'having()', path, { 'filter[role]': 'admin' }] as const,
      [`a search over a joined column, ${path}`, GROUPED.searchJoined, 'having()', path, { search: 'ada' }] as const,
      [`a has filter of a joined table, ${path}`, GROUPED.hasJoined, 'having()', path, { 'filter[team]': 'Team one' }] as const,
      [
        `a filter on the key's table, not grouped by its primary key, ${path}`,
        GROUPED.perTeam,
        'having()',
        path,
        { 'filter[role]': 'admin' },
      ] as const,
      [
        `an unqualified joined column, ${path}`,
        GROUPED.unqualified,
        driver === 'sqlite' ? 'groupBy()' : 'having()',
        path,
        { 'filter[role]': 'admin' },
      ] as const,
      [`an unqualified column of two froms, ${path}`, GROUPED.twoFroms, 'having()', path, { 'filter[role]': 'admin' }] as const,
      [`a primary key named in part, ${path}`, GROUPED.partOfKey, 'having()', path, { 'filter[note]': 'a' }] as const,
      [`a with() under a table's name, ${path}`, GROUPED.cte, 'having()', path, { 'filter[name]': 'Team two' }] as const,
    ]),
    // Postgres and MySQL (`ONLY_FULL_GROUP_BY`) refuse an undetermined key themselves; SQLite reads any row of the group.
    ...(driver === 'sqlite'
      ? [
          ...(['page', 'file', 'all matching'] as const).flatMap((path) => [
            [
              `an own filter, grouped by another column, ${path}`,
              GROUPED.byRole,
              'groupBy()',
              path,
              { 'filter[name]': 'Grace' },
            ] as const,
            [
              `a filter after having() alone, ${path}`,
              GROUPED.ungrouped,
              'having()',
              path,
              { 'filter[role]': 'member' },
            ] as const,
          ]),
          ['a chosen key, grouped by another column', GROUPED.byRole, 'groupBy()', 'keys', {}] as const,
          ['a row action, grouped by another column', GROUPED.byRole, 'groupBy()', 'action', {}] as const,
          ['a chosen key that names no table', GROUPED.unqualified, 'groupBy()', 'keys', {}] as const,
        ]
      : []),
  ])('refuses %s', async (_call, table, part, path, query) => {
    await app(driver);
    await refused(part, () => call(table, path, query, 3));
  });

  it.each([
    ['no filter', GROUPED.having, {}, [2]],
    ['a filter on an own column, over having()', GROUPED.having, { 'filter[name]': 'Team one' }, []],
    ['a filter on an own column that keeps the group', GROUPED.having, { 'filter[name]': 'Team two' }, [2]],
    ['a search over an own column, over having()', GROUPED.having, { search: 'two' }, [2]],
    ['a has filter of the own table, over having()', GROUPED.having, { 'filter[owns]': 'admin' }, [2]],
    ['a filter on a joined column without having()', GROUPED.plain, { 'filter[role]': 'member' }, [1]],
    ['no filter, a key the group determines', GROUPED.byName, {}, [2]],
    ['a filter, a key the group determines', GROUPED.byName, { 'filter[name]': 'Team two' }, [2]],
    ['a filter on an aliased key table', GROUPED.aliased, { 'filter[name]': 'Team two' }, [2]],
    ['a has filter of an aliased key table', GROUPED.aliased, { 'filter[owns]': 'admin' }, [2]],
    ['no filter, an unqualified key', GROUPED.unqualified, {}, [2]],
    ['a filter on the grouped table among two froms', GROUPED.twoFroms, { 'filter[name]': 'Team two' }, [2]],
    ['a filter over a whole composite primary key', GROUPED.wholeKey, { 'filter[note]': 'a' }, [1, 2]],
    ['a filter on a to-one table grouped by its primary key', GROUPED.toOne, { 'filter[team]': 'Team one' }, [1, 2, 3, 4]],
  ] as const)('reads %s', async (_case, table, query, ids) => {
    await app(driver);
    sameEverywhere(await everyPath(table, ADA, 1, query), ids);
  });

  it('looks up a key the group determines, though it is not the grouped column', async () => {
    await app(driver);
    expect(await post(GROUPED.byName, 'bulk', ADA, 1, { keys: ['Team one', 'Team two'] })).toMatchObject({
      status: 200,
      ids: [2],
      body: { done: 1, missing: 1 },
    });
    expect(await post(GROUPED.byName, 'action', ADA, 1, { key: 'Team two' })).toMatchObject({ status: 200, ids: [2] });
  });

  // Postgres refuses the statement, and MySQL does with the key as a bound parameter (a literal in its place it accepts).
  it.runIf(driver !== 'sqlite')('leaves a key the group does not determine to the server to refuse', async () => {
    await app(driver);

    for (const [kind, body] of [
      ['action', { key: 2 }],
      ['bulk', { keys: [2] }],
    ] as const) {
      expect(await post(GROUPED.keyInGroup, kind, ADA, 1, body)).toMatchObject({ status: 500, ids: [] });
      expect(open!.recorder.batches).toEqual([]);
      expect(open!.recorder.deactivated).toEqual([]);
    }
  });

  // The server's own rule proves the key; SQLite has none, and the table cannot tell which table `id` names.
  it.runIf(driver !== 'sqlite')('looks up an unqualified key where the server checks the grouping', async () => {
    await app(driver);
    expect(await post(GROUPED.unqualified, 'action', ADA, 1, { key: 2 })).toMatchObject({ status: 200, ids: [2] });
  });

  // No offset page: its count replaces the select list, and MySQL then no longer finds the column `having()` reads.
  it.runIf(driver === 'mysql')('filters after a having() that reads single rows, without groupBy()', async () => {
    await app(driver);
    const query = { 'filter[name]': 'Alan' };

    expect(await csvRead(GROUPED.rowHaving, ADA, 1, query)).toEqual({ status: 200, ids: [2] });
    expect(await bulkAll(GROUPED.rowHaving, ADA, 1, query)).toEqual({ status: 200, ids: [2] });
  });

  it('looks a key up among the groups having() keeps', async () => {
    await app(driver);
    expect(await post(GROUPED.having, 'bulk', ADA, 1, { keys: [1, 2] })).toMatchObject({
      status: 200,
      ids: [2],
      body: { done: 1, missing: 1 },
    });
    expect(await post(GROUPED.having, 'action', ADA, 1, { key: 2 })).toMatchObject({ status: 200, ids: [2] });
    expect(await post(GROUPED.having, 'action', ADA, 1, { key: 1 })).toMatchObject({ status: 404, ids: [] });
  });
});

describe.each(drivers)('a set operation whose other parts do not follow (%s)', (driver) => {
  // Postgres and MySQL take no table name in the order of a union, which "all matching" sorts by.
  it.runIf(driver === 'sqlite')('gives "all matching" over a union whose first part selects nothing its rows', async () => {
    await app(driver);
    expect(await bulkAll(ROLE_UNIONS.firstSelectsNothing, ADA, 1)).toEqual({ status: 200, ids: [1, 2, 3, 4] });
  });

  it('reads a union whose first part selects nothing', async () => {
    await app(driver);
    const table = ROLE_UNIONS.firstSelectsNothing;

    expect(await pageRead(table, ADA, 1)).toEqual({ status: 200, ids: [1, 2, 3, 4] });
    expect(await csvRead(table, ADA, 1)).toEqual({ status: 200, ids: [1, 2, 3, 4] });
  });

  it.each(
    (
      [
        ['a column the table adds', ROLE_UNIONS.added, ALAN],
        ['a column the table adds, for who sees every value', ROLE_UNIONS.added, ADA],
        ['a hidden value the table leaves out', ROLE_UNIONS.leftOut, ALAN],
      ] as const
    ).flatMap(([what, table, user]) =>
      (['page', 'file', 'all matching'] as const).map((path) => [what, path, table, user] as const),
    ),
  )('refuses %s: %s', async (_what, path, table, user) => {
    await app(driver);
    await refused('the other parts of its set operation', () => call(table, path, {}, 1, user));
  });
});

describe.each(drivers)("a raw OR in the base query's where() (%s)", (driver) => {
  // The base query's rows are 1, 2, 3 and 9.
  const table = BOUNDED.rawOr;

  it('gives a row action exactly the row it names', async () => {
    await app(driver);
    expect(await post(table, 'action', ADA, 1, { key: 2 })).toMatchObject({ status: 200, ids: [2] });
    expect(await post(table, 'action', ADA, 1, { key: 4 })).toMatchObject({ status: 404, ids: [] });
  });

  it('gives a bulk action exactly the chosen rows', async () => {
    await app(driver);
    const chosen = await post(table, 'bulk', ADA, 1, { keys: [2, 9] });

    expect([...chosen.ids].sort()).toEqual([2, 9]);
    expect(chosen.body).toMatchObject({ done: 2, missing: 0 });
    expect(await post(table, 'bulk', ADA, 1, { keys: [4] })).toMatchObject({ status: 200, ids: [], body: { missing: 1 } });
  });

  it.each([
    ['a filter', { 'filter[role]': 'member' }, [2, 3]],
    ['the search', { search: 'gr' }, [3]],
    ['nothing', {}, [1, 2, 3, 9]],
  ] as const)('narrows by %s', async (_what, query, ids) => {
    await app(driver);
    sameEverywhere(await everyPath(table, ADA, 1, query), ids);
  });

  it("puts the search's own OR into parentheses too", async () => {
    await app(driver);
    expect((await pageRead(table, ADA, 1, { search: 'gr' })).status).toBe(200);
    expect(rowsRead().filter((sql) => / and \(lower\(.* or lower\(.*\)/.test(sql)).length).toBeGreaterThan(0);
  });
});

/** A table over `query`, opened without an application: the repository's fixtures, with the columns and filters given. */
const openOn = async (connections: Connections, definition: object) => {
  const { openTable } = await import('./rows.ts');
  const table = defineTable({ name: 'cold', ...definition } as never) as DataTable;
  const opened = await openTable(
    {
      db: connections.get(),
      gate: () => ({ allows: async () => true }) as never,
      resolve: (() => undefined) as never,
      metadata: () => connections.metadata(),
      translator: () => undefined,
    },
    table.definition,
    {} as never,
  );

  return opened.view();
};

/** The columns of the repository fixtures' `users` table that the tests here name. */
interface UserTables {
  users: { id: number; name: string; email: string; deleted_at: Date | null };
}

class UserRepository extends Repository<'users', UserTables> {
  static table = 'users' as const;
}

describe.each(drivers)('a base query on migrated tables (%s)', (driver) => {
  const fixtures = (name: string) => new URL(`../../database/src/__fixtures__/migrations/${name}/`, import.meta.url);
  const modules = [
    { name: 'auth', migrations: fixtures('auth') },
    { name: 'blog', migrations: fixtures('relations') },
  ];
  const root = workspaceTempDir('marmeon-table-cold-');
  // An app that is only its modules and its root: where a process finds the migrations it takes its schema from.
  const application = { modules, root, container: { has: () => false } } as unknown as Application;
  const processes: Connections[] = [];
  let options: ConnectionOptions;
  let drop: () => Promise<void>;
  let grace: number;
  let ada: number;

  /** The connections of a process that has run no statement: its metadata is not fresh. */
  const process_ = () => {
    const connections = new Connections({ connections: { default: options }, root, logger: silent, app: application });

    processes.push(connections);

    return connections;
  };

  beforeAll(async () => {
    if (driver === 'sqlite') {
      // A file: every process of the tests opens the same database.
      options = { driver: 'sqlite', database: join(tempDir('marmeon-table-cold-db-'), 'app.sqlite') };
      drop = async () => {};
    } else {
      const database = await freshDatabase(driver);

      options = { driver, url: database.env.DB_URL!, poolMax: 3 };
      drop = database.drop;
    }

    const connections = process_();

    await new Migrator(application, connections).migrate();
    const db = connections.get() as Connection<any>;

    await db
      .insertInto('users')
      .values([
        { name: 'Ada', email: 'ada@example.com' },
        { name: 'Grace', email: 'grace@example.com', deleted_at: new Date() },
      ])
      .execute();
    const rows = await db.selectFrom('users').select(['id', 'name']).execute();

    ada = rows.find((row) => row.name === 'Ada')!.id;
    grace = rows.find((row) => row.name === 'Grace')!.id;
    await db
      .insertInto('tags')
      .values([{ slug: 'a' }, { slug: 'b' }])
      .execute();
  });

  afterAll(async () => {
    await Promise.all(processes.map((connections) => connections.destroy()));
    await drop();
  });

  const users = (connections: Connections) => ({
    query: () => new UserRepository(connections).query().where(sql<boolean>`users.name = ${'Ada'} or users.name = ${'Grace'}`),
    key: 'users.id',
    columns: { name: column('users.name' as never) },
    filters: { name: filter.select('users.name' as never, ['Ada', 'Grace']) },
  });

  it.each([
    [
      'by its key',
      async (connections: Connections) => (await (await openOn(connections, users(connections))).rowWithKey(grace)).execute(),
    ],
    [
      'by chosen keys',
      async (connections: Connections) => (await (await openOn(connections, users(connections))).rowsWithKeys([grace])).execute(),
    ],
    [
      'with a filter',
      async (connections: Connections) =>
        (await (await (await openOn(connections, users(connections))).matching([['filter[name]', 'Grace']])).rows()).execute(),
    ],
  ])('leaves a soft-deleted row out %s, as the first statement of a process', async (_how, read) => {
    expect(await read(process_())).toEqual([]);
  });

  it('reads the row that is not deleted by its key, as the first statement of a process', async () => {
    const connections = process_();
    const query = await (await openOn(connections, users(connections))).rowWithKey(ada);

    expect(await query.execute()).toEqual([{ id: ada, name: 'Ada' }]);
  });

  it('answers the first request over a set operation with selectAll() as the later ones', async () => {
    const connections = process_();
    const tags = {
      query: (db: Connection<any>) =>
        db
          .selectFrom('tags')
          .where('tags.slug', '=', 'a')
          .union(db.selectFrom('tags').selectAll().where('tags.slug', '=', 'b')),
      key: 'tags.id',
      columns: { id: column('tags.id' as never), slug: column('tags.slug' as never) },
    };
    const read = async () => {
      const rows = await (await (await openOn(connections, tags)).matching([])).rows();

      return (await rows.execute()).map((row) => (row as { slug: string }).slug).sort();
    };

    expect(connections.metadata().fresh).toBe(false);
    expect(await read()).toEqual(['a', 'b']);
    expect(await read()).toEqual(['a', 'b']);
  });

  it('answers a filter on a value of a set operation with the way out of a set operation', async () => {
    const part = (db: Connection<any>) => db.selectFrom('tags').select((eb) => [eb.fn('upper', ['tags.slug']).as('label')]);
    const view = await openOn(process_(), {
      query: (db: Connection<any>) => part(db).union(part(db)),
      key: 'label',
      columns: { label: column('label' as never) },
      filters: { label: filter.select('label' as never, ['A']) },
    });
    const matched = await view.matching([['filter[label]', 'A']]);

    await expect(matched.rows()).rejects.toThrow('Let every part select all columns itself');
  });

  it('does not take a table of another schema for the one whose primary key it knows', async () => {
    const view = await openOn(process_(), {
      query: (db: Connection<any>) =>
        db
          .withSchema('other')
          .selectFrom('tags')
          .groupBy('tags.id')
          .having((eb) => eb(eb.fn.countAll(), '<', 3)),
      key: 'tags.id',
      columns: { id: column('tags.id' as never) },
      filters: { slug: filter.select('tags.slug' as never, ['a']) },
    });
    const matched = await view.matching([['filter[slug]', 'a']]);

    await expect(matched.rows()).rejects.toThrow('may differ within a group');
  });
});
