import { can, type Authenticated } from '@marmeon/auth';
import { Clock } from '@marmeon/core';
import type { Database, Row, Tables } from '@marmeon/database';
import type { Serialize } from '@marmeon/http';
import { describe, expectTypeOf, it } from 'vitest';
import './__fixtures__/schema.ts';
import { MemberPolicy } from './__fixtures__/policies.ts';
import { defineMiddleware, defineRequest, defineRoutes, type HttpContext, type Next } from '@marmeon/router';
// @ts-expect-error — `RowAuthorization` is not exported
import type { RowAuthorization } from './index.ts';
// @ts-expect-error — `TableDefinition` is not exported
import type { TableDefinition } from './index.ts';
// @ts-expect-error — `TableVisibility` is not exported
import type { TableVisibility } from './index.ts';
import { rules as r } from '@marmeon/validation';
import type { AnyTableData, BulkOf, FilterEntryOf, FilterOf, TableController } from './client/index.ts';
import { conflict, json, RedirectResult } from '@marmeon/http';
import {
  action,
  bulk,
  column,
  type CheckColumnKey,
  type CheckFilters,
  defineTable,
  exportCsv,
  filter,
  type ContextOfTable,
  type DataTableRow,
  type TableContext,
  type TableExportEntry,
  type TableProps,
  DataTables,
} from './index.ts';

class Deactivate {
  handle(_row: { readonly id: number }, _ctx: TableContext<Authenticated>) {}
}
class DeactivateMany {
  handle(_rows: readonly { readonly id: number }[]) {}
}
class NeedsRole {
  handle(_row: { readonly role: string }) {}
}

const Members = defineTable({
  name: 'members',
  query: (db, ctx: TableContext<Authenticated>) => db.selectFrom('members').where('team_id', '=', Number(ctx.user.id)),
  key: 'id',
  columns: {
    name: column('name').sortable().searchable(),
    email: column('email').visible(MemberPolicy, 'viewEmails'),
    joined: column('created_at').sortable(),
    seen: column('last_seen_at').sortable(),
  },
  filters: { role: filter.select('role', ['admin', 'member']), joined: filter.dateRange('created_at') },
  defaultSort: '-joined',
  actions: { deactivate: action(Deactivate).authorize(MemberPolicy, 'deactivate').confirm() },
  bulk: { deactivate: bulk(DeactivateMany).authorize(MemberPolicy, 'deactivate').max(500) },
  export: { csv: exportCsv().authorize(MemberPolicy, 'export') },
});

describe('defineTable — authorize', () => {
  it('takes what can() returns — the snippet of the docs', () => {
    defineTable({
      name: 'members',
      query: (db, ctx: TableContext<Authenticated>) => db.selectFrom('members').where('team_id', '=', Number(ctx.user.id)),
      key: 'id',
      columns: { name: column('name') },
      authorize: can(MemberPolicy, 'viewAny'),
    });
  });

  it("takes can() with a resource the table's query binds", () => {
    defineTable({
      name: 'members',
      query: (db, _ctx: TableContext<Authenticated, { event: { readonly id: number } }>) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      authorize: can(MemberPolicy, 'viewEvent', 'event'),
    });
  });

  it('refuses a check that needs a user on a table without one', () => {
    defineTable({
      name: 'members',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — the table's context has no user: there is no authenticate() before it
      authorize: can(MemberPolicy, 'viewAny'),
    });
  });
});

describe('defineTable — authorize and the query string', () => {
  it('refuses a check that reads ctx.query: the page and the endpoints have another one', () => {
    defineTable({
      name: 'members',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — `query` differs between the page and the table's endpoints
      authorize: (ctx) => ctx.query.get('x') === '1',
    });
  });
});

describe('defineTable — typed from the query', () => {
  it('gives the client its rows: the columns by name, a hidden one optional, the key', () => {
    type Props = TableProps<typeof Members>;
    type Row = Props['rows'][number];
    expectTypeOf<Row['name']>().toEqualTypeOf<string>();
    expectTypeOf<Row['joined']>().toEqualTypeOf<string>();
    expectTypeOf<Row['seen']>().toEqualTypeOf<string | null>();
    expectTypeOf<Row['id']>().toEqualTypeOf<number>();
    expectTypeOf<Row['email']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Row['can']>().toEqualTypeOf<{ readonly deactivate: boolean }>();
    expectTypeOf<Props['columns'][number]['name']>().toEqualTypeOf<'name' | 'email' | 'joined' | 'seen'>();
    expectTypeOf<Props['filters'][number]['name']>().toEqualTypeOf<'role' | 'joined'>();
    expectTypeOf<Props['exports'][number]['name']>().toEqualTypeOf<'csv'>();
  });

  it('serializes to props the client takes — a table without filters, actions, exports or a sortable column too', () => {
    const Minimal = defineTable({
      name: 'minimal',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
    });
    const takes = (_data: AnyTableData) => {};

    takes(undefined as unknown as Serialize<TableProps<typeof Minimal>>);
    takes(undefined as unknown as Serialize<TableProps<typeof Members>>);
    expectTypeOf<keyof Serialize<TableProps<typeof Minimal>>>().toEqualTypeOf<keyof TableProps<typeof Minimal>>(); // no key lost
  });

  it('refuses what the query has not', () => {
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      // @ts-expect-error — 'emial' is not a column of the table's query
      columns: { email: column('emial') },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      // @ts-expect-error — a secret column
      columns: { password: column('password') },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      // @ts-expect-error — not a column
      key: 'uuid',
      columns: { name: column('name') },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      // @ts-expect-error — a text key names its type (keys are parsed by it)
      key: 'email',
      columns: { name: column('name') },
    });
    const byEmail = defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: { column: 'email', type: 'string' },
      columns: { name: column('name') },
    });

    expectTypeOf<TableProps<typeof byEmail>['rows'][number]['email']>().toEqualTypeOf<string>();
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      // @ts-expect-error — not a column
      key: { column: 'mail', type: 'string' },
      columns: { name: column('name') },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name').sortable(), email: column('email') },
      // @ts-expect-error — not sortable
      defaultSort: '-email',
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name').sortable(), email: column('email').visible(MemberPolicy, 'viewEmails').sortable() },
      // Type '"-email"' is not assignable to type '"'-email' is a column with .visible() — whoever may not see it would get a 400; the
      // default sort is a column everyone sees"'.
      // @ts-expect-error — a column some may not see: the default sort is everyone's
      defaultSort: '-email',
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — no such column
      filters: { role: filter.select('rol', ['a']) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — the handler wants a column the rows do not have
      actions: { promote: action(NeedsRole) },
    });
    // @ts-expect-error — not an ability of the policy
    action(Deactivate).authorize(MemberPolicy, 'deactivat');
    // @ts-expect-error — a column's visibility is asked once per request: an ability without a row
    column('email').visible(MemberPolicy, 'deactivate');
  });

  it('shows and sorts by a value the base query selects — under its name, never searched or filtered', () => {
    const Teams = defineTable({
      name: 'teams',
      query: (db) => db.selectFrom('teams').withCount('members', { as: 'size' }).withCount('members'),
      key: 'teams.id',
      columns: {
        name: column('teams.name').sortable(),
        size: column('size').sortable(),
        members_count: column('members_count').visible(MemberPolicy, 'viewEmails'),
      },
      defaultSort: '-size',
    });

    type Row = TableProps<typeof Teams>['rows'][number];
    expectTypeOf<Row['size']>().toEqualTypeOf<number>();
    expectTypeOf<Row['members_count']>().toEqualTypeOf<number | undefined>();
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams').withCount('members', { as: 'size' }),
      key: 'teams.id',
      // @ts-expect-error — a value the query selects is read under its own name
      columns: { members: column('size') },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams').withCount('members', { as: 'size' }),
      key: 'teams.id',
      // @ts-expect-error — the search runs in WHERE, which cannot see it
      columns: { size: column('size').searchable() },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams').withCount('members', { as: 'size' }),
      key: 'teams.id',
      columns: { size: column('size') },
      // @ts-expect-error — a filter runs in WHERE, which cannot see a value the query selects
      filters: { size: filter.select('size', ['1']) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams').withCount('members', { as: 'size' }),
      // @ts-expect-error — a key is a column of a table of the query, not a value it selects
      key: { column: 'size', type: 'integer' },
      columns: { size: column('size') },
    });
    // The messages name the way out, with the call to write.
    type Teams = Tables;
    const bySize = filter.select('size', ['1']);

    type Size = { id: number; name: string; size: number };
    expectTypeOf<
      CheckColumnKey<Teams, 'teams', 'size', Size>
    >().toEqualTypeOf<"'size' is a value the query selects — a key is a column of a table of the query: select from the query as a derived table, db.selectFrom(query.as('rows')), and name 'rows.size'">();
    expectTypeOf<CheckFilters<Teams, 'teams', { size: typeof bySize }, Size>['size']>().toEqualTypeOf<{
      readonly "'size' is a value the query selects — it can be shown and sorted by, not filtered by (a filter runs in the query's WHERE) — or select from the query as a derived table, db.selectFrom(query.as('rows')), whose columns can be filtered by": true;
    }>();
    // The recipe: the query as a derived table, whose computed column is a real one — key, search and filter.
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom(db.selectFrom('teams').withCount('members', { as: 'size' }).as('rows')).selectAll(),
      key: 'rows.size',
      columns: { size: column('rows.size').searchable() },
      filters: { size: filter.select('rows.size', ['1']) },
    });
  });
});

describe('filters by a relation and by options per request', () => {
  const Teams = defineTable({
    name: 'teams',
    query: (db) => db.selectFrom('teams'),
    key: 'teams.id',
    columns: { name: column('teams.name').sortable() },
    filters: {
      kind: filter.has('members', ['admin', { value: 'member', label: 'Members' }], { column: 'role' }),
      owner: filter.has('members', () => [{ value: '1', label: 'Ada' }]),
      name: filter.select('teams.name', () => ['x']),
    },
  });

  type Values = NonNullable<(typeof Teams.query)['~standard']['types']>['output'];

  it('types the URL value: the static options as a union, options computed for the request as text', () => {
    expectTypeOf<Values['filter[kind]']>().toEqualTypeOf<'admin' | 'member' | undefined>();
    expectTypeOf<Values['filter[owner]']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Values['filter[name]']>().toEqualTypeOf<string | undefined>();
  });

  it('needs options, and takes a "column" for has() only', () => {
    // @ts-expect-error — a filter without options allows nothing
    filter.has('members', []);
    // @ts-expect-error — an option is a text or { value, label }
    filter.select('role', [1]);
    // @ts-expect-error — a function must give the options, not a number
    filter.has('members', () => 1);
    // @ts-expect-error — only has() names a column of a related table
    filter.select('role', ['a'], { column: 'x' });
  });

  it('puts the options of a select or has filter into the props, with their labels', () => {
    type Filters = TableProps<typeof Teams>['filters'][number];
    expectTypeOf<Filters['name']>().toEqualTypeOf<'kind' | 'owner' | 'name'>();
    expectTypeOf<Extract<Filters, { type: 'has' }>['options']>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<Extract<Filters, { type: 'has' }>['labels']>().toEqualTypeOf<readonly string[]>();
  });

  it("checks the relation and the column against the query's tables", () => {
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams'),
      key: 'teams.id',
      columns: { name: column('teams.name') },
      // @ts-expect-error — no such relation
      filters: { kind: filter.has('nope', ['a']) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams'),
      key: 'teams.id',
      columns: { name: column('teams.name') },
      // @ts-expect-error — a relation of members, not of teams
      filters: { kind: filter.has('team', ['a']) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams'),
      key: 'teams.id',
      columns: { name: column('teams.name') },
      // @ts-expect-error — no such column in members
      filters: { kind: filter.has('members', ['a'], { column: 'nope' }) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('teams'),
      key: 'teams.id',
      columns: { name: column('teams.name') },
      // @ts-expect-error — a secret column of the related table
      filters: { kind: filter.has('vaults', ['a'], { column: 'token' }) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'members.id',
      columns: { name: column('members.name') },
      filters: { team: filter.has('team', ['1']), name: filter.has('team', ['a'], { column: 'name' }) },
    });
  });
});

describe('the query schema and the routes', () => {
  it("types the table's query fields — with its prefix, its sorts, its page sizes, its filter options", () => {
    type Values = NonNullable<(typeof Members.query)['~standard']['types']>['output'];
    expectTypeOf<Values['sort']>().toEqualTypeOf<'name' | '-name' | 'joined' | '-joined' | 'seen' | '-seen'>();
    expectTypeOf<Values['page']>().toEqualTypeOf<number>();
    expectTypeOf<Values['per_page']>().toEqualTypeOf<25 | 50 | 100>();
    expectTypeOf<Values['search']>().toEqualTypeOf<string>();
    expectTypeOf<Values['filter[role]']>().toEqualTypeOf<'admin' | 'member' | undefined>();
    const Feed = defineTable({
      name: 'feed',
      prefix: 'feed',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name').sortable() },
      pagination: { perPage: [10, 20], cursor: true },
    });

    type FeedValues = NonNullable<(typeof Feed.query)['~standard']['types']>['output'];
    expectTypeOf<FeedValues>().toEqualTypeOf<{
      readonly feed_sort: 'name' | '-name';
      readonly feed_cursor?: string;
      readonly feed_per_page: 10 | 20;
    }>();
    // No sortable column is everyone's: the sort has no default, so it is optional.
    const Hidden = defineTable({
      name: 'hidden',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { email: column('email').visible(MemberPolicy, 'viewEmails').sortable() },
    });

    type HiddenValues = NonNullable<(typeof Hidden.query)['~standard']['types']>['output'];
    expectTypeOf<HiddenValues>().toEqualTypeOf<{
      readonly sort?: 'email' | '-email';
      readonly page: number;
      readonly per_page: 25 | 50 | 100;
    }>();
    // A query schema the router takes: `defineRequest({ query: Members.query })` type-checks (CheckQuery).
    defineRequest({ query: Members.query });
  });

  it('spreads the entries of tables with filters and a cursor into another r.query()', () => {
    const Other = defineTable({
      name: 'other',
      prefix: 'b',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name').sortable() },
      filters: { kind: filter.select('role', ['x', 'y']) },
      pagination: { cursor: true },
    });
    const query = r.query({ ...Members.query.entries, ...Other.query.entries, tab: r.in(['all', 'mine']).default('all') });

    defineRequest({ query });
    type Values = NonNullable<(typeof query)['~standard']['types']>['output'];
    expectTypeOf<Values['filter[role]']>().toEqualTypeOf<'admin' | 'member' | undefined>();
    expectTypeOf<Values['b_filter[kind]']>().toEqualTypeOf<'x' | 'y' | undefined>();
    expectTypeOf<Values['b_cursor']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Values['tab']>().toEqualTypeOf<'all' | 'mine'>();
    expectTypeOf<Values['page']>().toEqualTypeOf<number>();
    // An entry is a rule for every key, never `undefined`, even for a key whose value may be.
    // @ts-expect-error — an entry is a rule, never undefined
    const cursorEntry: (typeof Other.query.entries)['b_cursor'] = undefined;
    // @ts-expect-error — an entry is a rule, never undefined
    const roleEntry: (typeof Members.query.entries)['filter[role]'] = undefined;

    void [cursorEntry, roleEntry];
    // CheckQuery still refuses a field of the page's own that cannot go back into a URL.
    defineRequest({
      // @ts-expect-error — a Date cannot go back into a URL
      query: r.query({
        ...Members.query.entries,
        since: r
          .string()
          .transform((value) => new Date(value))
          .default(new Date(0)),
      }),
    });
  });

  it('attaches the endpoints only to a page whose route gives the query what it needs', () => {
    defineRoutes((Route) => {
      const signedIn = Route.middleware(defineMiddleware<Authenticated>('auth', (_ctx, next) => next({ user: null! })));

      signedIn.get('/members', () => 'page').attach(Members.endpoints());
      // @ts-expect-error — the table's query needs ctx.user: this page's route has no authenticate() before it
      Route.get('/members', () => 'page').attach(Members.endpoints());
    });
  });

  it('takes middleware for all endpoints and for the export, bulk and action endpoints, and nothing else', () => {
    defineRoutes((Route) => {
      const signedIn = Route.middleware(defineMiddleware<Authenticated>('auth', (_ctx, next) => next({ user: null! })));
      const limit = defineMiddleware('limit', (_ctx, next) => next());

      signedIn
        .get('/a', () => 'page')
        .attach(
          Members.endpoints({
            middleware: [limit],
            export: { middleware: [limit] },
            bulk: { middleware: [] },
            action: { middleware: [limit, limit] },
          }),
        );
      // @ts-expect-error — an endpoint kind the table does not have
      signedIn.get('/b', () => 'page').attach(Members.endpoints({ exports: { middleware: [limit] } }));
      // @ts-expect-error — an unknown option next to a known one
      signedIn.get('/c', () => 'page').attach(Members.endpoints({ middleware: [limit], exports: { middleware: [limit] } }));
      class NeedsUser {
        handle(_ctx: HttpContext<Authenticated>, next: Next<{}>) {
          return next();
        }
      }
      const needsUser = NeedsUser;

      signedIn.get('/d', () => 'page').attach(Members.endpoints({ export: { middleware: [needsUser] } }));
      signedIn.get('/e', () => 'page').attach(Members.endpoints({ middleware: [needsUser] }));
      // A table whose query needs nothing: only the middleware's needs can fail these.
      const Plain = defineTable({
        name: 'plain',
        query: (db) => db.selectFrom('members'),
        key: 'id',
        columns: { name: column('name').sortable() },
      });

      Route.get('/p', () => 'page').attach(Plain.endpoints());
      // @ts-expect-error — the middleware needs ctx.user, which this page's route does not have
      Route.get('/f', () => 'page').attach(Plain.endpoints({ export: { middleware: [needsUser] } }));
      // @ts-expect-error — the middleware for all endpoints needs ctx.user, too
      Route.get('/g', () => 'page').attach(Plain.endpoints({ middleware: [needsUser] }));
      // @ts-expect-error — the middleware is a list
      signedIn.get('/h', () => 'page').attach(Members.endpoints({ export: { middleware: limit } }));
    });
  });

  it('leaves the types of the table as they were', () => {
    expectTypeOf<ContextOfTable<typeof Members>>().toEqualTypeOf<TableContext<Authenticated>>();
    expectTypeOf<TableProps<typeof Members>['page']>().toHaveProperty('perPage');
  });
});

export type Hidden = [RowAuthorization, TableDefinition, TableVisibility];

describe("defineTable — a query on its module's Database", () => {
  it("takes Database<'directory'> and still types the columns from the query", () => {
    const Table = defineTable({
      name: 'members',
      query: (db: Database<'directory'>, ctx: TableContext<Authenticated>) =>
        db.selectFrom('members').where('team_id', '=', Number(ctx.user.id)),
      key: 'id',
      columns: { name: column('name').sortable() },
    });

    expectTypeOf<DataTableRow<typeof Table>>().toEqualTypeOf<{ readonly id: number; readonly name: string }>();
    defineTable({
      name: 'members',
      query: (db: Database<'directory'>) => db.selectFrom('members'),
      key: 'id',
      // @ts-expect-error — the table has no column `nope`
      columns: { nope: column('nope') },
    });
  });

  it('reads the tables another module exposes, and no others', () => {
    defineTable({
      name: 'teams',
      query: (db: Database<'billing'>) => db.selectFrom('teams'),
      key: 'id',
      columns: { name: column('name') },
    });
    defineTable({
      name: 'members',
      // @ts-expect-error — `members` is no table of the billing module, and the directory module does not expose it
      query: (db: Database<'billing'>) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
    });
    defineTable({
      name: 'members',
      // @ts-expect-error — the same for a join
      query: (db: Database<'billing'>) => db.selectFrom('ledger').innerJoin('members', 'members.id', 'ledger.id'),
      key: 'id',
      columns: { note: column('note') },
    });
  });

  it('leaves a query without an annotation seeing every table', () => {
    defineTable({
      name: 'members',
      query: (db) => db.selectFrom('members').innerJoin('ledger', 'ledger.id', 'members.id'),
      key: 'members.id',
      columns: { note: column('ledger.note') },
    });
  });

  it('refuses a context that is none and a db that reads nothing', () => {
    defineTable({
      name: 'members',
      // @ts-expect-error — `ctx` is a TableContext
      query: (db, ctx: { tenant: number }) => db.selectFrom('members').where('team_id', '=', ctx.tenant),
      key: 'id',
      columns: { name: column('name') },
    });
    defineTable({
      name: 'members',
      // @ts-expect-error — `db` is a database
      query: (db: { tenant: number }) => (db as never as Database).selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
    });
  });

  it('types the route parameters a query reads', () => {
    defineTable({
      name: 'members',
      query: (db: Database<'directory'>, ctx: TableContext<Authenticated, { team: Row<'teams'> }>) =>
        db.selectFrom('members').where('team_id', '=', ctx.params.team.id),
      key: 'id',
      columns: { name: column('name') },
    });
    defineTable({
      name: 'members',
      query: (db: Database<'directory'>, ctx: TableContext<Authenticated, { team: Row<'teams'> }>) =>
        // @ts-expect-error — the parameter `team` has no column `nope`
        db.selectFrom('members').where('team_id', '=', ctx.params.team.nope),
      key: 'id',
      columns: { name: column('name') },
    });
  });
});

class SetRole {
  handle(_row: { readonly id: number }, _ctx: unknown, _input: { readonly role: 'admin' | 'member' }) {}
}
class SetRoles {
  handle(_rows: readonly { readonly id: number }[], _ctx: unknown, _input: { readonly role: 'admin' | 'member' }) {}
}
class WantsInput {
  handle(_row: { readonly id: number }, _ctx: unknown, _input: { readonly role: string }) {}
}
class WantsOtherInput {
  handle(_row: { readonly id: number }, _ctx: unknown, _input: { readonly team: number }) {}
}

const roleInput = r.object({ role: r.in(['admin', 'member']) });

const WithInput = defineTable({
  name: 'with-input',
  query: (db, ctx: TableContext<Authenticated>) => db.selectFrom('members').where('team_id', '=', Number(ctx.user.id)),
  key: 'id',
  columns: { name: column('name') },
  actions: {
    setRole: action(SetRole).input(roleInput),
    plain: action(Deactivate),
    built: action(SetRole).input(async () => roleInput),
  },
  bulk: { setRole: bulk(SetRoles).input(roleInput), plain: bulk(DeactivateMany) },
});

describe('actions with input', () => {
  type Props = TableProps<typeof WithInput>;
  type Inputs = NonNullable<Props['~inputs']>;

  it("carries the schema's input type per action that takes one — a function building the schema too", () => {
    expectTypeOf<Inputs['actions']>().toEqualTypeOf<{
      setRole: { role: 'admin' | 'member' };
      built: { role: 'admin' | 'member' };
    }>();
    expectTypeOf<keyof Inputs['bulk']>().toEqualTypeOf<'setRole'>();
  });

  it('leaves input optional on an untyped controller — run(name, row) and runBulk(name) still compile', () => {
    const untyped = undefined as unknown as TableController;
    const row = undefined as unknown as AnyTableData['rows'][number];

    void untyped.run('anything', row);
    void untyped.runBulk('anything');
    void untyped.run('anything', row, { input: { any: 1 } });
    void untyped.runBulk('anything', { input: 1 });
  });

  it('serializes to props the client takes', () => {
    const takes = (_data: AnyTableData) => {};

    takes(undefined as unknown as Serialize<Props>);
  });

  it('requires the input of an action that has one, and refuses it for one that has none (client)', () => {
    const table = undefined as unknown as TableController<Props>;
    const row = undefined as unknown as Props['rows'][number];

    void table.run('setRole', row, { input: { role: 'admin' } });
    void table.run('plain', row);
    void table.runBulk('setRole', { input: { role: 'member' } });
    void table.runBulk('plain', { confirm: 'sure?' });
    // @ts-expect-error — the action takes an input
    void table.run('setRole', row);
    // @ts-expect-error — a role that is none
    void table.run('setRole', row, { input: { role: 'owner' } });
    // @ts-expect-error — the action takes no input
    void table.run('plain', row, { input: { role: 'admin' } });
    // @ts-expect-error — the bulk action takes an input
    void table.runBulk('setRole');
    // @ts-expect-error — the bulk action takes no input
    void table.runBulk('plain', { input: {} });
  });

  it("checks the handler's input against the schema's output, and refuses a handler that wants one the action has not", () => {
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — the handler takes a team, the schema gives a role
      actions: { setRole: action(WantsOtherInput).input(roleInput) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — the handler takes an input, the action has no .input()
      actions: { setRole: action(WantsInput) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — the handler takes an input, the bulk action has no .input()
      bulk: { setRole: bulk(SetRoles) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      actions: { ok: action(WantsInput).input(r.object({ role: r.string() })) },
    });
  });

  it('refuses a handler that answers conflict(…) — a table answers counts, a stale save would read as a success', () => {
    class StaleRow {
      handle(_row: { readonly id: number }) {
        return conflict({ version: 2 });
      }
    }
    class MaybeStale {
      async handle(_rows: readonly { readonly id: number }[]) {
        return Math.random() > 0.5 ? conflict({ version: 2 }) : { done: true };
      }
    }
    // A handler that returns `any` (an untyped call inside) says nothing about a conflict: it compiles, the endpoint refuses a real one.
    class Untyped {
      handle(_row: { readonly id: number }): any {
        return JSON.parse('{}');
      }
    }
    class UntypedAsync {
      async handle(_rows: readonly { readonly id: number }[]): Promise<any> {
        return JSON.parse('{}');
      }
    }
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      actions: { untyped: action(Untyped) },
      bulk: { untyped: bulk(UntypedAsync) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — 'stale': its handler returns conflict(…)
      actions: { stale: action(StaleRow) },
    });
    defineTable({
      name: 'x',
      query: (db) => db.selectFrom('members'),
      key: 'id',
      columns: { name: column('name') },
      // @ts-expect-error — 'maybe': its handler returns conflict(…) in one branch
      bulk: { maybe: bulk(MaybeStale) },
    });
  });

  it('takes a schema or a function building one, and nothing else', () => {
    // @ts-expect-error — a number is no schema
    action(Deactivate).input(42);
  });
});

type SelectEntry<N extends string> = {
  readonly name: N;
  readonly type: 'select';
  readonly key: string;
  readonly options: readonly string[];
  readonly labels: readonly string[];
  readonly value: string | null;
};
type DateRangeEntry<N extends string> = {
  readonly name: N;
  readonly type: 'dateRange';
  readonly key: string;
  readonly value: string | null;
};

class Archive {
  handle(_row: { readonly id: number }) {
    return { archivedAt: new Date(), count: 1 };
  }
}
class ArchiveMany {
  async handle(_rows: readonly { readonly id: number }[]) {
    return { archivedAt: new Date(), ids: [1, 2] };
  }
}
class Download {
  handle(_row: { readonly id: number }) {
    return new Response('x');
  }
}
class AnswersJson {
  handle(_row: { readonly id: number }) {
    return json({ x: 1 });
  }
}
class MaybeJson {
  handle(_row: { readonly id: number }) {
    return json(Math.random() > 0.5 ? { x: 1 } : undefined);
  }
}
class NothingJson {
  handle(_row: { readonly id: number }) {
    return json(undefined);
  }
}
class Redirects {
  handle(_rows: readonly { readonly id: number }[]) {
    return new RedirectResult().back('/');
  }
}
class MaybeAnswer {
  handle(_rows: readonly { readonly id: number }[]) {
    return Math.random() > 0.5 ? { note: 'x' } : undefined;
  }
}

const Typed = defineTable({
  name: 'typed',
  query: (db, ctx: TableContext<Authenticated>) => db.selectFrom('members').where('team_id', '=', Number(ctx.user.id)),
  key: 'id',
  columns: { name: column('name').sortable() },
  filters: {
    role: filter.select('role', ['admin', 'member']),
    team: filter.has('team', ['a', 'b']),
    joined: filter.dateRange('created_at'),
  },
  actions: {
    archive: action(Archive),
    download: action(Download),
    plain: action(Deactivate),
    json: action(AnswersJson),
    maybeJson: action(MaybeJson),
    nothingJson: action(NothingJson),
  },
  bulk: { archive: bulk(ArchiveMany), maybe: bulk(MaybeAnswer), plain: bulk(DeactivateMany), redirect: bulk(Redirects) },
});

describe('filters by name and the answers of actions', () => {
  type Props = TableProps<typeof Typed>;
  const table = undefined as unknown as TableController<Props>;
  const row = undefined as unknown as Props['rows'][number];

  it('gives filter(name) the entry of exactly the kind the definition gave it', () => {
    expectTypeOf(table.filter('role')).toExtend<SelectEntry<'role'> | undefined>();
    expectTypeOf(table.filter('role')).not.toExtend<DateRangeEntry<'role'> | undefined>();
    expectTypeOf(table.filter('joined')).toExtend<DateRangeEntry<'joined'> | undefined>();
    expectTypeOf(table.filter('joined')).not.toExtend<SelectEntry<'joined'> | undefined>();
    expectTypeOf(table.filter('role')?.options).toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf(table.filter('team')?.labels).toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf(table.filter('role')?.type).toEqualTypeOf<'select' | undefined>();
    expectTypeOf(table.filter('joined')?.type).toEqualTypeOf<'dateRange' | undefined>();
    expectTypeOf(table.filter('joined')?.value).toEqualTypeOf<string | null | undefined>();
    // @ts-expect-error — a date range has no options
    void table.filter('joined')?.options;
    // @ts-expect-error — no such filter
    void table.filter('nope');
  });

  it('works in a generic component', () => {
    const typeOf = <T extends AnyTableData>(controller: TableController<T>, name: FilterOf<T>) => controller.filter(name)?.type;

    expectTypeOf(typeOf(table, 'role')).toEqualTypeOf<'select' | 'has' | 'dateRange' | undefined>();
    const entryOf = <T extends AnyTableData>(
      controller: TableController<T>,
      name: FilterOf<T>,
    ): FilterEntryOf<T, FilterOf<T>> | undefined => controller.filter(name);

    void entryOf;
  });

  it("keeps filters an array in the definition's order, discriminated by name", () => {
    const entry = undefined as unknown as Props['filters'][number];

    if (entry.name === 'role') expectTypeOf(entry.options).toEqualTypeOf<readonly string[]>();
    if (entry.name === 'joined') expectTypeOf(entry.type).toEqualTypeOf<'dateRange'>();
    const found = undefined as unknown as Props['filters'][number] | undefined;

    if (found?.type === 'dateRange') expectTypeOf(found.name).toEqualTypeOf<'joined'>();
    // @ts-expect-error — a date range has no options
    void (entry.name === 'joined' ? entry.options : []);
    const status = (undefined as unknown as Props['filters']).find((candidate) => candidate.name === 'role');

    expectTypeOf(status?.type).toEqualTypeOf<'select' | undefined>();
  });

  it('still sets a filter with a value', () => {
    expectTypeOf(table.filter('role', 'admin')).toEqualTypeOf<void>();
    // @ts-expect-error — no such filter
    table.filter('nope', 'x');
  });

  it('types the answer of a row action by its handler, as JSON', async () => {
    const outcome = await table.run('archive', row);

    if (outcome.ok && outcome.kind === 'data') {
      expectTypeOf(outcome.data.data).toEqualTypeOf<{ archivedAt: string; count: number } | undefined>();
      expectTypeOf(outcome.data.done).toEqualTypeOf<number>();
    }
  });

  it('types the answer of a bulk action by its handler — a promise is awaited, a Date becomes a string', async () => {
    const outcome = await table.runBulk('archive');

    if (outcome.ok && outcome.kind === 'data')
      expectTypeOf(outcome.data.data).toEqualTypeOf<{ archivedAt: string; ids: number[] } | undefined>();
  });

  it('leaves out undefined from the answer, and has none for a handler that returns nothing', async () => {
    const maybe = await table.runBulk('maybe');

    if (maybe.ok && maybe.kind === 'data') expectTypeOf(maybe.data.data).toEqualTypeOf<{ note: string } | undefined>();
    for (const outcome of [await table.run('plain', row), await table.runBulk('plain')]) {
      if (outcome.ok && outcome.kind === 'data') expectTypeOf(outcome.data.data).toEqualTypeOf<undefined>();
    }
  });

  it('types the outcome of a handler that answers for itself as that answer, without the counts', async () => {
    const json = await table.run('json', row);

    if (json.ok && json.kind === 'data') {
      expectTypeOf(json.data).toEqualTypeOf<{ x: number }>();
      // @ts-expect-error — the body is the handler's own: no counts
      void json.data.done;
    }

    // `json(undefined)` is a 204: the browser reads undefined.
    const maybeJson = await table.run('maybeJson', row);

    if (maybeJson.ok && maybeJson.kind === 'data') expectTypeOf(maybeJson.data).toEqualTypeOf<{ x: number } | undefined>();
    const nothingJson = await table.run('nothingJson', row);

    if (nothingJson.ok && nothingJson.kind === 'data') expectTypeOf(nothingJson.data).toEqualTypeOf<undefined>();
    const download = await table.run('download', row);

    if (download.ok && download.kind === 'data') {
      expectTypeOf(download.data).toEqualTypeOf<unknown>();
    }

    // A redirect arrives as a redirect: there is no data outcome to read.
    const redirect = await table.runBulk('redirect');

    expectTypeOf(redirect.kind).toEqualTypeOf<'redirect' | 'invalid' | 'exception' | 'cancelled'>();
    // The table's own answer keeps its counts.
    const plain = await table.run('plain', row);

    if (plain.ok && plain.kind === 'data') expectTypeOf(plain.data.done).toEqualTypeOf<number>();
  });

  it("types a generic controller's outcome", async () => {
    const run = async <T extends AnyTableData>(controller: TableController<T>, name: BulkOf<T>) => {
      const outcome = await controller.runBulk(name, ...(undefined as never));

      return outcome.kind;
    };

    void run;
  });

  it('keeps an untyped controller at unknown', async () => {
    const untyped = undefined as unknown as TableController;
    const outcome = await untyped.runBulk('anything');

    if (outcome.ok && outcome.kind === 'data') expectTypeOf(outcome.data.data).toEqualTypeOf<unknown>();
    expectTypeOf(untyped.filter('anything')?.type).toEqualTypeOf<'select' | 'has' | 'dateRange' | undefined>();
    takesAny(undefined as unknown as Serialize<Props>);
  });
});

const takesAny = (_data: AnyTableData) => {};

// A table's own check resolves a token as well as a class.
column('email').visible((_ctx, resolve) => resolve(Clock).now() > 0);
// @ts-expect-error — a token is no name: `'Clock'` is not a key.
column('email').visible((_ctx, resolve) => resolve('Clock') !== undefined);

// An export's file name: a string, or a function of the request that may await and resolve a token.
exportCsv().filename('members');
exportCsv().filename((ctx, resolve, translator) => `${ctx.params.team}-${resolve(Clock).now()}-${translator?.locale}`);
exportCsv().filename(async () => 'members');
// @ts-expect-error — a number is no name.
exportCsv().filename(42);
// @ts-expect-error — the function answers a string.
exportCsv().filename(() => 42);

// `tables.exports()` lists the entries of the table's props, typed with the table's export names.
declare const tables: DataTables;
declare const membersContext: ContextOfTable<typeof Members>;
void (async () => {
  const listed = await tables.exports(Members, membersContext);

  expectTypeOf(listed).toEqualTypeOf<TableProps<typeof Members>['exports']>();
  expectTypeOf(listed).toEqualTypeOf<readonly TableExportEntry<'csv'>[]>();
  expectTypeOf(listed[0]!.name).toEqualTypeOf<'csv'>();
  // @ts-expect-error — the table has no export 'pdf'.
  const wrong: 'pdf' = listed[0]!.name;

  void wrong;
})();

// The base query gets the request's `resolve` as its third argument: a token gives its service, a wrong token is refused.
const Resolving = defineTable({
  name: 'resolving',
  query: (db, ctx: TableContext<Authenticated>, resolve) =>
    db.selectFrom('members').where('team_id', '=', Number(ctx.user.id) + resolve(Clock).now()),
  key: 'id',
  columns: { name: column('name') },
});

expectTypeOf<ContextOfTable<typeof Resolving>>().toEqualTypeOf<TableContext<Authenticated>>();
defineTable({
  name: 'wrong-token',
  // @ts-expect-error — a token is no name: `'Clock'` is not a class.
  query: (db, _ctx: TableContext, resolve) => db.selectFrom('members').where('team_id', '=', resolve('Clock')),
  key: 'id',
  columns: { name: column('name') },
});

// A column only the file has is no column of the page: not in the row, the props or the sortable names; it cannot be sorted or searched.
const FileColumns = defineTable({
  name: 'file-columns',
  query: (db, _ctx: TableContext) => db.selectFrom('members'),
  key: 'id',
  columns: {
    name: column('name').sortable(),
    email: column('email').exportOnly(),
    role: column('role').visible(MemberPolicy, 'viewEmails').exportOnly(),
  },
  export: { csv: exportCsv().columns(['email', 'name', 'role']), plain: exportCsv() },
});

expectTypeOf<DataTableRow<typeof FileColumns>>().toEqualTypeOf<{ readonly name: string; readonly id: number }>();
expectTypeOf<TableProps<typeof FileColumns>['columns'][number]['name']>().toEqualTypeOf<'name'>();
expectTypeOf<TableProps<typeof FileColumns>['exports'][number]['name']>().toEqualTypeOf<'csv' | 'plain'>();
// @ts-expect-error — a column only the file has is not sortable.
column('email').exportOnly().sortable();
// @ts-expect-error — and not searchable.
column('email').exportOnly().searchable();
// @ts-expect-error — a sortable column is on the page.
column('email').sortable().exportOnly();
// @ts-expect-error — a searchable column is on the page.
column('email').searchable().exportOnly();
column('email').exportOnly().label('E-mail').visible(MemberPolicy, 'viewEmails');
column('email').label('E-mail').visible(MemberPolicy, 'viewEmails').exportOnly();

// An export names the table's columns only.
defineTable({
  name: 'file-columns-wrong',
  query: (db, _ctx: TableContext) => db.selectFrom('members'),
  key: 'id',
  columns: { name: column('name') },
  // @ts-expect-error — 'emial' is no column of the table.
  export: { csv: exportCsv().columns(['name', 'emial']) },
});
// @ts-expect-error — the names are a list.
exportCsv().columns('name');
exportCsv()
  .columns(['name'])
  .max(5)
  .authorize(() => true)
  .delimiter(';')
  .filename('members');
