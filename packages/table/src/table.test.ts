import { afterEach, describe, expect, it } from 'vitest';
import {
  ActiveTable,
  ansi,
  ByEmailBulkTable,
  ByEmailTable,
  drivers,
  endpoint,
  GuardedTable,
  guardedOverride,
  MEMBERS,
  MembersTable,
  SmallExportTable,
  tableApp,
  TeamsTable,
  USERS,
  type TableTestApp,
  type TestDriver,
} from './__fixtures__/app.ts';
import { HttpError } from '@marmeon/router';
import { secret, type Database } from '@marmeon/database';
import { column, defineTable, filter, type DataTable } from './define.ts';
import { pageOf } from './test-helpers/attached-page.ts';
import { DataTables } from './tables.ts';
import type { TableData } from './client/index.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

let open: TableTestApp | undefined;
/** Whether a statement of the app carried a NUL character or half of a surrogate pair as a parameter. */
const sentBadText = (application: TableTestApp) =>
  application.queries.some((query) =>
    query.parameters.some((value) => typeof value === 'string' && (value.includes('\u0000') || !value.isWellFormed())),
  );

afterEach(async () => {
  guardedOverride.check = undefined;
  await open?.close();
  open = undefined;
});

async function app(driver: TestDriver): Promise<TableTestApp> {
  open = await tableApp(driver);

  return open;
}

const ADA = 1; // admin of team 1: sees e-mails, manages, exports
const ALAN = 2; // member of team 1
const EDSGER = 4; // exports, but does not see e-mails
const MALLORY = 9; // team 2

type Members = TableData<{ id: number; name: string; email?: string; role: string; joined: string; seen: string | null }>;
type Teams = TableData<{ id: number; name: string; size: number; admins?: number }>;

async function page(
  application: TableTestApp,
  user: number,
  query = '',
  path = '/teams/1/members',
): Promise<{ status: number; members: Members; text: string }> {
  const response = await application.request(`${path}${query ? `?${query}` : ''}`, { user });
  const text = await response.text();

  return {
    status: response.status,
    members: response.status === 200 ? (JSON.parse(text) as { members: Members }).members : (undefined as never),
    text,
  };
}

const names = (members: Members) => members.rows.map((row) => row.name);

describe.each(drivers)('@marmeon/table on %s', (driver) => {
  describe('the page prop (resolve)', () => {
    it('sends the visible columns only — a hidden one has no entry, no value in any row, no word in the response', async () => {
      const application = await app(driver);
      const admin = await page(application, ADA, 'per_page=10');

      expect(admin.members.columns.map((column) => column.name)).toEqual(['name', 'email', 'role', 'joined', 'seen']);
      expect(admin.members.rows.map((row) => row.email)).toEqual([
        'ada@example.com',
        'alan@example.com',
        'edsger@example.com',
        'grace@example.com',
      ]);

      const member = await page(application, ALAN, 'per_page=10');

      expect(member.members.columns.map((column) => column.name)).toEqual(['name', 'role', 'joined', 'seen']);
      expect(member.members.rows.every((row) => !Object.hasOwn(row, 'email'))).toBe(true);
      expect(member.text).not.toContain('@example.com');
      expect(Object.keys(member.members.rows[0]!).sort()).toEqual(['can', 'id', 'joined', 'name', 'role', 'seen']);
    });

    it('does not select a hidden column — the SQL has visible columns and the key only (the projection)', async () => {
      const application = await app(driver);

      await page(application, ALAN);
      const selects = application.queries
        .map((query) => ansi(query.sql))
        .filter((text) => /\bfrom\b/i.test(text) && /members/.test(text));

      expect(selects.length).toBeGreaterThan(0);
      for (const text of selects) expect(text, 'the SQL selects a hidden column').not.toMatch(/email/);
      application.queries.length = 0;
      await page(application, ADA);
      expect(application.queries.some((query) => /"members"\."email" as "email"/.test(ansi(query.sql)))).toBe(true);
    });

    it('keeps whatever the base query selects itself on the server — only the visible columns reach the props (the props filter)', async () => {
      const application = await app(driver);
      const response = await application.request('/teams/1/leaky', { user: ALAN });
      const text = await response.text();

      expect(response.status).toBe(200);
      expect(text, 'a hidden column reached the props').toBe(
        '{"leaky":{"name":"leaky","key":"id","columns":[{"name":"name","label":null,"sortable":true,"searchable":false,"sort":"asc"}],"rows":[{"name":"Ada","id":1,"can":{}},{"name":"Alan","id":2,"can":{}},{"name":"Edsger","id":4,"can":{}},{"name":"Grace","id":3,"can":{}}],"sort":{"column":"name","direction":"asc"},"search":null,"filters":[],"page":{"type":"offset","perPageOptions":[25,50,100],"page":1,"perPage":25,"total":4,"lastPage":1,"from":1,"to":4},"query":{"sort":"sort","page":"page","perPage":"per_page","cursor":"cursor","search":"search"},"state":{},"actions":[],"bulk":[],"exports":[]}}',
      );
      const { leaky } = JSON.parse(text) as { leaky: Members };

      expect(leaky.rows.map((row) => Object.keys(row).sort())).toEqual(leaky.rows.map(() => ['can', 'id', 'name']));
    });

    it('takes a base query that loads a relation — the page and its count are one query each', async () => {
      const application = await app(driver);
      const response = await application.request('/teams/1/with-team', { user: ALAN });

      expect(response.status).toBe(200);
      const { members } = JSON.parse(await response.text()) as { members: Members };

      expect(names(members)).toEqual(['Ada', 'Alan', 'Edsger', 'Grace']);
      const selects = application.queries.map((query) => ansi(query.sql)).filter((text) => /\bfrom "members"/.test(text));

      expect(selects).toHaveLength(2);
      expect(selects.filter((text) => /"teams"/.test(text))).toHaveLength(1); // the page loads it, the count does not
    });

    it('shows and sorts by a value the base query selects (withCount) — both ways, the key breaking ties, without a join', async () => {
      const application = await app(driver);

      await application.connections.get().insertInto('teams').values({ id: 3, name: 'Team three' }).execute();
      application.queries.length = 0;
      const response = await application.request('/teams/1/teams', { user: ADA });

      expect(response.status).toBe(200);
      const { teams } = JSON.parse(await response.text()) as { teams: Teams };

      expect(teams.columns.map((column) => column.name)).toEqual(['name', 'size', 'admins']);
      expect(teams.rows.map(({ can: _, ...row }) => row)).toEqual([
        { id: 1, name: 'Team one', size: 4, admins: 1 },
        { id: 3, name: 'Team three', size: 0, admins: 0 },
        { id: 2, name: 'Team two', size: 1, admins: 1 },
      ]);
      const sizes = async (query: string) => {
        const answer = await application.request(`/teams/1/teams?${query}`, { user: ADA });

        return (JSON.parse(await answer.text()) as { teams: Teams }).teams.rows.map((row) => row.name);
      };

      application.queries.length = 0;
      expect(await sizes('sort=size')).toEqual(['Team three', 'Team two', 'Team one']);
      // On MySQL the value is ordered by its own expression: the name inside the test for NULL could read a column of that name. A count is never NULL,
      // so for this alias the NULL term only keeps the order equal to the one of the other drivers; the tie test below proves the rows.
      const own = '(select count(*) from "members" where "members"."team_id" = "teams"."id")';
      const orderBy = () =>
        application.queries
          .map((query) => /order by .*?(?= limit )/s.exec(ansi(query.sql))?.[0])
          .filter((clause) => clause !== undefined);

      expect(orderBy()).toEqual([
        driver === 'mysql'
          ? `order by ((${own}) is null) asc, ${own} asc, "teams"."id" asc`
          : 'order by "size" asc nulls last, "teams"."id" asc',
      ]);
      application.queries.length = 0;
      expect(await sizes('sort=-size')).toEqual(['Team one', 'Team two', 'Team three']);
      expect(orderBy()).toEqual([
        driver === 'mysql'
          ? `order by ((${own}) is null) asc, ${own} desc, "teams"."id" desc`
          : 'order by "size" desc nulls last, "teams"."id" desc',
      ]);
      // Two teams with one admin each: the key breaks the tie, in the same direction.
      expect(await sizes('sort=-admins')).toEqual(['Team two', 'Team one', 'Team three']);
    });

    it('breaks a tie in the sorted value of the base query by the key, in the same rows on every driver', async () => {
      const application = await app(driver);

      await application.connections
        .get()
        .insertInto('teams')
        .values([
          { id: 3, name: 'Team three' },
          { id: 4, name: 'Team four' },
          { id: 5, name: 'Team five' },
        ])
        .execute();
      const names = async (query: string) => {
        const answer = await application.request(`/teams/1/teams?${query}`, { user: ADA });

        expect(answer.status).toBe(200);

        return (JSON.parse(await answer.text()) as { teams: Teams }).teams.rows.map((row) => row.name);
      };

      // Teams three, four and five have no member: the same size, so the key orders them, the way the sort goes.
      expect(await names('sort=size')).toEqual(['Team three', 'Team four', 'Team five', 'Team two', 'Team one']);
      expect(await names('sort=-size')).toEqual(['Team one', 'Team two', 'Team five', 'Team four', 'Team three']);
    });

    it('never selects a hidden value of the base query — not in the SQL, not sortable (400), not exported', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      const response = await application.request('/teams/1/teams', { user: ALAN });
      const { teams } = JSON.parse(await response.text()) as { teams: Teams };

      expect(teams.columns.map((column) => column.name)).toEqual(['name', 'size']);
      expect(teams.rows.every((row) => !Object.hasOwn(row, 'admins'))).toBe(true);
      const selects = application.queries.map((query) => ansi(query.sql)).filter((text) => /from "teams"/.test(text));

      expect(selects).toHaveLength(2); // the count and the page
      for (const text of selects) expect(text, 'the SQL selects a hidden value').not.toContain('admins');
      expect((await application.request('/teams/1/teams?sort=admins', { user: ALAN })).status).toBe(400);
      application.queries.length = 0;
      const exported = await (
        await application.request(`${endpoint(TeamsTable, 'export', 'csv')}?sort=-size`, { user: EDSGER })
      ).text();

      expect(exported.split('\r\n')).toEqual(['"name","size"', '"Team one","4"', '"Team two","1"', '']);
      for (const query of application.queries) expect(query.sql, 'the export selects a hidden value').not.toContain('admins');
      const all = await (
        await application.request(`${endpoint(TeamsTable, 'export', 'csv')}?sort=-admins`, { user: ADA })
      ).text();

      expect(all.split('\r\n')).toEqual(['"name","size","admins"', '"Team two","1","1"', '"Team one","4","1"', '']);
    });

    it('refuses a value of the base query under another name, or searched — a programming error that says what to do', async () => {
      const application = await app(driver);
      const tables = application.application.container.createScope().make(DataTables);
      const ctx = {
        request: new Request('http://localhost/teams/1/teams'),
        query: { per_page: 25, page: 1 },
        user: USERS[ADA],
        team: 1,
      };
      const table = (columns: Record<string, unknown>) =>
        defineTable({
          name: 'teams',
          query: (db: Database) => db.selectFrom('teams').withCount('members', { as: 'size' }),
          key: 'teams.id',
          columns: columns as never,
        } as never);
      const on = (t: DataTable, over: object = {}) => ({ ...ctx, ...over, route: pageOf(t) }) as never;
      const members = table({ name: column('teams.name'), members: column('size') });

      await expect(tables.resolve(members, on(members))).rejects.toThrow(
        `Table "teams": the column 'members' reads size, a value its query selects — name the column size: size: column('size').`,
      );
      const searched = table({ size: column('size').searchable() });

      await expect(
        tables.resolve(searched, on(searched, { request: new Request('http://localhost/teams/1/teams?search=x') })),
      ).rejects.toThrow(
        `Table "teams": the column 'size' is a value its query selects — it can be shown and sorted by, not searched: the search runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, db.selectFrom(query.select([…]).as('rows')), with every column the table uses: those can be searched.`,
      );
      const filtered = defineTable({
        name: 'teams',
        query: (db: Database) => db.selectFrom('teams').withCount('members', { as: 'size' }),
        key: 'teams.id',
        columns: { size: column('size') },
        filters: { size: filter.select('size', ['1']) },
      } as never);

      await expect(
        tables.resolve(filtered, on(filtered, { request: new Request('http://localhost/teams/1/teams?filter%5Bsize%5D=1') })),
      ).rejects.toThrow(
        `Table "teams": the filter 'size' reads size, a value its query selects — a filter runs in the query's WHERE, which cannot see it. Or select from the query as a derived table, db.selectFrom(query.select([…]).as('rows')), with every column the table uses: those can be filtered by.`,
      );
    });

    it('never shows a secret column the base query asks for with secret() — a column naming it is refused', async () => {
      const application = await app(driver);
      const tables = application.application.container.createScope().make(DataTables);
      const ctx = {
        request: new Request('http://localhost/teams/1/members'),
        query: { per_page: 25, page: 1 },
        user: USERS[ADA],
        team: 1,
      };
      const table = defineTable({
        name: 'members',
        query: (db: Database) =>
          db
            .selectFrom('members')
            .select((eb) => secret(eb, 'password'))
            .where('members.team_id', '=', 1),
        key: 'members.id',
        columns: { name: column('members.name'), password: column('password') },
      } as never);

      await expect(tables.resolve(table, { ...ctx, route: pageOf(table) } as never)).rejects.toThrow(
        `Table "members": the column 'password' reads password, a secret column its query asks for with secret() — a table never shows one.`,
      );
    });

    it('searches a number column as text — also a computed one of a derived table (Postgres has no lower(integer))', async () => {
      const application = await app(driver);
      const tables = application.application.container.createScope().make(DataTables);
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
      const found = async (search: string) =>
        ((await tables.resolve(teams, on(teams, search))) as unknown as { rows: readonly { name: string }[] }).rows.map(
          (row) => row.name,
        );

      expect(await found('4')).toHaveLength(1);
      expect(await found('7')).toEqual([]);
      expect(await found('NO-SUCH-TEAM')).toEqual([]);
      const byName = (await found('')).length;

      expect(byName).toBeGreaterThan(1);
      const first = (await found('')).at(0)!;

      expect(await found(first.slice(0, 3).toUpperCase())).toContain(first);
    });

    it("stays within the base query — the tenant (another team's members never show)", async () => {
      const application = await app(driver);
      const { members } = await page(application, ADA, 'per_page=10');

      expect(names(members)).toEqual(['Ada', 'Alan', 'Edsger', 'Grace']);
      expect((await page(application, MALLORY, 'per_page=10', '/teams/2/members')).members.rows.map((row) => row.id)).toEqual([
        9,
      ]);
    });

    it('sorts by an alias, both ways, the key breaking ties — and NULLs last either way, on every database', async () => {
      const application = await app(driver);

      expect(names((await page(application, ALAN, 'per_page=10&sort=-joined')).members)).toEqual([
        'Edsger',
        'Grace',
        'Alan',
        'Ada',
      ]);
      expect(names((await page(application, ALAN, 'per_page=10&sort=seen')).members)).toEqual(['Ada', 'Grace', 'Alan', 'Edsger']);
      expect(names((await page(application, ALAN, 'per_page=10&sort=-seen')).members)).toEqual([
        'Grace',
        'Ada',
        'Edsger',
        'Alan',
      ]);
      const sorted = await page(application, ALAN, 'per_page=10&sort=-joined');

      expect(sorted.members.sort).toEqual({ column: 'joined', direction: 'desc' });
      expect(sorted.members.columns.find((column) => column.name === 'joined')!.sort).toBe('desc');
      expect(sorted.members.columns.filter((column) => column.sort !== null)).toHaveLength(1);
      expect(sorted.members.state).toEqual({ sort: '-joined' });
    });

    it('filters by an allowlisted filter and searches the visible searchable columns — wildcards taken literally', async () => {
      const application = await app(driver);

      expect(names((await page(application, ALAN, 'per_page=10&filter[role]=admin')).members)).toEqual(['Ada']);
      expect(names((await page(application, ALAN, 'per_page=10&filter[joined]=2026-02-01..2026-03-10')).members)).toEqual([
        'Alan',
        'Grace',
      ]);
      expect(names((await page(application, ALAN, 'per_page=10&filter[joined]=2026-03-11..')).members)).toEqual(['Edsger']);
      expect(names((await page(application, ALAN, 'per_page=10&search=  AL ')).members)).toEqual(['Alan']);
      expect(names((await page(application, ALAN, 'per_page=10&search=%25')).members)).toEqual([]);
      // E-mail is searchable — but only where it is visible: Alan cannot find Grace by her address, Ada can.
      expect(names((await page(application, ALAN, 'per_page=10&search=grace@')).members)).toEqual([]);
      expect(names((await page(application, ADA, 'per_page=10&search=grace@')).members)).toEqual(['Grace']);
      const filtered = await page(application, ALAN, 'filter[role]=member&search=a');

      expect(filtered.members.filters).toEqual([
        {
          name: 'role',
          type: 'select',
          key: 'filter[role]',
          options: ['admin', 'member'],
          labels: ['admin', 'member'],
          value: 'member',
        },
        { name: 'joined', type: 'dateRange', key: 'filter[joined]', value: null },
      ]);
      expect(filtered.members.search).toEqual({ value: 'a' });
    });

    it('pages by number with a total — the sizes from the definition', async () => {
      const application = await app(driver);
      const first = await page(application, ALAN);

      expect(first.members.page).toEqual({
        type: 'offset',
        page: 1,
        perPage: 2,
        perPageOptions: [2, 10],
        total: 4,
        lastPage: 2,
        from: 1,
        to: 2,
      });
      expect(names(first.members)).toEqual(['Ada', 'Alan']);
      expect(names((await page(application, ALAN, 'page=2')).members)).toEqual(['Edsger', 'Grace']);
      expect(first.members.query).toEqual({
        sort: 'sort',
        page: 'page',
        perPage: 'per_page',
        cursor: 'cursor',
        search: 'search',
      });
    });

    it('says per row which actions the policy allows (booleans, one projection per policy) — and offers actions only to who may see them', async () => {
      const application = await app(driver);
      const admin = (await page(application, ADA, 'per_page=10')).members;

      expect(admin.rows.map((row) => [row.name, row.can])).toEqual([
        ['Ada', { deactivate: false }], // not yourself
        ['Alan', { deactivate: true }],
        ['Edsger', { deactivate: true }],
        ['Grace', { deactivate: false }], // protected
      ]);
      expect(admin.actions).toEqual([{ name: 'deactivate', url: endpoint(MembersTable, 'action', 'deactivate'), confirm: true }]);
      expect(admin.bulk).toEqual([
        { name: 'deactivate', url: endpoint(MembersTable, 'bulk', 'deactivate'), confirm: false, max: 5 },
      ]);
      expect(admin.exports).toEqual([{ name: 'csv', format: 'csv', url: endpoint(MembersTable, 'export', 'csv'), max: 10_000 }]);
      const member = (await page(application, ALAN, 'per_page=10&sort=-joined&filter[role]=member')).members;

      expect(member.actions).toEqual([]);
      expect(member.bulk).toEqual([]);
      expect(member.exports).toEqual([]);
      expect(member.rows.every((row) => JSON.stringify(row.can) === '{}')).toBe(true);
      const exporter = (await page(application, EDSGER, 'per_page=10&sort=-joined&filter[role]=member')).members;

      expect(exporter.exports).toEqual([
        {
          name: 'csv',
          format: 'csv',
          url: `${endpoint(MembersTable, 'export', 'csv')}?sort=-joined&filter%5Brole%5D=member`,
          max: 10_000,
        },
      ]);
    });

    it('pages by an encrypted cursor when asked to — a changed cursor is a 400', async () => {
      const application = await app(driver);
      const feed = async (query = '') => {
        const response = await application.request(`/teams/1/feed${query ? `?${query}` : ''}`, { user: ALAN });

        return {
          status: response.status,
          feed: response.status === 200 ? ((await response.json()) as { feed: Members }).feed : undefined,
        };
      };
      const first = (await feed()).feed!;

      expect(names(first)).toEqual(['Grace', 'Ada']);
      expect(first.page).toMatchObject({ type: 'cursor', perPage: 2 });
      expect(first.query.cursor).toBe('feed_cursor');
      const cursor = (first.page as { nextCursor: string }).nextCursor;

      // A plain cursor would be the row's values as JSON (`["Ada",1]`); quotes are outside the ciphertext's alphabet — a bare `Ada` is not
      // (it can turn up at random in a ciphertext).
      expect(cursor, 'the cursor holds the row in plain text').not.toContain('"Ada"');
      const second = (await feed(`feed_cursor=${encodeURIComponent(cursor)}`)).feed!;

      expect(names(second)).toEqual(['Edsger', 'Alan']);
      expect(
        (await feed(`feed_cursor=${encodeURIComponent(`${cursor.slice(0, -4)}AAAA`)}`)).status,
        'a changed cursor was taken',
      ).toBe(400);
      expect((await feed('feed_cursor=bm90LWEtY3Vyc29y')).status).toBe(400);
      // The table's keys carry its prefix: an unprefixed `page` is the page's business, a prefixed one the table's (a cursor table has none).
      expect((await feed('feed_page=2')).status).toBe(400);
      // Another table with the same order and keys takes none of this one's cursors (the cursor's context names the table).
      const copy = await application.request(`/teams/1/feed-copy?feed_cursor=${encodeURIComponent(cursor)}`, { user: ALAN });

      expect(copy.status, "another table's cursor was taken").toBe(400);
      expect((await application.request('/teams/1/feed-copy', { user: ALAN })).status).toBe(200);
    });
  });

  describe('the URL is parsed strictly: what the table does not allow is a 400 — never a quiet default', () => {
    it.each([
      ['an unknown sort', 'sort=unknown'],
      ['a raw column name', 'sort=password'],
      ['a column name instead of its alias', 'sort=created_at'],
      ['a filter that is none', 'filter[password]=x'],
      ['a filter value that is none', 'filter[role]=root'],
      ['a broken date range', 'filter[joined]=2026-13-01..'],
      ['a reversed date range', 'filter[joined]=2026-03-01..2026-02-01'],
      ['a page size the table does not offer', 'per_page=10000'],
      ['a page that is none', 'page=0'],
      ['two sorts', 'sort=name&sort=-name'],
      ['a search that is too long', `search=${'x'.repeat(101)}`],
      ['a search with a NUL character', 'search=a%00b'],
    ])('%s → 400', async (_what, query) => {
      const application = await app(driver);
      const { status } = await page(application, ADA, query);

      expect(status, `${query} answered ${status}`).toBe(400);
    });

    it('takes a search with accents or an emoji', async () => {
      const application = await app(driver);

      expect((await page(application, ADA, 'search=caf%C3%A9')).status).toBe(200);
      expect((await page(application, ADA, `search=${encodeURIComponent('😀')}`)).status).toBe(200);
    });

    it('a filter on a hidden column is hidden with it (400) — its counts would tell the values', async () => {
      const application = await app(driver);
      const hidden = await application.request('/teams/1/leaky?filter[since]=2026-02-01..', { user: ALAN });

      expect(hidden.status, 'a filter on a hidden column was used').toBe(400);
      const { leaky } = (await (await application.request('/teams/1/leaky', { user: ALAN })).json()) as { leaky: Members };

      expect(leaky.filters, 'a filter on a hidden column was offered').toEqual([]);
      const shown = await application.request('/teams/1/leaky?filter[since]=2026-02-01..', { user: ADA });

      expect(shown.status).toBe(200);
      expect(((await shown.json()) as { leaky: Members }).leaky.rows.map((row) => row.name)).not.toContain('Ada');
    });

    it('a hidden column cannot be sorted by (400) — the order would tell its values', async () => {
      const application = await app(driver);

      expect((await page(application, ALAN, 'sort=email')).status, 'a hidden column was sortable').toBe(400);
      expect((await page(application, ADA, 'sort=email')).status).toBe(200);
    });

    it("leaves keys that are not the table's to the page", async () => {
      const application = await app(driver);

      expect((await page(application, ALAN, 'utm_source=mail&tab=x')).status).toBe(200);
    });
  });

  describe('a table whose only sortable column is one some may not see', () => {
    const sorted = (application: TableTestApp, user: number, query: string) =>
      application.request(`/teams/1/hidden-sort${query}`, { user });

    it('takes ?sort= from the request query: ctx.query.sort for who sees the column, a 400 from resolve() for who does not', async () => {
      const application = await app(driver);
      const allowed = await sorted(application, ADA, '?sort=-email');

      expect(allowed.status).toBe(200);
      const body = (await allowed.json()) as { sort: string | null; hidden: TableData<{ name: string }> };

      expect(body.sort).toBe('-email');
      expect(body.hidden.rows.map((row) => row.name)).toEqual(['Grace', 'Edsger', 'Alan', 'Ada']);

      expect((await sorted(application, ALAN, '?sort=email')).status).toBe(400);
      expect((await sorted(application, ALAN, '?sort=nope')).status).toBe(400);

      const plain = await sorted(application, ALAN, '');

      expect(plain.status).toBe(200);
      expect(((await plain.json()) as { sort: string | null }).sort).toBeNull();
    });
  });

  describe('row actions (POST …/actions/:action)', () => {
    const run = (application: TableTestApp, user: number | undefined, key: unknown, action = 'deactivate', team = 1) =>
      application.request(endpoint(MembersTable, 'action', action, team), { method: 'POST', user, json: { key } });

    it('runs for a row of the table the policy allows — and answers with what it did', async () => {
      const application = await app(driver);
      const response = await run(application, ADA, 2);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ done: 1, skipped: 0, missing: 0 });
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(application.recorder.deactivated).toEqual([2]);
    });

    it('asks the policy again: a row it refuses is a 403 — whatever the page showed', async () => {
      const application = await app(driver);

      expect((await run(application, ADA, 1)).status, 'the policy was not asked again').toBe(403); // yourself
      expect((await run(application, ADA, 3)).status, 'the policy was not asked again').toBe(403); // protected
      expect(application.recorder.deactivated).toEqual([]);
    });

    it("checks the action's visibility again: hidden by its policy, its endpoint is a 403", async () => {
      const application = await app(driver);

      // Edsger is a row the policy would allow for Alan — only the action's visibility (administrators) stands in the way.
      expect((await run(application, ALAN, 4)).status, 'a hidden action ran').toBe(403);
      expect(application.recorder.deactivated).toEqual([]);
    });

    it("looks the row up in the base query: another team's, a missing or a made-up key is a 404", async () => {
      const application = await app(driver);

      expect((await run(application, ADA, 9)).status, 'a key of another team was acted on').toBe(404);
      expect((await run(application, ADA, 777)).status).toBe(404);
      expect((await run(application, ADA, 'abc')).status).toBe(404);
      expect(application.recorder.deactivated).toEqual([]);
    });

    it('a number key with a NUL character or half of a surrogate pair is a 422 — never a 404', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      expect((await run(application, ADA, 'a\u0000b')).status).toBe(422);
      expect((await run(application, ADA, 'a\ud83d')).status).toBe(422);
      expect(sentBadText(application), 'a refused key reached the database').toBe(false);
      expect(application.recorder.deactivated).toEqual([]);
    });

    it('a text key with a NUL character or half of a surrogate pair is a 422 — on Postgres it was a 500', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      const text = (key: string) =>
        application.request(endpoint(ByEmailTable, 'action', 'deactivate'), { method: 'POST', user: ADA, json: { key } });

      expect((await text('a\u0000b')).status).toBe(422);
      expect((await text('a\ud83d')).status).toBe(422);
      expect(sentBadText(application), 'a refused key reached the database').toBe(false);
      expect(application.recorder.deactivated).toEqual([]);
    });

    it("refuses an unknown action (404), a body without a key (422) and a guest (the page's middleware: 401)", async () => {
      const application = await app(driver);

      expect((await run(application, ADA, 2, 'delete')).status).toBe(404);
      expect(
        (await application.request(endpoint(MembersTable, 'action', 'deactivate'), { method: 'POST', user: ADA, json: {} }))
          .status,
      ).toBe(422);
      expect((await run(application, undefined, 2)).status).toBe(401);
      expect((await run(application, MALLORY, 2)).status).toBe(404); // not her team: the tenant middleware
      expect(application.recorder.deactivated).toEqual([]);
    });
  });

  describe("keys are parsed by the key's type before any query", () => {
    it("a text key (`{ column, type: 'string' }`) takes text — a number is just text that matches no row", async () => {
      const application = await app(driver);
      const run = (key: unknown) =>
        application.request(endpoint(ByEmailTable, 'action', 'deactivate'), { method: 'POST', user: ADA, json: { key } });

      expect((await run('alan@example.com')).status).toBe(200);
      expect((await run(2)).status).toBe(404);
      expect(application.recorder.deactivated).toEqual(['alan@example.com']);
    });

    it('an integer key never sends text to the database (Postgres would fail: a 500) — no row, no query for it', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      const response = await application.request(endpoint(MembersTable, 'action', 'deactivate'), {
        method: 'POST',
        user: ADA,
        json: { key: 'abc' },
      });

      expect(response.status, 'text reached an integer key column').toBe(404);
      expect(
        application.queries.some((query) => query.parameters.includes('abc')),
        'text reached an integer key column',
      ).toBe(false);
      const bulk = await application.request(endpoint(MembersTable, 'bulk', 'deactivate'), {
        method: 'POST',
        user: ADA,
        json: { keys: ['abc', '2', '2.5', '99999999999999999'] },
      });

      expect(await bulk.json()).toMatchObject({ done: 1, missing: 3 });
      expect(
        application.queries.some((query) => query.parameters.includes('abc')),
        'text reached an integer key column',
      ).toBe(false);
    });
  });

  describe("the table's own authorize, a can() of a policy", () => {
    const guarded = (application: TableTestApp, user: number, what: 'page' | 'action' | 'bulk' | 'export') =>
      what === 'page'
        ? application.request('/teams/1/guarded', { user })
        : what === 'action'
          ? application.request(endpoint(GuardedTable, 'action', 'deactivate'), { method: 'POST', user, json: { key: 4 } })
          : what === 'bulk'
            ? application.request(endpoint(GuardedTable, 'bulk', 'deactivate'), { method: 'POST', user, json: { keys: [4] } })
            : application.request(endpoint(GuardedTable, 'export', 'csv'), { user });

    for (const what of ['page', 'action', 'bulk', 'export'] as const) {
      it(`refuses a user it denies on the ${what} (403, no handler ran) and lets one it allows through`, async () => {
        const application = await app(driver);

        expect((await guarded(application, ALAN, what)).status, `the ${what} ran for a user the table refuses`).toBe(403);
        expect(application.recorder.deactivated, 'a handler ran').toEqual([]);
        expect(application.recorder.batches, 'a handler ran').toEqual([]);
        expect((await guarded(application, ADA, what)).status).toBe(200);
      });
    }

    for (const what of ['page', 'action', 'bulk', 'export'] as const) {
      it(`allows only an exact true on the ${what}: a truthy non-boolean is a denial, a throwing check propagates`, async () => {
        const application = await app(driver);

        for (const verdict of [new Response('no'), { allowed: true }, 1, 'yes', []]) {
          guardedOverride.check = () => verdict;
          expect((await guarded(application, ALAN, what)).status, `${String(verdict)} let the ${what} through`).toBe(403);
        }

        expect(application.recorder.deactivated, 'a handler ran').toEqual([]);
        expect(application.recorder.batches, 'a handler ran').toEqual([]);
        guardedOverride.check = () => Promise.resolve(true);
        expect((await guarded(application, ALAN, what)).status).toBe(200);
        guardedOverride.check = () => {
          throw new HttpError(404, 'Not found.');
        };

        expect((await guarded(application, ALAN, what)).status).toBe(404);
      });
    }
  });

  describe('bulk actions (POST …/bulk/:action)', () => {
    const run = (application: TableTestApp, user: number | undefined, body: unknown) =>
      application.request(endpoint(MembersTable, 'bulk', 'deactivate'), { method: 'POST', user, json: body });

    it.each([
      ['a NUL character', 'a\u0000b'],
      ['half of a surrogate pair', '\ud83d'],
    ])('refuses a chosen key with %s (422) and acts on nothing', async (_what, key) => {
      const application = await app(driver);

      application.queries.length = 0;
      expect((await run(application, ADA, { keys: [2, key] })).status).toBe(422);
      expect(application.recorder.deactivated).toEqual([]);
      expect(sentBadText(application), 'a refused key reached the database').toBe(false);
    });

    it('refuses a chosen text key with a NUL character or half of a surrogate pair (422) — on Postgres it was a 500', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      const text = (keys: string[]) =>
        application.request(endpoint(ByEmailBulkTable, 'bulk', 'deactivate'), { method: 'POST', user: ADA, json: { keys } });

      expect((await text(['alan@example.com', 'a\u0000b'])).status).toBe(422);
      expect((await text(['a\ud83d'])).status).toBe(422);
      expect(application.recorder.deactivated).toEqual([]);
      expect(sentBadText(application), 'a refused key reached the database').toBe(false);
      expect((await text(['alan@example.com'])).status, 'a valid text key is refused').toBe(200);
      expect(application.recorder.deactivated).toEqual(['alan@example.com']);
    });

    it.each([
      ['a NUL character', 'a\u0000'],
      ['half of a surrogate pair', '\ud83d'],
    ])('"all matching" with a search with %s is a 400 and acts on nothing', async (_what, value) => {
      const application = await app(driver);

      application.queries.length = 0;
      expect((await run(application, ADA, { all: true, query: { search: value } })).status).toBe(400);
      expect(application.recorder.deactivated).toEqual([]);
      expect(application.queries, 'a refused search ran a statement').toEqual([]);
    });

    it('a form post of "all matching" with a NUL character in the URL\'s search is a 400 and runs no query', async () => {
      const application = await app(driver);

      application.queries.length = 0;
      const response = await application.request(`${endpoint(MembersTable, 'bulk', 'deactivate')}?search=a%00b`, {
        method: 'POST',
        user: ADA,
        form: 'all=1',
      });

      expect(response.status).toBe(400);
      expect(application.recorder.deactivated).toEqual([]);
      expect(sentBadText(application), 'a refused search reached the database').toBe(false);
    });

    it("keys ∩ the base query: keys that are no rows of the table (another team's, none) are left out and counted", async () => {
      const application = await app(driver);
      const response = await run(application, ADA, { keys: [2, 9, 777] });

      expect(response.status).toBe(200);
      expect(application.recorder.batches, 'a key outside the base query was acted on').toEqual([[2]]);
      expect(await response.json()).toEqual({ done: 1, skipped: 0, missing: 2, data: { last: 2 } });
      expect(await (await run(application, ADA, { keys: ['x'] })).json()).toEqual({ done: 0, skipped: 0, missing: 1 });
    });

    it('∩ the policy per row: rows of the table it refuses are left out and counted', async () => {
      const application = await app(driver);
      const response = await run(application, ADA, { keys: [2, 3, 1, 4] });

      expect(response.status).toBe(200);
      // 3 (protected) and 1 (yourself): refused by the policy; 2 and 4 done.
      expect(application.recorder.batches, 'a row the policy refuses was acted on').toEqual([[2, 4]]);
      expect(await response.json()).toEqual({ done: 2, skipped: 2, missing: 0, data: { last: 4 } });
    });

    it('"all matching": the filter state, parsed again on the server — never a list of keys from the browser', async () => {
      const application = await app(driver);
      const response = await run(application, ADA, { all: true, query: { 'filter[role]': 'member', sort: '-joined' } });

      expect(await response.json()).toEqual({ done: 2, skipped: 1, missing: 0, data: { last: 2 } });
      expect(application.recorder.batches).toEqual([[4, 2]]);
      expect((await run(application, ADA, { all: true, query: { sort: 'password' } })).status).toBe(400);
    });

    it('refuses more rows than its max (422) — chosen ones or all matching — and runs nothing', async () => {
      const application = await app(driver);

      await application.insert(
        [5, 6, 7].map((id) => ({ ...MEMBERS[1]!, id, name: `Member ${id}`, email: `m${id}@example.com` })),
      );
      expect((await run(application, ADA, { keys: [1, 2, 3, 4, 5, 6] })).status, 'more chosen keys than max were taken').toBe(
        422,
      );
      const all = await run(application, ADA, { all: true, query: {} });

      expect(all.status, 'more matching rows than max were acted on').toBe(422);
      expect(JSON.stringify(await all.json())).toContain('More than 5 rows');
      expect(application.recorder.batches).toEqual([]);
    });

    it('says that there are too many rows whatever stands behind them', async () => {
      const application = await app(driver);
      const response = await run(application, ADA, { keys: [1, 2, 3, 4, 5, 6, {}] });

      expect(response.status).toBe(422);
      expect(((await response.json()) as { errors: Record<string, string[]> }).errors.keys).toEqual(['At most 5 rows at once.']);
      expect(application.recorder.batches).toEqual([]);
    });

    const unknownKeys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`unknown${i}`, 'x']));

    it('refuses a query with more than 1,000 keys (422) and changes no row', async () => {
      const application = await app(driver);
      const response = await run(application, ADA, { all: true, query: unknownKeys(1001) });

      expect(response.status).toBe(422);
      expect(((await response.json()) as { errors: Record<string, string[]> }).errors).toEqual({
        query: ['At most 1000 query parameters.'],
      });
      expect(application.recorder.batches).toEqual([]);
    });

    it('takes a query with 1,000 keys', async () => {
      const application = await app(driver);

      expect((await run(application, ADA, { all: true, query: unknownKeys(1000) })).status).toBe(200);
    });

    it.each([
      ['more than 1,000 keys', unknownKeys(1001)],
      ['a value that is too long', { search: 'x'.repeat(2049) }],
    ])('never takes "all matching" with %s for chosen keys (422)', async (_what, query) => {
      const application = await app(driver);
      const response = await run(application, ADA, { all: true, query, keys: [2, 4] });

      expect(response.status).toBe(422);
      expect(application.recorder.batches, 'the chosen keys were acted on instead').toEqual([]);
    });

    it("is hidden from who may not see it (403), and needs the page's middleware (401)", async () => {
      const application = await app(driver);

      expect((await run(application, ALAN, { keys: [4] })).status, 'a hidden bulk action ran').toBe(403);
      expect((await run(application, undefined, { keys: [2] })).status).toBe(401);
      expect(application.recorder.batches).toEqual([]);
    });
  });

  describe('CSV export (GET …/export/:export)', () => {
    // A date cell is written as TIME: its format is not what these tests are about.
    const withoutTimes = (text: string) => text.replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?Z?/g, 'TIME');
    const csv = (application: TableTestApp, user: number | undefined, query = '') =>
      application.request(`${endpoint(MembersTable, 'export', 'csv')}${query ? `?${query}` : ''}`, { user });

    it("refuses a NUL character in the URL's search (400) before any row is read", async () => {
      const application = await app(driver);

      application.queries.length = 0;
      expect((await csv(application, ADA, 'search=a%00b')).status).toBe(400);
      expect(sentBadText(application), 'a refused search reached the database').toBe(false);
    });

    it('streams the visible columns as the table is filtered and sorted — no-store, a safe file name', async () => {
      const application = await app(driver);
      const response = await csv(application, ADA, 'sort=-joined&filter[role]=member');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-disposition')).toMatch(
        /^attachment; filename="members-(\d{4}-\d{2}-\d{2})\.csv"; filename\*=UTF-8''members-\1\.csv$/,
      );
      const bytes = new Uint8Array(await response.arrayBuffer());

      // A byte order mark first: spreadsheets read UTF-8 (umlauts) only with it.
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      const text = new TextDecoder().decode(bytes);

      expect(text.split('\r\n')).toEqual([
        '"name","email","role","joined","seen"',
        '"Edsger","edsger@example.com","member",' + text.split('\r\n')[1]!.split(',').slice(3).join(','),
        expect.stringMatching(/^"Grace","grace@example\.com","member",/),
        expect.stringMatching(/^"Alan","alan@example\.com","member",/),
        '',
      ]);
    });

    it('leaves a hidden column out — for who may export but not see it', async () => {
      const application = await app(driver);
      const text = await (await csv(application, EDSGER)).text();

      expect(text.split('\r\n')[0], 'a hidden column reached the export').toBe('"name","role","joined","seen"');
      expect(withoutTimes(text), 'a hidden column reached the export').toBe(
        [
          '"name","role","joined","seen"',
          '"Ada","admin","TIME","TIME"',
          '"Alan","member","TIME",""',
          '"Edsger","member","TIME",""',
          '"Grace","member","TIME","TIME"',
          '',
        ].join('\r\n'),
      );
    });

    it('escapes formulas (OWASP): a cell that starts with = + - @ tab CR LF gets a quote — quotes doubled, every field quoted', async () => {
      const application = await app(driver);

      await application.insert([
        { ...MEMBERS[1]!, id: 20, name: '=HYPERLINK("http://evil.example","x")', email: 'e1@example.com' },
        { ...MEMBERS[1]!, id: 21, name: '@SUM(1+1)', email: 'e2@example.com' },
      ]);
      const text = await (await csv(application, ADA, 'search=sum')).text();

      expect(text, 'a formula reached the CSV').toContain('"\'@SUM(1+1)"');
      const all = await (await csv(application, ADA)).text();

      expect(all, 'a formula reached the CSV').toContain('"\'=HYPERLINK(""http://evil.example"",""x"")"');
      expect(withoutTimes(all), 'a formula reached the CSV').toBe(
        [
          '"name","email","role","joined","seen"',
          '"\'=HYPERLINK(""http://evil.example"",""x"")","e1@example.com","member","TIME",""',
          '"\'@SUM(1+1)","e2@example.com","member","TIME",""',
          '"Ada","ada@example.com","admin","TIME","TIME"',
          '"Alan","alan@example.com","member","TIME",""',
          '"Edsger","edsger@example.com","member","TIME",""',
          '"Grace","grace@example.com","member","TIME","TIME"',
          '',
        ].join('\r\n'),
      );
    });

    it('streams large exports in batches — every row once', async () => {
      const application = await app(driver);

      await application.insert(
        Array.from({ length: 1203 }, (_, index) => ({
          ...MEMBERS[1]!,
          id: 100 + index,
          name: `Bulk ${String(index).padStart(4, '0')}`,
          email: `b${index}@example.com`,
        })),
      );
      const lines = (await (await csv(application, ADA, 'search=bulk')).text()).split('\r\n').filter(Boolean);

      expect(lines).toHaveLength(1204);
      expect(new Set(lines).size).toBe(1204);
    });

    it('goes on after the last row it wrote, not at an offset — rows deleted or added meanwhile shift nothing', async () => {
      const application = await app(driver);

      await application.insert(
        Array.from({ length: 600 }, (_, index) => ({
          ...MEMBERS[1]!,
          id: 100 + index,
          name: `Bulk ${String(index).padStart(4, '0')}`,
          email: `b${index}@example.com`,
        })),
      );
      // The first batch (500 rows) is written before the answer; the next is read when the client reads on.
      const response = await csv(application, ADA, 'search=bulk&sort=name');
      const db = application.connections.get();

      // Meanwhile: two rows of the first batch are deleted, and one is added before where the export stands.
      await db.deleteFrom('members').where('id', 'in', [100, 101]).execute();
      await application.insert([{ ...MEMBERS[1]!, id: 900, name: 'Bulk 0000a', email: 'added@example.com' }]);
      const rows = (await response.text())
        .split('\r\n')
        .filter(Boolean)
        .slice(1)
        .map((line) => line.slice(1, line.indexOf('"', 1)));
      const expected = Array.from({ length: 600 }, (_, index) => `Bulk ${String(index).padStart(4, '0')}`);
      const missing = expected.filter((name) => !rows.includes(name));
      const twice = rows.filter((name, index) => rows.indexOf(name) !== index);

      expect({ missing, twice }, JSON.stringify({ missing, twice })).toEqual({ missing: [], twice: [] });
      expect(rows).toEqual(expected);
    });

    it('goes on after the last row also when sorted by a boolean column — both ways, NULLs last (a cursor keeps the boolean)', async () => {
      const application = await app(driver);
      // 275 true, 275 false, 50 NULL: the 500th row — where the second batch goes on — is a boolean either way.
      const active = (index: number) => (index >= 550 ? null : index % 2 === 0);

      await application.insert(
        Array.from({ length: 600 }, (_, index) => ({
          ...MEMBERS[1]!,
          id: 100 + index,
          name: `Bulk ${String(index).padStart(4, '0')}`,
          email: `b${index}@example.com`,
          active: active(index),
        })),
      );
      // Ties by the key, in the sort's direction.
      const names = (rank: (value: boolean | null) => number, direction: 1 | -1) =>
        Array.from({ length: 600 }, (_, index) => index)
          .sort((a, b) => rank(active(a)) - rank(active(b)) || (a - b) * direction)
          .map((index) => `Bulk ${String(index).padStart(4, '0')}`);

      for (const [sort, rank] of [
        ['active', (value: boolean | null) => (value === false ? 0 : value === true ? 1 : 2)],
        ['-active', (value: boolean | null) => (value === true ? 0 : value === false ? 1 : 2)],
      ] as const) {
        const response = await application.request(`${endpoint(ActiveTable, 'export', 'csv')}?search=bulk&sort=${sort}`, {
          user: ADA,
        });
        const text = await response.text().catch((error: unknown) => `the stream failed: ${String(error)}`);
        const rows = text
          .split('\r\n')
          .filter(Boolean)
          .slice(1)
          .map((line) => line.slice(1, line.indexOf('"', 1)));

        expect(
          rows.length,
          `${sort}: ${rows.length} rows — ${text.includes('the stream failed') ? text.slice(text.indexOf('the stream failed')) : 'complete'}`,
        ).toBe(600);
        // Members the search leaves out (Ada, Alan, …) have no "Bulk" in their name — only the bulk rows count.
        expect(rows, sort).toEqual(names(rank, sort.startsWith('-') ? -1 : 1));
      }
    });

    it('refuses an export over its limit (422) before streaming a byte — never a file cut short', async () => {
      const application = await app(driver);
      const response = await application.request(endpoint(SmallExportTable, 'export', 'csv'), { user: ADA });

      expect(response.status, 'an export over its limit was streamed').toBe(422);
      expect(await response.text()).toContain('More than 3 rows match');
    });

    it('streams its later batches outside the transaction the handler answered in (a framework boundary)', async () => {
      const application = await app(driver);

      await application.insert(
        Array.from({ length: 1203 }, (_, index) => ({
          ...MEMBERS[1]!,
          id: 100 + index,
          name: `Bulk ${index}`,
          email: `b${index}@example.com`,
        })),
      );
      const response = await application.request('/teams/1/export-in-transaction', { user: ADA });

      expect(response.status).toBe(200);
      let text = '';

      try {
        text = await response.text();
      } catch (error) {
        text = `the stream failed: ${String(error)}`;
      }

      expect(text, 'a later batch ran in the finished transaction').not.toContain('the stream failed');
      expect(text.split('\r\n').filter(Boolean)).toHaveLength(1208); // header + 4 members + 1 203
    });

    it("has its own authorization: who may see the table but not export gets a 403 — a guest the middleware's 401", async () => {
      const application = await app(driver);

      expect((await csv(application, ALAN)).status, 'the export ran without its authorization').toBe(403);
      expect((await csv(application, undefined)).status).toBe(401);
      expect((await csv(application, ADA, 'sort=password')).status).toBe(400);
      expect((await csv(application, EDSGER, 'sort=email')).status).toBe(400);
    });
  });

  describe('wiring', () => {
    it("a page whose route does not parse the table's query is a programming error that says what to do", async () => {
      const application = await app(driver);

      expect((await application.request('/teams/1/no-schema', { user: ALAN })).status).toBe(500);
      const tables = application.application.container.createScope().make(DataTables);
      const ctx = {
        request: new Request('http://localhost/teams/1/members'),
        query: new URLSearchParams(),
        user: USERS[ALAN],
        team: 1,
      };

      await expect(tables.resolve(MembersTable, { ...ctx, route: pageOf(MembersTable) } as never)).rejects.toThrow(
        "give its request the table's schema: defineRequest({ query: membersTable.query })",
      );
    });

    it('answers an action request (x-marmeon-action) like useAction expects — JSON, no-store', async () => {
      const application = await app(driver);
      const response = await application.request(endpoint(MembersTable, 'action', 'deactivate'), {
        method: 'POST',
        user: ADA,
        json: { key: 4 },
        action: true,
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({ done: 1, skipped: 0, missing: 0 });
    });

    it("names the headers that choose between the redirect and the JSON in Vary — on both, and not on a handler's own response", async () => {
      const application = await app(driver);
      const url = endpoint(MembersTable, 'action', 'deactivate');
      const names = (response: Response) =>
        (response.headers.get('vary') ?? '')
          .toLowerCase()
          .split(/\s*,\s*/)
          .sort();
      const expected = ['accept', 'x-marmeon', 'x-marmeon-action', 'x-requested-with'];
      const json = await application.request(url, { method: 'POST', user: ADA, json: { key: 4 }, action: true });

      expect([json.status, names(json)]).toEqual([200, expected]);
      expect(json.headers.get('cache-control')).toContain('no-store');
      const back = await application.request(url, { method: 'POST', user: ADA, form: 'key=2', headers: { accept: 'text/html' } });

      expect([back.status, names(back)]).toEqual([303, expected]);
      const own = await application.request(endpoint(ByEmailTable, 'action', 'deactivate'), {
        method: 'POST',
        user: ADA,
        json: { key: 'edsger@example.com' },
      });

      expect([own.status, own.headers.get('vary')]).toEqual([418, null]);
    });

    it('a form posted without JavaScript goes back to the page (303) — the same checks, keys as text', async () => {
      const application = await app(driver);
      const back = { accept: 'text/html', referer: 'http://localhost/teams/1/members?sort=-joined' };
      const row = await application.request(endpoint(MembersTable, 'action', 'deactivate'), {
        method: 'POST',
        user: ADA,
        form: 'key=2',
        headers: back,
      });

      expect(row.status).toBe(303);
      expect(row.headers.get('location')).toBe('/teams/1/members?sort=-joined');
      const many = await application.request(endpoint(MembersTable, 'bulk', 'deactivate'), {
        method: 'POST',
        user: ADA,
        form: 'keys[]=4&keys[]=3&keys[]=9',
        headers: back,
      });

      expect(many.status).toBe(303);
      // "All matching" without JavaScript: `all=1`, the table's state in the bulk URL's query.
      const all = await application.request(`${endpoint(MembersTable, 'bulk', 'deactivate')}?filter%5Brole%5D=admin`, {
        method: 'POST',
        user: ADA,
        form: 'all=1',
        headers: back,
      });

      expect(all.status).toBe(303);
      expect(application.recorder.deactivated).toEqual([2]);
      expect(application.recorder.batches).toEqual([[4]]);
      // A refused one is the same 403 — never a redirect that hides it.
      expect(
        (
          await application.request(endpoint(MembersTable, 'action', 'deactivate'), {
            method: 'POST',
            user: ADA,
            form: 'key=3',
            headers: back,
          })
        ).status,
      ).toBe(403);
    });
  });
});
