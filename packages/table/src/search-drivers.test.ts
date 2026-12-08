import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '@marmeon/database';
import { drivers, tableApp, USERS, type TableTestApp } from './__fixtures__/app.ts';
import type { TableData } from './client/index.ts';
import { column, defineTable, type DataTable } from './define.ts';
import { pageOf } from './test-helpers/attached-page.ts';
import { DataTables } from './tables.ts';

// The MySQL cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.
const ADA = 1;
const ALAN = 2;

let open: TableTestApp | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

type Rows = TableData<{ id: number; name: string }>;

describe.each(drivers)('search and cursor pages on %s', (driver) => {
  const found = async (
    application: TableTestApp,
    path: string,
    key: string,
    query: string,
  ): Promise<{ status: number; names: string[]; next?: string }> => {
    const response = await application.request(`${path}?${query}`, { user: ALAN });

    if (response.status !== 200) return { status: response.status, names: [] };
    const table = ((await response.json()) as Record<string, Rows>)[key]!;

    return { status: 200, names: table.rows.map((row) => row.name), next: (table.page as { nextCursor?: string }).nextCursor };
  };

  it('searches `50%_off!` as that literal: % and _ match themselves, and ! does not escape', async () => {
    open = await tableApp(driver);
    await open.insert([
      { id: 20, team_id: 1, name: '50%_off!', email: 'a@x.test', role: 'member', created_at: '2026-04-01 09:00:00' },
      { id: 21, team_id: 1, name: '50 percent off!', email: 'b@x.test', role: 'member', created_at: '2026-04-01 09:00:00' },
      { id: 22, team_id: 1, name: '50%_off', email: 'c@x.test', role: 'member', created_at: '2026-04-01 09:00:00' },
      { id: 23, team_id: 1, name: '50%xoff!', email: 'd@x.test', role: 'member', created_at: '2026-04-01 09:00:00' },
      { id: 24, team_id: 1, name: 'back\\slash', email: 'e@x.test', role: 'member', created_at: '2026-04-01 09:00:00' },
    ]);
    const search = async (term: string) =>
      (await found(open!, '/teams/1/members', 'members', `per_page=10&search=${encodeURIComponent(term)}`)).names;

    expect(await search('50%_off!')).toEqual(['50%_off!']);
    expect(await search('50%_OFF!')).toEqual(['50%_off!']);
    expect((await search('%_')).sort()).toEqual(['50%_off', '50%_off!']);
    expect(await search('_')).toEqual(['50%_off', '50%_off!']);
    expect((await search('off!')).sort()).toEqual(['50 percent off!', '50%_off!', '50%xoff!'].sort());
    expect(await search('k\\s')).toEqual(['back\\slash']);
    expect(await search('!!')).toEqual([]);
    // The statement itself: a revert to a backslash escape (unterminated on MySQL) or to `cast(… as text)` there fails a plain run too.
    const searches = open.queries.filter((query) => query.sql.includes(' like '));

    expect(searches.length).toBeGreaterThan(0);
    for (const query of searches) {
      expect(query.sql).toContain("escape '!'");
      expect(query.sql).toContain(driver === 'mysql' ? 'as char)' : 'as text)');
    }
  });

  it('searches a number column as its digits — also a computed one of a derived table', async () => {
    open = await tableApp(driver);
    const tables = open.application.container.createScope().make(DataTables);
    const on = (t: DataTable, search: string) =>
      ({
        request: new Request(`http://localhost/teams/1/teams?search=${search}`),
        query: { per_page: 25, page: 1 },
        user: USERS[ADA],
        team: 1,
        route: pageOf(t),
      }) as never;
    const teams = defineTable({
      name: 'teams',
      query: (db: Database) =>
        db.selectFrom(db.selectFrom('teams').selectAll().withCount('members', { as: 'size' }).as('rows')).selectAll(),
      key: 'rows.id',
      columns: { name: column('rows.name').searchable(), size: column('rows.size').searchable() },
    } as never);
    const names = async (search: string) =>
      ((await tables.resolve(teams, on(teams, search))) as unknown as { rows: readonly { name: string }[] }).rows.map(
        (row) => row.name,
      );

    // Team one has four members, team two one.
    expect(await names('4')).toEqual(['Team one']);
    expect(await names('1')).toEqual(['Team two']);
    expect(await names('7')).toEqual([]);
  });

  it('pages by a cursor over a sort column with NULLs, NULLs last — the same pages on every driver', async () => {
    open = await tableApp(driver);
    const first = await found(open, '/teams/1/feed', 'feed', '');

    expect(first.names).toEqual(['Grace', 'Ada']);
    const second = await found(open, '/teams/1/feed', 'feed', `feed_cursor=${encodeURIComponent(first.next!)}`);

    expect(second.names).toEqual(['Edsger', 'Alan']);
  });

  it('a row inserted without an id after the seeded rows gets a fresh one (Postgres is set past them, InnoDB moves on its own)', async () => {
    open = await tableApp(driver);
    await open.insert([
      { team_id: 1, name: 'Without id', email: 'noid@x.test', role: 'member', created_at: '2026-05-01 09:00:00' },
    ]);
    const response = await open.request('/teams/1/members?per_page=10&search=without', { user: ALAN });
    const rows = ((await response.json()) as { members: Rows }).members.rows;

    expect(rows.map((row) => row.name)).toEqual(['Without id']);
    expect(rows[0]!.id, 'the counter did not move past the seeded ids').toBeGreaterThan(9);
  });
});
