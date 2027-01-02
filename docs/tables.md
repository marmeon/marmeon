# Data Tables

## Introduction

A list that people sort, filter, page through, tick rows in, act on and download is where the classic leaks of a web app live: a
hidden column that still travels in the props, a sort parameter that reaches `ORDER BY`, a bulk action that takes another tenant's
ids, a cell that a spreadsheet runs as a formula. A data table handles them once. You write **one definition** per table on the
server; the URL holds its state and is parsed strictly; its actions and exports are endpoints that check everything again. The
browser half is headless: `useTable()` gives a component what the props allow and renders nothing itself.

Install the package first with [`marmeon add`](packages.md#introduction), in the version of the app's other framework packages:

```sh
pnpm marmeon add table
```

Where [`marmeon add`](packages.md#packages-you-add) refuses (yarn, bun, a workspace and the other cases listed there), run `pnpm add -E @marmeon/table@<version of your app>` and `marmeon discover`.

This page builds the members table of the web app: every member with a confirmed address and the number of their links, an e-mail
column only administrators see, a row action, a bulk action and a CSV export.

```ts title="modules/members/tables/MembersTable.ts"
import type { Authenticated } from '@marmeon/auth';
import { action, bulk, column, defineTable, exportCsv, filter, type TableContext } from '@marmeon/table';
import { RemoveMemberLinks } from '../actions/RemoveMemberLinks.ts';
import { RemoveMembersLinks } from '../actions/RemoveMembersLinks.ts';
import { MemberPolicy } from '../policies/MemberPolicy.ts';

export const MembersTable = defineTable({
  name: 'members',
  query: (db, _ctx: TableContext<Authenticated>) =>
    db.selectFrom('users').withCount('profile_links', { as: 'links' }).where('users.email_verified_at', 'is not', null),
  key: 'users.id',
  columns: {
    name: column('users.name').sortable().searchable(),
    email: column('users.email').visible(MemberPolicy, 'viewEmails').sortable().searchable(),
    joined: column('users.created_at').sortable(),
    links: column('links').sortable(),
  },
  filters: {
    joined: filter.dateRange('users.created_at'),
    locale: filter.select('users.locale', ['en', 'de']),
  },
  defaultSort: 'name',
  pagination: { perPage: [10, 25, 50] },
  actions: { removeLinks: action(RemoveMemberLinks).visible(MemberPolicy, 'moderate').authorize(MemberPolicy, 'removeLinks').confirm() },
  bulk: { removeLinks: bulk(RemoveMembersLinks).visible(MemberPolicy, 'moderate').authorize(MemberPolicy, 'removeLinks').confirm().max(100) },
  export: { csv: exportCsv().authorize(MemberPolicy, 'export') },
});
```

`defineTable()` is typed from the base query's tables, so a column that does not exist, a sort that is not sortable or an ability
the policy lacks is a compile error.

## Defining a table

### The base query

`query(db, ctx, resolve)` returns every row the table may ever show in this request. Pages, actions, bulk actions and exports all start
from it, so it is the boundary: put the tenant here, `.where('users.team_id', '=', ctx.user.team_id)`, and nothing of another
tenant can be shown, changed or downloaded. The base query selects nothing but values it computes, such as a
[count](queries.md#counting-related-rows). The table selects the visible columns and the key itself. Type its `ctx` as
`TableContext<…>` with what the routes' middleware adds, such as `Authenticated`.

An `orderBy()` of the base query is the table's default order: the rows come in it while the URL names no `?sort=`. Some
orders do not apply to every user or on every path: see the exceptions in [Sorting and pages](#sorting-and-pages).

An untyped `db` sees every table of the app. To keep the query inside its module, annotate it as the module's
[`Database<'members'>`](queries.md#module-boundaries): the module's own tables and the ones other modules expose, and any other
table is a compile error. The table's columns are still typed from the query.

```ts
query: (db: Database<'members'>, ctx: TableContext<Authenticated>) =>
  db.selectFrom('users').where('users.team_id', '=', ctx.user.team_id),
```

A table on a route with a bound parameter, `/teams/{team}/members`, reads it from `ctx.params`; type the context with the parameters the route binds:

```ts
query: (db: Database<'members'>, ctx: TableContext<Authenticated, { team: Row<'teams'> }>) =>
  db.selectFrom('users').where('users.team_id', '=', ctx.params.team.id),
```

The restriction is a type, as everywhere else: at runtime the table passes the app's connection.

#### Queries the table cannot narrow

The table adds conditions and limits of its own to this query. It refuses a call whose condition or limit some part of your query
would not respect, instead of showing or changing rows the query leaves out. The error names the part.

In the table below, a condition is a filter, the search, a row action or the chosen rows of a bulk action.

| Your query has | Refused |
| --- | --- |
| `limit()`, `offset()`, `fetch()` | every condition, an offset page, a bulk action over all matching rows |
| `distinctOn()` | every condition |
| `union()`, `intersect()`, `except()` | every condition |
| a set operation whose parts end up naming different columns | every call that reads rows |
| `groupBy()` and `having()` | a filter or the search on a column that may differ within a group |
| on SQLite, a `groupBy()` or `having()` that does not give one row per key | every condition |

A column has one value in a group when `groupBy()` names it, or names the whole primary key of its table. Postgres and MySQL
refuse a row action or a chosen key without that guarantee themselves. The key reaches them as a bound parameter; MySQL accepts
a literal in its place. A `has` filter counts as a condition on the column its relation matches on.

Add the column to `groupBy()` when each group has one value of it. This is also how a key that is not the primary key gets
through on SQLite: `.groupBy(['users.id', 'users.uuid'])`. In a query with a join, the column and the key name their table, such
as `teams.name`.

The parts of a set operation match by position, and the table adds its columns to the first part only. To read a set operation
directly, let the first part select nothing. Let every other part select the key and all columns under their names in `columns`,
in that order (`'users.created_at as joined'`), without `selectAll()`. The key needs a `column()` of its own. The table refuses
such a query when a column is hidden for the user, and when a page or an export holds fewer columns than the parts select. A
table with an `exportOnly()` column therefore needs a derived table. So does an offset page over a set operation and, on MySQL, a
bulk action over all matching rows.

The table does not see a bound written as raw SQL with `modifyEnd()` or `modifyFront()`, nor an aggregate selected without
`groupBy()`.

The way out is always a derived table. Select from your query with `db.selectFrom(…as('rows'))`, and name the key and the columns
after it:

```ts
query: (db: Database<'members'>, ctx: TableContext<Authenticated>) => {
  const newest = db.selectFrom('users').where('users.team_id', '=', ctx.user.team_id).orderBy('users.id', 'desc').limit(100);

  return db.selectFrom(newest.select(['users.id', 'users.name']).as('rows'));
},
key: 'rows.id',
columns: { name: column('rows.name').sortable().searchable() },
```

- Select every column that the table and its filters use inside the derived table.
- Over a set operation, let every part select all of them under the same names, then use `db.selectFrom(query.as('rows'))`.
- Over a grouped query, the derived table can hold only grouped columns and aggregates.
- An `orderBy()` inside the derived table is not the table's order. Put the order on the query the table gets.
- [`filter.has()`](#filtering-by-a-relation) needs a table with relations, so it does not work on a derived table.

#### What the query receives

The base query gets the connection, the request's context and the request's `resolve`, the same one the table's checks get. A
service of the container, such as the `Clock` or a class that knows the tenant, is therefore one call away, and the page and every
endpoint (rows, actions, bulk actions, exports and their counts) build the query with it. Only `tables.exports()` never runs the
query: it lists what the download offers. Its `ctx` has no `query`, because the page and the table's endpoints have different URLs
and the query string of one is not the other's. A parameter of the table is therefore one of three things:

- **A filter**, when the value narrows the rows: the URL chooses it, and the table checks it against the filter's options.
- **A value of the request or of a service**, when the rows depend on something the request knows, such as the day. Read it from
  `resolve(...)`, or let a middleware of the page's route set it: the table's endpoints hang on that route, so their `ctx` carries
  it too (see [Middleware per endpoint](#middleware-per-endpoint)).
- **A table of its own**, when the value changes which rows exist rather than which are shown: the window of a time series
  (daily or weekly buckets, from another start) is one table for each window, built from one function and each with its own
  `prefix`. The window is then the address of the page and of its file.

The clock is a service like any other, so `app.travel()` in a test moves the table with the rest:

```ts title="modules/members/tables/RecentMembersTable.ts"
import { can, type Authenticated } from '@marmeon/auth';
import { Clock } from '@marmeon/core';
import { column, defineTable, type TableContext } from '@marmeon/table';
import { MemberPolicy } from '../policies/MemberPolicy.ts';

const MONTH = 30 * 24 * 60 * 60 * 1000;

export const RecentMembersTable = defineTable({
  name: 'recent-members',
  query: (db, _ctx: TableContext<Authenticated>, resolve) =>
    db.selectFrom('users').where('users.created_at', '>=', new Date(resolve(Clock).now() - MONTH).toISOString()),
  key: 'users.id',
  columns: {
    name: column('users.name').sortable().searchable(),
    joined: column('users.created_at').sortable(),
  },
  defaultSort: '-joined',
  authorize: can(MemberPolicy, 'viewAny'),
});
```

Scope by a service the same way: `.where('users.team_id', '=', resolve(TenantScope).teamOf(ctx))` applies to the page and to every
endpoint alike, so a row outside the scope is invisible to each of them.

### Columns

A column is a column of the query: `column('name')`, or `column('users.name')` for a join. Its key in `columns` is its **alias**,
the only name the URL, the props and the export ever use. The members table calls `users.created_at` `joined`, and no URL ever
says `created_at`.

| Method | What it does |
| --- | --- |
| `.sortable()` | The table may sort by it. |
| `.searchable()` | The search looks into it while the user can see it: case-insensitive (SQLite folds ASCII letters only), with `LIKE`'s wildcards taken literally on every driver, MySQL included ([MySQL](database.md#mysql); MariaDB is not supported). |
| `.label(text)` | Its heading in the props and in the CSV. Without it, the props carry `label: null`, the page labels the column through `useTable()`'s `labels`, and the CSV heading is the alias. |
| `.label((t) => t('members.column.name'))` | The heading in the request's language: the function runs once per request with `t(key, params?)` of the request's translator (`@marmeon/i18n`), and `t` gives the key itself where none is bound. The props and the CSV carry the same text. |
| `.exportOnly()` | A column for the files only, see [Exports](#exports): not in the props, the rows or the row's type, and neither sortable nor searchable. |
| `.visible(Policy, 'ability')` | Only users the policy allows see it. Asked once per request, without a row. |
| `.visible((ctx, resolve) => …)` | The same with a function of your own. It must return exactly `true`; anything else hides the column. |
| `.visible(can(Policy, 'ability', 'param'))` | The same with an ability that takes a resource of the path, such as the tenant the route binds: see [A capability of the path](#a-capability-of-the-path). A 403 or 404 of the check means hidden. |

A hidden column is not selected, not sent and not exported, and in the row's type it is optional. A column that a migration marked
`.secret()`, such as a password hash, cannot be a column at all: that is a compile error, and a column that names a `secret(eb, …)`
of the base query is refused when the table runs. A base query that reads a secret with `secret()` inside a derived table and names
that column in its outer select passes the value into the table's props, as every derived table does: such a column is the query's
own, like raw SQL (see what [secret columns](migrations.md#secret-columns) do not cover).

A column can also show a value the base query computes under a name: `withCount('profile_links', { as: 'links' })` gives
`links: column('links')`, typed as a number, sorted by in `ORDER BY` without a join. Its key is that name. It cannot be
searched or filtered by, since `WHERE` cannot see a value the query computes; both are compile errors. Hidden by `.visible(…)`, the
value is left out of the base query too, so it never reaches the SQL.

To search or filter by a value the query computes, or to use it as the key, select from the query as a derived table: its columns
are real ones, and a computed value that identifies a row can be the key (`key: 'rows.slot'`, say). A number column is searched
as its digits. The search, the filter and the sort then run on the computed value. A filter on a plain column of the inner table
can still use that table's index through the derived table, since the database reads through a derived table that only selects
and computes; a search or a filter on the computed value itself is evaluated for each row, unless an index spells exactly that
expression.

```ts title="modules/teams/tables/TeamsTable.ts"
import { can, type Authenticated } from '@marmeon/auth';
import { column, defineTable, filter, type TableContext } from '@marmeon/table';
import { TeamPolicy } from '../policies/TeamPolicy.ts';

export const TeamsTable = defineTable({
  name: 'teams',
  query: (db, _ctx: TableContext<Authenticated>) =>
    db.selectFrom(db.selectFrom('teams').selectAll().withCount('members', { as: 'size' }).as('rows')).selectAll(),
  key: 'rows.id',
  columns: {
    name: column('rows.name').sortable().searchable(),
    size: column('rows.size').sortable().searchable(),
  },
  filters: { size: filter.select('rows.size', ['1', '2', '3']) },
  authorize: can(TeamPolicy, 'viewAny'),
});
```

### Generating a table

`marmeon make:table Members --module=members` writes `modules/members/tables/MembersTable.ts` (`--table` names the table; it is the plural of the name by default): the base query typed with the module's `Database`, the key, an `id` column and `authorize: () => false`. Nobody sees the table until you replace that with `can(Policy, 'viewAny')`. It registers nothing; `endpoints()` of the table does, when you [attach it to its page](#the-controller-and-the-routes).

### The key

The key identifies a row, and it is what actions send. It is a column of a table of the query, never a value the query computes
under a name: `key: 'line'` for a `line` that the query selects is a compile error, although `column('line')` shows it. A
computed value that identifies a row becomes a key when the query selects from the query as a derived table, as in the
[`TeamsTable`](#columns) above. A number column goes by name, `key: 'users.id'`, and is read as an integer.
A text key says how to read it: `key: { column: 'users.uuid', type: 'uuid' }`, with the types `integer`, `bigint`, `string` and
`uuid`. A text key by name alone is a compile error. Every key from the browser is parsed by its type before any query. One that
does not parse is no row, so text never reaches an integer column. A key with a NUL character or half of a surrogate pair is a
422 before that, whatever the key's type. In the props, the key of a row is under its column's name:
`users.id` becomes `id`.

### Filters

Filters are an allowlist too:

| Filter | URL |
| --- | --- |
| `filter.select(column, options)` | `?filter[locale]=de`. Anything but one of `options` is a 400. |
| `filter.has(relation, options)` | `?filter[team]=3`. The rows that have a related row with that value, see [below](#filtering-by-a-relation). |
| `filter.dateRange(column)` | `?filter[joined]=2026-01-01..2026-03-31`, both days included. Either end may be empty. |

A filter takes `.visible(…)` like a column. A filter on the column of a hidden column is hidden with it, because the number of rows
it leaves would tell that column's values.

An option is a text, or `{ value, label }` when the browser should show another text than the value. `filter.select()` and
`filter.has()` send the values in the props (`filters[].options`) and the texts beside them (`filters[].labels`, the same length;
the value itself where no label was given). Only the value and the label are sent: whatever else an option object carries, such
as a spread row, stays on the server.

#### Filtering by a relation

`filter.has(relation, options)` keeps the rows of the base query that have a related row whose column is the value, like
[`whereHas()`](queries.md#filtering-by-relations): guests of a category, members of a team.

```ts
filters: {
  category: filter.has('category', [{ value: '1', label: 'Speakers' }, { value: '2', label: 'Press' }]),
  label: filter.has('profile_links', ['website', 'blog'], { column: 'label' }),
},
```

`relation` is a relation of the query's table, and `column` (default `id`) a column of the related table. Both are checked
against the schema: in the types (a relation the query's tables do not have, or a column the related table lacks, is a compile
error), and again when the table is first used (an error on its first request, whatever the URL carries). The column is
compared with its table's name, so it can never be a column of the outer row. A secret column of the related table is refused, as in a column of the table itself. Both come from the definition, never from the URL,
so the URL can only choose one of the `options`. The value is a bound parameter, and the filter is
one more `AND` on the base query, so it narrows what the query returns and never widens it. It reads no column of the table, so
the rule above does not apply to it, but `.visible(…)` does.

#### Options for each request

Options that differ per request, such as the categories of this event, are a function of the request's `resolve` and `ctx`:

```ts
filters: {
  category: filter.has('category', async (resolve, ctx: TableContext<Authenticated, { event: Row<'events'> }>) => {
    const categories = await resolve(CategoryRepository).query().where('event_id', '=', ctx.params.event.id).execute();
    return categories.map((category) => ({ value: String(category.id), label: category.name }));
  }),
},
```

The function runs once for a request, after the table's `authorize` and after the URL is parsed, and the URL then takes only a value
from its list: any other value is a **400** (`TableQueryError`) before the table is read, in a page, an export and "all matching"
alike. It does not say whether the value exists elsewhere. The function has to scope by the tenant like the base query does,
because a list of another tenant's values would make them valid choices. In the types, the URL value of such a filter is a
`string`, where a list in the definition makes it a union. Only the table checks a value against the options: a controller that
reads `ctx.query['filter[x]']` itself gets a value that was only checked for its shape, so it must not trust it.

### Sorting and pages

The order in force is the first of these:

1. the `?sort=` of the URL,
2. the [base query](#the-base-query)'s own `orderBy()`,
3. `defaultSort`, an alias with `-` in front for descending,
4. the first sortable column that everyone sees,
5. the key.

With neither a `defaultSort` nor a sortable column that everyone sees, there is no default sort and `ctx.query.sort` is
optional. `ctx.query.sort` still gives the default sort when the URL names none, so it does not tell whether the base query's order is in force.

The key breaks ties in the direction of the sort: rows with the same value come in ascending key order under `?sort=name` and in
descending key order under `?sort=-name`, so a page never repeats or skips a row. In the base query's own order, the key follows
the direction of its last item: after `orderBy('users.created_at', 'desc')`, rows with the same time come in descending key order.
A default sort by a column with `.visible(…)` is refused, as a compile error and when `defineTable()` runs, because it would
answer 400 to everyone who may not see the column.

A user who may not see one of the table's columns gets the base query's order only when each item of it is the key, a column they
see, or a plain column of a table the query reads directly (no derived table, no `with()`) that no hidden column's value is read
from, by that name in any table. Otherwise they get the default sort, or key order without one; to keep an order for them, give
the table a column for the value, visible to those who should get the order.

With `limit()`, `offset()`, `fetch()`, `distinctOn()`, `modifyEnd()` or `modifyFront()`, the order still chooses which rows the
query returns, for every user and under every sort. Do not choose rows by a column that some users may not see.

A cursor page and a file go on from the last row they read, so they need each item of the order as a value they can select and
compare. A column, and a value the query selects by its name (`withCount(…, { as })`, an aggregate or expression with `.as()`),
work. A selected value that the order names must be the same on every run, so it cannot hold `now()` or `random()`. Order by
the column behind it instead. These do not work:

- an expression or a collation written in `orderBy()` itself, such as raw SQL, a function, `case` or an aggregate,
- a [secret column](migrations.md#secret-columns),
- a JSON or binary column, and on MySQL a `float`, `bit`, `enum` or `set` column, also under an alias or through a derived table,
- on MySQL, a column read through `with()`,
- any order of a query with `distinct()` or a set operation,
- in a query with a join, the name of an `exportOnly()` column without its table: write `users.age`, not `age`. This one gives
  the default sort on the page too.

The table does not see a type through `with()` or of a computed value, so do not order by a computed `float` on MySQL, such as
`max()` of a `float` column. A cursor table with an order from the list sorts by the default sort on every path. An offset table
shows the page and "all matching" in the base query's order, and its file comes in the default sort. For `distinct()` or a set
operation, order a [derived table](#queries-the-table-cannot-narrow) over the query; select an expression or a collation under a
name and order by the name:

```ts
query: (db: Database<'members'>, ctx: TableContext<Authenticated>) =>
  db
    .selectFrom('users')
    .where('users.team_id', '=', ctx.user.team_id)
    .select((eb) => eb.fn('lower', ['users.name']).as('lower_name'))
    .orderBy('lower_name'),
```

In the base query's own order, choosing the default sort is a choice too, and the URL names it. `<Link query>` and
`useQueryState()` keep the default sort only when the URL already names it, so choose it with `table.sort()` or `sortUrl()`.

`pagination` pages by number with a total, by default. `perPage` lists the page sizes `?per_page=` allows, and the first one is the
default: `[25, 50, 100]` unless you say otherwise. `{ cursor: true }` pages by an encrypted cursor instead, for "load more", without
counting every row. The [pagination](pagination.md) page explains both.

### Who may see the table

`authorize` decides whether the user may see the table at all. It is asked on the page and in every endpoint. `can()` of
`@marmeon/auth` takes a policy and one of its abilities, here an ability `viewAny` that you add to the policy:

```ts
authorize: can(MemberPolicy, 'viewAny'),
```

Only `true` lets the user in. Any other value, a truthy one such as `1` or an object included, is a 403.

The table's endpoints hang on the page's route, so they carry the checks of that route: its middleware, the registrar's
`authorize`, and the `authorize` of the page controller's request. Each runs again for the endpoint's own request, so a check of
the user or of a bound record refuses on every endpoint, too. A check that reads `ctx.query` or the request's method sees the
endpoint's, not the page's, and a check inside the controller's `handle()` guards the page alone. The table's own
`authorize` is for what the table itself requires, on every page that shows it.

### More than one table on a page

`prefix: 'teams'` puts a prefix before the table's keys in the URL: `teams_sort`, `teams_filter[role]`. Spread both tables' query
schemas into the page's request:
`defineRequest({ query: r.query({ ...MembersTable.query.entries, ...TeamsTable.query.entries }) })`. Attach both to the page:
`.attach(MembersTable.endpoints()).attach(TeamsTable.endpoints())`.

The start refuses a page whose tables would share a key in the URL: two without a prefix, two with the same prefix, or a prefix that
makes a key of the other table (`per` gives `per_page`, which an unprefixed table already reads). Without that they would sort
and page together, or answer a 400 to a key the other does not know. It also refuses two tables of one name (their endpoints would
share `/_tables/<name>/…`) and the same table attached twice, naming the page and both tables. A table may sit on several pages.
The start cannot see the page's own request schema: its query fields need names other than the tables' keys.

## The controller and the routes

The page's controller validates the table's state as its query and resolves the table as a prop:

```ts title="modules/members/controllers/ListMembersController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller, defineRequest, type ContextOf } from '@marmeon/http';
import { DataTables } from '@marmeon/table';
import { MembersTable } from '../tables/MembersTable.ts';

export const ListMembersRequest = defineRequest({ query: MembersTable.query });

export class ListMembersController extends Controller {
  static request = ListMembersRequest;

  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  handle(ctx: ContextOf<typeof ListMembersRequest> & Authenticated) {
    return this.view('members/Index', { members: () => this.#tables.resolve(MembersTable, ctx) });
  }
}
```

The prop is a function, so a partial reload of another prop leaves the table out. The table's `endpoints()` hang its action, bulk and
export endpoints **on the page's route**, with `attach()`:

```ts title="modules/members/routes.ts"
import { authenticate, verified } from '@marmeon/auth';
import { throttle } from '@marmeon/cache';
import { defineRoutes, everyone } from '@marmeon/http';
import { ListMembersController } from './controllers/ListMembersController.ts';
import { MembersTable } from './tables/MembersTable.ts';

export default defineRoutes((Route) => {
  // Every verified user may see the members. The table's endpoints inherit this decision from the page's route.
  const members = Route.prefix('/members').middleware(authenticate()).middleware(verified()).authorize(everyone).name('members.');
  members.get('/', ListMembersController).name('index').attach(MembersTable.endpoints({ middleware: [throttle('members-table')] }));
});
```

| Route | Body | Answer |
| --- | --- | --- |
| `POST /members/_tables/members/actions/:tableAction` | `{ key }` | `{ done, skipped, missing, data? }` |
| `POST /members/_tables/members/bulk/:tableBulk` | `{ keys: [...] }` or `{ all: true, query }` | `{ done, skipped, missing, data? }` |
| `GET /members/_tables/members/export/:tableExport` | none: the table's state in the query | a CSV file |

The endpoints are ordinary routes under the page's path, with its middleware, its route bindings, its checks and the `authorize` of
its request, the session and CSRF protection for the posts. A guest or an unconfirmed account never reaches them. The `authorize`
of the page's request runs on them too, for [their own request](#who-may-see-the-table). A page whose route lacks what the base query
needs, such as `ctx.user` without `authenticate()`, is a compile error. The routes have no names, because the props carry their
URLs, and a table has routes only for the kinds it has: a table without an export has no export route, and a request to its export
URL is a 404 for every user, before the page's middleware and checks.

Every table is attached to the page that shows it, also one without actions and exports: `endpoints()` is how `resolve()` finds
the table's URLs, and a page that resolves a table nobody attached to it fails with an error that names the table and the page.
Throttle the endpoints: an export reads the whole filtered table, and [can have a limit of its own](#middleware-per-endpoint). The [rate limiting](rate-limiting.md) page shows the `members-table` limiter.

### Middleware per endpoint

The page's middleware covers the action, bulk and export endpoints alike. An export reads the whole filtered table, so it usually
wants a stricter limit than a row action. `endpoints()` takes `middleware` for all three kinds, and a list of middleware for each
kind of endpoint:

```ts title="modules/members/routes.ts"
members.get('/', ListMembersController).name('index').attach(
  MembersTable.endpoints({
    middleware: [throttle('members-table')],
    export: { middleware: [throttle('members-export')] },
    // bulk: { middleware: [...] }, action: { middleware: [...] }
  }),
);
```

```ts title="modules/members/MembersServiceProvider.ts"
app.container.make(RateLimiter).for('members-export', (ctx) => Limit.perMinute(10).by(String(ctx.user?.id ?? clientKey(ctx.ip))));
```

`middleware`, `export`, `bulk` and `action` are the options; a kind without one has the page's middleware and `middleware` alone.
The order is the page's middleware, then `middleware`, then the kind's, each in the order of its list, and then the endpoint's own
checks (`authorize`, visibility, the input) and the controller. Like any route middleware it runs before the route bindings and the
page's `authorize()`: `ctx.params` are still strings and the request is not yet authorized. It adds to the page's protection and
never replaces it: with `authenticate()` on the registrar a guest never reaches it, the table's own `authorize` and the CSRF
protection of the `web` group still apply, and the start still checks every attachment. Middleware that answers the request
or throws stops the endpoint; for an export, that is before the count, the first batch and the export recorder. The middleware
follows the kind of endpoint, not its path, so a workspace slug such as `export` changes nothing. Both throttles count: with the
two throttles above an export uses one request of `members-table` and one of `members-export`.

### One table on several pages

A table can be shown on more than one page. `attach()` its endpoints to each page:

```ts title="modules/members/routes.ts"
const readers = members.authorize(everyone);
const endpoints = () => MembersTable.endpoints({ middleware: [throttle('members-table')] });
readers.get('/', ListMembersController).name('index').attach(endpoints());
readers.get('/directory', ListMembersController).name('directory').attach(endpoints());
```

Each page links the endpoints attached to it: `/members` gets `/members/_tables/members/…`, `/members/directory` gets
`/members/directory/_tables/members/…`. Every page keeps its own middleware, `authorize` checks, route bindings and parameters, so
one page can be stricter than another, with an `authorize` in its request. Two pages under the same URLs (even with other parameter
names) stop the start with an error that names both paths. A page's own parameters fill the links.

## What the browser gets

`tables.resolve(MembersTable, ctx)` resolves to `TableProps<typeof MembersTable>`:

```ts
{
  name: 'members', key: 'id',
  columns: [{ name: 'name', label: null, sortable: true, searchable: true, sort: 'asc' }, …],
  rows: [{ id: 7, name: 'Ada', joined: '2026-01-10T09:00:00.000Z', can: { removeLinks: true } }, …],
  sort: { column: 'name', direction: 'asc' },
  search: { value: '' },
  filters: [{ name: 'locale', type: 'select', key: 'filter[locale]', options: ['en', 'de'], labels: ['en', 'de'], value: null }, …],
  page: { type: 'offset', page: 1, perPage: 10, perPageOptions: [10, 25, 50], total: 42, lastPage: 5, from: 1, to: 10 },
  query: { sort: 'sort', page: 'page', perPage: 'per_page', cursor: 'cursor', search: 'search' },
  state: { sort: '-joined', 'filter[locale]': 'de' },
  actions: [{ name: 'removeLinks', url: '/members/_tables/members/actions/removeLinks', confirm: true }],
  bulk: [{ name: 'removeLinks', url: '/members/_tables/members/bulk/removeLinks', confirm: true, max: 100 }],
  exports: [{ name: 'csv', format: 'csv', url: '/members/_tables/members/export/csv?sort=-joined&filter%5Blocale%5D=de', max: 10000 }],
}
```

- `columns` holds the visible columns, in the definition's order.
- Each row has the key and the visible columns, nothing else. `can` holds one boolean per row action, computed for the whole page
  with one policy call per ability, never a policy's reason.
- `search` is `null` when no visible column is searchable.
- `sort` and each column's `sort` are `null` in the base query's own order. `ownOrder: true` says that without `?sort=` the rows
  come in that order.
- `state` is the table's state in the URL, without defaults. With `ownOrder`, it keeps a chosen default sort, so a filter, a page,
  an export and "all matching" go on in that sort.
- Actions, bulk actions and exports the user may not use are not in the props at all.
- `filters` stays an array in the definition's order, and each entry carries the kind its definition gave it: the entry named
  `locale` is a `select` with `options`, the one named `joined` a `dateRange` without. Read one by name with `table.filter('locale')`
  (see [In the browser](#in-the-browser)).

**The kinds are open.** `filters[].type` (now `select`, `has` and `dateRange`), `page.type` (`offset` and `cursor`) and `exports[].format`
(`csv`) grow: a new kind is a minor release, never a breaking change. Code that branches on one of them needs a `default` branch
for a kind it does not know. `useTable` and `toTanStack` render a kind they do not know without throwing; `goTo()` and `next()` refuse a page kind they do not
page, as they refuse a page that does not exist.

The URLs carry the page's own route parameters: a table under `/teams/:team` links to `/teams/7/_tables/…`.

## The URL is strict

`MembersTable.query` is the table's state as a query schema: `sort`, `page` or `cursor`, `per_page`, `search` when a column is
searchable, and `filter[<name>]`, with the table's prefix. It is typed, so `ctx.query.sort` is `'name' | '-name' | 'joined' | …`.

Other query schemas [fall back per field](requests.md#how-a-query-is-parsed): a link with a broken value shows the default. A table
does not. Each of these is a **400**:

- a sort that is not offered, or a raw column name: `?sort=password`, `?sort=created_at` instead of `joined`,
- a filter that does not exist, `?filter[password]=x`, or a value its filter does not offer (for options computed per request: not in this request's list),
- a page size that is not in `perPage`, `?per_page=10000`, or a page that is no whole number,
- a repeated key, or a search longer than 100 characters,
- a search or a filter value with a NUL character (Postgres refuses it) or half of a surrogate pair (a lone `\ud83d`, say),
- sorting by a column the user cannot see, or a filter the user cannot see,
- a search when no column the user can see is searchable.

The search never looks into a column the user cannot see. It leaves such a column out without an error, so a search finds nothing
in a hidden column and tells nothing about it.

Nothing from the URL reaches `ORDER BY` or `WHERE` that the definition did not name. A sort or a filter is an alias that is looked
up, and only its column goes into the query.

## Actions

### Row actions

A row action is a class with `handle(row, ctx)` (`handle(row, ctx, input)` with [input](#an-action-with-input)), built per request through the container:

```ts title="modules/members/actions/RemoveMemberLinks.ts"
import { ProfileLinkRepository } from '#modules/user-profile';

export class RemoveMemberLinks {
  readonly #links: ProfileLinkRepository;

  constructor(links: ProfileLinkRepository) {
    this.#links = links;
  }

  async handle(member: { readonly id: number }) {
    return { removed: await this.#links.removeAllOf([member.id]) };
  }
}
```

`action(Handler)` puts it into the table. `.visible(Policy, 'ability')` offers it only to some users, asked once per request.
`.authorize(Policy, 'ability')` asks the policy **for each row**, with the row as the table hands it out. `.confirm()` makes the
browser ask first. The endpoint checks, in this order:

1. the table's `authorize`, else 403,
2. that the action exists, else 404, and is visible, else 403,
3. the body, and the action's [input](#an-action-with-input) against its schema, else 422 (a key with a NUL character or half of a surrogate pair is a 422 here too),
4. that the row is in the **base query**: another tenant's row, a deleted one or a made-up key is a 404,
5. the action's policy for that row, else 403.

Only then does `handle()` run. A policy that decides per row sees the key and the visible columns, by alias. One that needs more
looks the row up by its key, or the column becomes part of the table.

### Bulk actions

A bulk action is a class with `handle(rows, ctx)` (`handle(rows, ctx, input)` with [input](#an-action-with-input)). It acts on the chosen keys **∩ the base query ∩ the policy per row**. Keys that
are no rows of the table are left out and counted as `missing`, and rows the policy refuses as `skipped`. The handler gets only the
rest, and none of it runs when nothing is left.

"All matching" sends the table's state, `{ all: true, query }`, never a list of keys. The server parses it again, as strictly as
the URL, and refuses more rows than the action's `max`, 1000 by default, with a 422. It never acts on a list that was cut short.
Chosen keys are held to `max` as well. A `query` with more than 1,000 parameters is a 422 too. A chosen key with a NUL character or half of a surrogate pair refuses the whole request with a 422: it is neither left out nor counted as `missing`.

**A table's actions belong to the module that defines it.** `defineTable()` closes the set of `actions` and `bulk`; another module
cannot add one to a table it does not own. When a module above, one that imports `members`, should act on the rows of a table
below, the lower module owns the seam: an abstract class for what the action needs done, which its action calls. The module above
binds a class that extends it. The dependency keeps its direction, and the container resolves the abstract class by the same
rules as [your own stores](authentication.md#your-own-stores). The class stays unbound until the module above is loaded: without
that binding, running `invite` fails with K1 (`MemberNotices is abstract: bind …`), so the module above must be in the app.

```ts title="modules/members/MemberNotices.ts"
export abstract class MemberNotices {
  abstract invite(memberIds: readonly number[]): Promise<void>;
}
```

```ts title="modules/members/actions/InviteMembers.ts"
import { MemberNotices } from '../MemberNotices.ts';

export class InviteMembers {
  readonly #notices: MemberNotices;

  constructor(notices: MemberNotices) {
    this.#notices = notices;
  }

  async handle(members: readonly { readonly id: number }[]) {
    await this.#notices.invite(members.map((member) => member.id));
    return { invited: members.length };
  }
}
```

The module above binds its class in a provider, `container.singleton(MemberNotices, SendInvitations)`; the action is in the lower
module's table, `invite: bulk(InviteMembers).visible(MemberPolicy, 'moderate').authorize(MemberPolicy, 'invite')`.

### A capability of the path

A table below a tenant's route often asks one question of the tenant: may this user change many rows or take the list away? The
tenant is a bound route parameter, so the ability is a method of its policy that takes the tenant, `manageMembers(user, team)`.
The abilities of a table take a row or nothing:

- `.authorize(Policy, 'ability')` of an action or a bulk action is asked **for each row**, with the row.
- `.visible(Policy, 'ability')` and an export's `.authorize(Policy, 'ability')` are asked **once per request, without a resource**.
  An ability that needs the tenant is a compile error there.

For an ability about a bound parameter, give the table `can(Policy, 'ability', 'param')` as the check. It reads `ctx.params.param`,
asks the policy, and a denial (403 or 404) means hidden for a `.visible()` and refused for an `.authorize()`:

```ts title="modules/members/tables/TeamMembersTable.ts"
import { can, type Authenticated } from '@marmeon/auth';
import type { Row } from '@marmeon/database';
import { bulk, column, defineTable, exportCsv, type TableContext } from '@marmeon/table';
import { RemoveMembers } from '../actions/RemoveMembers.ts';
import { MemberPolicy } from '../policies/MemberPolicy.ts';
import { TeamPolicy } from '../policies/TeamPolicy.ts';

const mayManage = can(TeamPolicy, 'manageMembers', 'team');

export const TeamMembersTable = defineTable({
  name: 'team-members',
  query: (db, ctx: TableContext<Authenticated, { team: Row<'teams'> }>) => db.selectFrom('users').where('users.team_id', '=', ctx.params.team.id),
  key: 'users.id',
  columns: {
    name: column('users.name').sortable().searchable(),
    email: column('users.email').visible(mayManage).sortable(),
  },
  defaultSort: 'name',
  authorize: can(TeamPolicy, 'view', 'team'),
  bulk: { remove: bulk(RemoveMembers).visible(mayManage).authorize(MemberPolicy, 'remove').confirm() },
  export: { csv: exportCsv().authorize(mayManage) },
});
```

The page's route is open to every member of the team, because they read the list, so nothing else asks about the capability.
Leave the `.authorize()` off the export and whoever sees the table can download it. A function of your own works in `.visible()` and in the export's `.authorize()` too; it
must return exactly `true` there, and anything else, a `Response` included, counts as no. `can()` throws its denial, a function
of your own returns `false`.

### An action with input

An action that needs a value from the user, such as a status, a category or a reason, takes it with `.input()`. One action serves
every value, instead of one action per value:

```ts title="modules/members/tables/MembersTable.ts"
import { rules as r } from '@marmeon/validation';

export const MembersTable = defineTable({
  // …
  bulk: {
    setLocale: bulk(SetMembersLocale)
      .authorize(MemberPolicy, 'setLocale')
      .input(r.object({ locale: r.in(['en', 'de']) })),
  },
});
```

```ts title="modules/members/actions/SetMembersLocale.ts"
export class SetMembersLocale {
  // …
  async handle(members: readonly { readonly id: number }[], _ctx: unknown, input: { readonly locale: 'en' | 'de' }) {
    // `input` is the schema's output.
  }
}
```

`.input()` takes any [Standard Schema](validation.md), and works the same on `action()` and `bulk()`. The browser sends the values
along, `table.run('setLocale', row, { input })` or `table.runBulk('setLocale', { input })`. Both are typed from the schema: the
call needs `input` when the action has a schema and refuses it when it has none. "All matching" sends the input next to the
state. A form posted without JavaScript names its fields `input[locale]`.

The server validates the input after the table's `authorize`, the action's visibility and the shape of the body, and **before
any row is read**. A value the schema refuses is a 422 with the errors under `input.<field>` (`input.locale`), and the handler
does not run. An action without `.input()` that gets an `input` answers 422 as well (`This action takes no input.`), so a field
that does nothing is never mistaken for one that is checked. A handler's third parameter must fit the schema's output, which the
table's type check enforces, and a handler that takes an input needs a schema.

A value that has to belong to the request, such as a category of this event, is a rule that asks the database. Build the
schema per request with a function, whose `resolve` and `ctx` are the request's, like a [request's schema](validation.md#a-schema-built-per-request):

```ts
bulk(MoveToCategory)
  .authorize(EventPolicy, 'update')
  .input(() =>
    r.object({
      category: r.integer().exists(CategoryRepository, 'id', {
        where: (query, ctx: HttpContext<Authenticated, { event: Row<'events'> }>) => query.where('event_id', '=', ctx.params.event.id),
      }),
    }),
  ),
```

A category of another event is a 422, and nothing is written. An action can also tell values apart by the route's
`ctx.params.tableBulk` or `ctx.params.tableAction`, with one class or one branch per value.

### The answer

An action request, the kind `useTable()` sends, and an API client get JSON: `{ done, skipped, missing }`, and `data` with what the
handler returned. The answer is never cached. A form posted without JavaScript, or a page visit, goes back to the page with a 303.
A handler that returns a redirect, a JSON result or a `Response` that your code made answers for itself, as [responses](responses.md#other-results) says. A handler cannot return `conflict(…)`: the table
answers its counts, so a stale save would read as a success. The definition is a type error, and the request fails when the type is bypassed.
Throw, or answer with data that says what happened.

In the browser `data` has the type of what the action's handler returns, as JSON: a `Date` in it is a `string`, a promise is awaited.
`outcome.data.data` of `table.run('removeLinks', row)` is `{ removed: number } | undefined`, with no cast. A handler that returns nothing
gives no `data`. An app that cast the answer can delete the cast.
A handler that answers for itself is typed as what the browser gets: for `json({ … })` `outcome.data` is that body, as JSON and without
`done`, `skipped` or `missing`; for a `Response` it is `unknown`; a redirect arrives as `kind: 'redirect'` and has no data.

## Exports

`exportCsv()` downloads the visible columns (or the ones you choose), filtered and sorted as the URL says:

- **Its own `authorize`.** Without one, whoever sees the table may download what they see. For an ability that needs a resource
  of the path, such as the tenant, use `can(Policy, 'ability', 'param')`, see [A capability of the path](#a-capability-of-the-path).
- **The columns of the file.** By default the file has the columns of the page that are visible for its request, then the
  columns marked `.exportOnly()`, and a heading for every one. `.exportOnly()` is for a column the page does not want: it is not
  in the props, the rows or the row's type, and it is neither `.sortable()` nor `.searchable()` (a compile error, and a `TypeError`
  when the table is defined). `.label()` and `.visible()` work as for any column. `exportCsv().columns([…])` chooses the file's
  columns and their order from the table's `columns`, the page's and the export-only ones; a column it leaves out stays on the page
  only:

  ```ts
  columns: {
    name: column('users.name').sortable(),
    email: column('users.email').visible(MemberPolicy, 'viewEmails').sortable(),
    links: column('links'),
    host: column('hosts.email').label('Host').exportOnly(),
  },
  export: { csv: exportCsv().columns(['name', 'email', 'host']) },
  ```

  `.exportOnly()` decides the layout, not who may read the column: whoever may download the file gets it, so guard a sensitive one
  with `.visible()` or the export's `authorize`. The names are yours: the request cannot add a column or change the list. A name
  that is no column of the table is a compile error, and a `TypeError` when the table is defined. An empty list or a name twice
  type-checks and is a `TypeError` when `columns()` runs. Visibility still decides: a column the user may not see
  (`.visible()`) is missing from a file that names it, in the heading and in every row, and it is not selected. The sort of the
  request works on the page's columns whether or not the file holds the sort column; that column is read for the order and not
  written. A filter on a file-only column is hidden with it from whoever may not see the column, as for any column.
  An export whose named columns are all hidden from the user is refused (a 403, before the count and the record) and is
  left out of the props and of `tables.exports()`. A file whose columns depend on the request, not on the table, is a [file of your own](#a-csv-file-of-your-own).
- **A record.** `exportCsv().onExport(Recorder)` runs `handle(info, ctx)` of the class once the export is authorized, its URL checked
  and its rows counted within the limit, and before the first byte. `info` holds the `table`, the `export`, the number of `rows`
  that matched when the export started, its `columns` and the `state` (`sort`, `search`, `filters`; `sort` is `undefined` when
  the file comes in the base query's own order); `ctx` is the request's, with
  the user and the route parameters. A refused export (401, 403, 404, 400 or 422) never reaches it, and the client cannot skip it.
  If `handle` throws, no file is sent and the download fails with that error. The entry records an export that started: if its
  first query fails or the stream breaks, the entry stays though the file was not delivered in full. It runs in the handler: a row
  it writes joins a transaction around the handler, if there is one, and commits before the later batches. The recorder is built
  per request like an action. Writing a row in the database is an [audit trail](events.md#an-audit-trail); a log line is not.
- **A delimiter.** `exportCsv().delimiter(';')` separates the cells by a semicolon, `'\t'` by a tab (a comma by default), for a spreadsheet
  that opens a comma-separated file in one column. A function chooses per request: `.delimiter((ctx, resolve, translator) => (translator?.locale === 'de' ? ';' : ','))`
  gets the request's `ctx`, the resolver and the request's translator (`undefined` without `@marmeon/i18n`). Nothing else is a
  delimiter: a quote, a line break, a formula sign or a text of more than one character would break the quoting or the escape, so
  they are a `TypeError`, when the table is defined or, for an answer of a function, on the request before the count, the record and
  any byte: no file, no record. Every cell stays
  quoted and escaped. `readCsv()` finds all three by itself.
- **Headings.** The heading of a column is its `label(…)`, else its alias. A label function (see [Columns](#columns)) translates it
  for the request, and the CSV passes the translated text through the escape below like a cell: a translation that starts with `=`
  gets a `'` in front.
- **A limit.** `exportCsv().max(rows)`, 10000 by default. One count runs first, and an export over the limit is a 422 before a byte
  is sent, never a file cut short.
- **Batches.** Rows stream in batches of 500. The first batch runs in the handler, and the later ones after it has answered: in the
  request's context, for the log and the request id, and **outside** any transaction that was open around the handler. Each batch
  goes on after the last row written, by the table's order and then the key, never at an offset. A row deleted meanwhile moves no
  later row out of the file, and a row added meanwhile shows at most once. **Each batch runs the base query again**, wrapped as
  a subquery, with the order and the position. In key order (a table with no sortable column and no `orderBy()`
  beyond the key) a batch is a range of the key's index, so the time of a file grows with its rows. With a sort or an order of the
  base query, the position is a condition the database cannot use as an index range, so each batch reads every row before its
  position, whatever index exists, and the time of a file grows with the square of its rows. Keep a sorted export small with
  filters and the table's `max`, and export a large file from a table of its own in key order.
- **The name of the file.** By default the table's name and a day (`members-<day>.csv`, the UTC day of the app's `Clock`, so
  `app.freeze()` fixes it). `exportCsv().filename(…)` names the file after what it holds: a string, or a function that answers per
  request with the same arguments as `delimiter()`. Give the name without the extension; the day comes from `resolve(Clock)`:

  ```ts
  import type { Authenticated } from '@marmeon/auth';
  import { Clock } from '@marmeon/core';
  import type { Row } from '@marmeon/database';
  import type { TableContext } from '@marmeon/table';

  export: {
    csv: exportCsv()
      .authorize(GuestPolicy, 'export')
      // GET /events/:event/guests/_tables/guests/export/csv, where `:event` is bound to a row → "sommerfest-guests-2026-11-18.csv"
      .filename((ctx: TableContext<Authenticated, { event: Row<'events'> }>, resolve) => `${ctx.params.event.name}-guests-${new Date(resolve(Clock).now()).toISOString().slice(0, 10)}`),
  },
  ```

  The name may come from a record someone else named, so the framework cleans it before it is used: control characters and the
  characters that reorder text (such as U+202E) are removed, `/` and `\` become `-`, dots and spaces at the ends go, and at most
  100 characters stay. If nothing is left, the default name is used. Then `.csv` is appended (`invoice.exe` is sent as
  `invoice.exe.csv`) and the header is built with `contentDisposition()`: an ASCII form and the real name as `filename*` (UTF-8).
  Like the delimiter, the name is decided before the count and the record: a function that throws, or answers no string, sends no
  file and writes no entry.
- **Headers.** `Content-Disposition: attachment` with the name above, `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, and a byte order mark, so spreadsheets read umlauts right.
- **Formula injection** is escaped. A text cell that starts with `=`, `+`, `-`, `@`, a tab, a carriage return or a line feed, also
  after spaces or invisible characters such as a byte order mark or a zero-width space, or with a full-width `＝`, `＋`, `－` or `＠`, or a minus sign (U+2212),
  gets a `'` in front, before the spaces. Every field is quoted, with quotes doubled. Numbers stay numbers, and so does a decimal: `-5` and `-12.50` are no
  formula. Anything more than digits after the minus (`-2+3`, `-2E3`) is escaped.
- **Reading an export back.** A text that already starts with `'` before such a character gets one more `'`, so no two texts give the
  same cell. `unescapeCsvCell(cell)` from `@marmeon/table` removes exactly that one `'` and gives the text back as it was. It takes a cell as a CSV reader returns it:
  without the outer quotes, and with `""` already turned into `"`. `=x`, `'=x` and `''=x` are written as `'=x`, `''=x` and `'''=x`,
  and each one reads back as it was; every other text stays as it is. The result is plain text; never run it as a formula.

### A table only for its export

A page that only links a file, a report page or a dashboard, does not show the table. `tables.exports(table, ctx)` returns the
table's exports the user may download, as the entries of the `exports` prop (`name`, `format`, `url`, `max`), typed with the names of
the table's exports. It runs no query on the table's rows, not the base query and no count, and the URL carries the table's
default state (no sort, search or filter), because the page shows no table.

```ts title="modules/guests/controllers/ShowReportsController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Controller } from '@marmeon/http';
import { DataTables, type TableContext } from '@marmeon/table';
import { GuestsTable } from '../tables/GuestsTable.ts';

export class ShowReportsController extends Controller {
  readonly #tables: DataTables;

  constructor(tables: DataTables) {
    super();
    this.#tables = tables;
  }

  async handle(ctx: TableContext<Authenticated>) {
    return this.view('reports/Show', { exports: await this.#tables.exports(GuestsTable, ctx) });
  }
}
```

The table must be attached to the page's route (`.attach(GuestsTable.endpoints())`), as for `resolve()`. The list asks what the download
asks: the table's `authorize` (only an exact `true` counts) and the export's own authorization. A user who may not see the table gets `[]`, not a 403,
because the page is not the table's; an export the user may not use is left out. Middleware given to `endpoints()` runs only on the download, not when the page lists, so an access check belongs in `authorize`, where the list asks it too. The list is a convenience, not a permission: the endpoint checks everything again.

## A CSV file of your own

An import template, a report that is no table: `writeCsv(rows, options?)` from `@marmeon/table` writes the rows as the text of a CSV
file, with the quoting and the formula escape of an [export](#exports) — every cell quoted, lines ended by CRLF, a byte order mark
first so spreadsheets read umlauts right. Never write the quoting yourself: a cell that starts with `=`, `+`, `-` or `@` runs as a
formula in a spreadsheet unless it is escaped.

```ts
import { contentDisposition } from '@marmeon/http';
import { writeCsv } from '@marmeon/table';

return new Response(writeCsv([['name', 'email'], ['Ada Lovelace', 'ada@example.com']]), {
  headers: {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': contentDisposition('attachment', 'members-template.csv'),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  },
});
```

`rows` is any iterable of arrays of cells (text, numbers, booleans, dates, `null`). `{ delimiter: ';' }` or `'\t'` separates by a
semicolon or a tab, `{ bom: false }` leaves the byte order mark out; any other delimiter is a `TypeError`. `readCsv(bytes, { unescape: true })`
reads the file back and gives every text as it was, as long as every row is as wide as the header (a row of empty cells is skipped), the
file stays within the reader's limits (`maxBytes` 5 MB, `maxRows` 10000, `maxColumns` 100, `maxCellLength` 10000 characters) and no text holds a
NUL (the reader takes it for a binary file); see [Importing a CSV file](#importing-a-csv-file).

## Importing a CSV file

`readCsv(bytes, options?)` turns the bytes of a CSV file into text rows. It returns a `Result`: a file that breaks a limit, has a
row of another width than its header, or is no text is an `err` for the app to answer, never a throw.

```ts
import { readFile } from 'node:fs/promises';
import { readCsv } from '@marmeon/table';

const csv = readCsv(await readFile(path), { unescape: true });
if (!csv.ok) return this.redirect().back().withErrors({ file: [csv.error.message] });
const { headers, rows, lines, delimiter, encoding } = csv.value;
```

The bytes of an uploaded file come from [`await upload.bytes()`](storage.md#reading-an-upload) of a `TemporaryUpload`, which reads the
file without storing it. Check each row with `validate()` ([validation](validation.md#outside-a-request)), and answer the errors:

```ts
const csv = readCsv(await ctx.body.file.bytes(), { unescape: true });
if (!csv.ok) return this.redirect().back().withErrors({ file: [csv.error.message] });
for (const [index, row] of csv.value.rows.entries()) {
  const member = await validate(MemberRow, { name: row[0], email: row[1] }, { translator });
  if (!member.ok) problems.push({ line: csv.value.lines[index]!, errors: member.error.errors });
}
```

`lines[i]` is the line of the file where `rows[i]` starts, counted from 1: the line in a text editor, and the row number in a
spreadsheet as long as no cell holds a line break. The header, blank lines, skipped rows of empty cells and line breaks inside
quotes are counted, so an error names the line a person finds in the file. It is the same count as the `line` of a `CsvReadError`.

- **Encoding.** A byte order mark decides (UTF-8, UTF-16LE, UTF-16BE) and is removed; one that contradicts a named `encoding` is
  `not-text`. Without one, bytes that are valid UTF-8 are UTF-8, and anything else is read as `windows-1252`, the encoding of a
  German spreadsheet's "CSV" export.
- **Delimiter.** The one of `,` `;` and a tab with the most separators in the header, outside quotes (a quote opens only at the
  start of a cell). On a tie, the ones under which the first rows keep the header's width; if several do, the first of tab, `;` and `,`.
- **A format you know is better than a guess.** Detection is a convenience for files from anywhere. When you know where the file
  comes from, set `delimiter` and `encoding`, and check `headers` against the names you expect before you use a row.
- **Format.** RFC 4180 quotes, with `""` for a quote and line breaks inside a quoted cell. CRLF, LF and CR end a row. A row whose
  cells are all empty (a blank line, or the `;` rows a spreadsheet leaves at the end) is skipped. Every other row must be as
  wide as the header.
- **Limits.** `maxBytes` (5 MB), `maxRows` below the header (10000), `maxColumns` (100) and `maxCellLength` (10000 characters),
  each checked before the data grows. The file is decoded in memory, so keep `maxBytes` as low as the use needs.
- **Errors.** The `kind` is one of `too-large` (the file; `limit` in bytes), `cell-too-long` (`limit` in characters),
  `too-many-rows`, `too-many-columns`, `row-length` (`expected` and `actual`), `unclosed-quote` or `not-text` (a NUL byte, or
  bytes the encoding cannot decode). Each but `too-large` and `not-text` has the `line` it starts in: the physical line of the
  file, from 1, blank lines and line breaks inside quotes counted. Each has a `message` fit to show.
- **`unescape: true`** runs `unescapeCsvCell()` over the headers and every cell (see "Reading an export back" under
  [Exports](#exports)), so an exported file reads back exactly as it was written.
- **Values are only read.** Nothing in a cell is run or evaluated; `=HYPERLINK(…)` arrives as that text. The danger of a formula
  is in a file you write, which the export and `writeCsv()` escape. Validate each row like any other input before it reaches the database.

## The security model

Every endpoint starts again at the beginning. Nothing the browser sends is trusted, whatever the page showed:

| Attack | What stops it |
| --- | --- |
| A hidden column read anyway, in the props, the devtools' query log, a cursor or the CSV | Two measures: the **projection** selects only the visible columns and the key, so the column is not in the SQL, and the **props** pick only the visible columns by name, even when the base query selects more. |
| Sorting by a column you may not see: the order alone tells its values | The **allowlist**: a sort, a filter, a search or a page size the definition does not offer is a 400, never a fallback. Sorting or filtering by a hidden column is a 400 too, and the search never looks into one. The base query's `orderBy()` is also left out where it could rank a hidden column ([Sorting and pages](#sorting-and-pages)); a `limit()` or `distinctOn()` still chooses its rows by it. The rule goes by column names: keep an equal value in another column (a join on it) out of the order yourself. |
| Another tenant's rows | The **base query**: a row action looks its row up there, a bulk action intersects with it, an export reads from it. |
| A related row of another tenant chosen through a filter, its existence told by the count | `filter.has()` takes only the table's declared relation and column, binds the value, and accepts a value of the **options of this request** only (a 400 otherwise). The options function scopes like the base query. |
| An endpoint without the page's protection | `endpoints()` hangs on the **page's route**: its middleware, bindings, checks and the `authorize` of its request. A page without what the base query needs does not compile. |
| An action or export open to anyone who sees the table | On a page whose checks are all `everyone`, with no `authorize` in its request, nothing decides who may act on a row key sent in a body: `endpoints()` refuses to load a row action, bulk action or export without `.authorize()`. |
| A value the action does not expect: a status that is none, a category of another event | `.input()`: the schema validates the body's `input` **before any row is read**, with the request's `resolve` and `ctx`, so an `exists` can be limited to the request. An `input` for an action without a schema is a 422. |
| Keys of rows you may not touch, in a bulk action's body | **Keys ∩ base query ∩ policy per row**: what is left out is counted, never acted on. |
| "All matching" as a huge or forged list | The **state** is sent, never keys, and parsed again. More rows than `max` is a 422. |
| A cell a spreadsheet runs, such as `=HYPERLINK(…)` | **Escaping** of every text cell that starts like a formula. |
| An export as a denial of service | **`max`** before the first byte, an `authorize` of its own, and a `throttle()` on the table's routes. |
| A key of the wrong type, such as text for an integer column | **Key types**: every key is parsed by its type before any query, and one that does not parse is no row. A key sent as text with a NUL character or half of a surrogate pair is a 422 for the whole request, whatever the key's type. |

The [security](security.md#tables-and-exports) page puts the table's model next to the app's other defaults.

## In the browser

`useTable(props.members)` from `@marmeon/react/table` gives a component what the props allow, typed by them: only sortable columns
sort, only the table's filters filter, only its actions run. The markup is yours:

```tsx title="modules/members/views/Index.tsx"
import type { PageProps } from '@marmeon/http';
import { Pagination, useTranslation } from '@marmeon/react';
import { useTable } from '@marmeon/react/table';
import type { ListMembersController } from '../controllers/ListMembersController.ts';

export default function Index({ members }: PageProps<ListMembersController>) {
  const t = useTranslation('members');
  const table = useTable(members, {
    labels: { column: (name) => t(`column.${name}`), row: (row) => row.name, action: (_action, name) => t('remove_links_of', { name }) },
  });
  const csv = table.exports.find((entry) => entry.name === 'csv');

  return (
    <main>
      <p {...table.statusProps}>{table.status}</p>
      <table>
        <caption>{t('caption')}</caption>
        <thead>
          <tr>
            <th scope="col">
              <input {...table.pageCheckboxProps()} />
            </th>
            {table.columns.map((column) => (
              <th key={column.name} {...column.headerProps}>
                {column.sortLinkProps ? <a {...column.sortLinkProps}>{column.label}</a> : column.label}
              </th>
            ))}
            <th scope="col">{t('actions')}</th>
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row) => (
            <tr key={row.id}>
              <td>
                <input {...table.checkboxProps(row)} />
              </td>
              <th scope="row">{row.name}</th>
              <td>{row.email ?? ''}</td>
              <td>{row.joined}</td>
              <td>
                {table.can('removeLinks', row) && (
                  <button type="button" aria-label={table.actionLabel('removeLinks', row)} onClick={() => void table.run('removeLinks', row)}>
                    {t('remove_links')}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {table.page.type === 'offset' && <Pagination meta={table.page} />}
      <button type="button" onClick={() => void table.runBulk('removeLinks')}>
        {t('bulk_remove', { count: table.selectedCount })}
      </button>
      {csv && (
        <a href={table.exportUrl('csv')} download>
          {t('export')}
        </a>
      )}
    </main>
  );
}
```

The example assumes the e-mail column is visible. The web app's page renders each cell from `table.columns`, so a column the user
cannot see leaves no empty cell.

A filter renderer of your own branches on `type` and renders nothing for a kind it does not know, since a minor release may add one:

```tsx title="modules/members/views/FilterField.tsx"
import type { TableFilter } from '@marmeon/table';

function FilterField({ filter }: { filter: TableFilter }) {
  switch (filter.type) {
    case 'select':
      return <select name={filter.key} defaultValue={filter.value ?? ''}>{/* … */}</select>;
    case 'dateRange':
      return <input name={filter.key} defaultValue={filter.value ?? ''} />;
    default:
      return null;
  }
}
```

- **A filter by name.** `table.filter('locale')` returns the entry of that filter, with the fields of the kind its definition gave
  it, so `table.filter('locale')?.options` needs no check of `type`. It returns `undefined` for a filter the user may not use,
  since that filter is not in the props. A name the table does not have is a compile error. `table.filters` is still the whole
  array, each entry told apart by `name`, and `table.filter('locale', 'de')` with a value filters.
- **Sorting, filtering, searching and paging** are visits of the page's URL with the props' keys and the columns' aliases:
  `table.sort('joined')`, `table.filter('locale', 'de')`, `table.filterBy({ … })`, `table.setSearch('ada')`, `table.goTo(2)`,
  `table.perPage(25)` and `table.next()` for a cursor. Only the table's prop reloads, and the server parses the state again.
  Asking for something the props do not offer throws before a request goes out, with an error code from `[marmeon:C9]` to
  `[marmeon:C12]`. Sorting, filtering and paging add a history entry. The search waits 300 milliseconds after the last keystroke
  and replaces the current history entry instead of adding one. Back after a search therefore returns to the entry before it: an
  earlier sort, filter or page, or the page you came from when the search was the table's first change. Sort links are real
  links: without JavaScript, or opened in a new tab, they work. `table.page.type` is `offset` or `cursor`, so a page knows which
  pagination to render.
- **Page links.** `<Pagination meta={table.page} />` of `@marmeon/react` draws links to the pages of a table paged by number
  (`table.page.type === 'offset'`; a cursor table has no page numbers, use `table.next()`). Its links come from the page's parsed
  query, so they keep the table's sort, search, filters and page size. A table with a `prefix` keeps its page under a key of its
  own: pass it as `param`, `<Pagination meta={table.page} param={members.query.page} />`, with `members` the table's prop.
  The component renders nothing for a single page. [Pagination](pagination.md#links-to-the-pages) lists its other options.
- **The selection** lives with the history entry, in memory, never in `history.state` or the browser's storage. A new sort, filter
  or page starts with nothing selected, and Back brings the old selection back. Leaving the document, by signing out or after a new
  build, forgets it. `table.selectMatching()` selects every matching row, not only those on screen.
- **Actions** are [action requests](actions.md): `table.run(action, row)` and `table.runBulk(action)`, with `{ input }` for an action
  that has an [input](#an-action-with-input). Afterwards the table's prop
  reloads and **replaces** what the page had, also a merged table. A bulk action clears the selection. The action's code loads with
  the table's first run, in a chunk of its own. An action with `.confirm()` asks first, with `labels.confirm` or the run's
  `confirm` option.
- **`table.exportUrl('csv')`** is the download's URL with the table's current sort, search and filters. Use it in a link with
  `download`, not in a visit.

The web app's page works without JavaScript as well: sort links are links, the filters are a GET form, and the row and bulk actions
are plain forms that come back with a 303. The table's browser code is in the chunk of the page that imports `useTable()`, so an
app's first download carries none of it unless its first page shows a table.

A table component for another UI library builds on `TableController` and the helpers of `@marmeon/table/client` (`sortUrl`, `exportUrl`, `keyOf`, `tableStatus`), as `@marmeon/react/table` does.

### Accessible markup

`useTable()` hands out the attributes for markup that follows the WAI-ARIA Authoring Practices for sortable tables:

- A native `<table>` with a `<caption>` that names it. No `role="grid"` without real cell navigation by arrow keys.
- `aria-sort` **only** on the heading the table is sorted by, through `headerProps`. Never `none` on the others.
- The sort control is a link or a button **inside** the `<th>`, named after its column: `sortLinkProps` or `toggleSort()`.
- The cell that names the row is a `<th scope="row">`, so a screen reader says whose value a cell holds.
- The number of rows, with the sort and the page, goes into a live region: `statusProps` and `status`. What an action did goes into
  a second one, because the list's count often stays the same.
- Checkboxes and row buttons are named after their row. A button's name **starts with its visible text**, "Remove links: Ada
  Lovelace" for a button that says "Remove links", so a voice user can say what they see.
- Focus is never dropped. A control that cannot be used right now stays focusable, with `aria-disabled` and a click that does
  nothing, instead of `disabled`. A confirmation dialog gives focus back to the button that opened it.

### TanStack Table

An app that wants TanStack Table's column model, sizing or pinning keeps the server in charge with a bridge:

```tsx title="modules/members/views/Grid.tsx"
import type { PageProps } from '@marmeon/http';
import { useTable } from '@marmeon/react/table';
import { toTanStack } from '@marmeon/react/table-tanstack';
import { rowPaginationFeature, rowSelectionFeature, rowSortingFeature, tableFeatures, useTable as useTanStackTable } from '@tanstack/react-table';
import type { ListMembersController } from '../controllers/ListMembersController.ts';

const features = tableFeatures({ rowSortingFeature, rowPaginationFeature, rowSelectionFeature });

export default function Grid({ members }: PageProps<ListMembersController>) {
  const table = useTable(members);
  const tanstack = useTanStackTable(toTanStack(table, { features }));
  return <p>{tanstack.getRowModel().rows.length}</p>;
}
```

TanStack runs in manual mode: it sees one page and sorts nothing itself, and its sorting, paging and row selection go back through
`useTable()`. Install TanStack yourself with `pnpm add @tanstack/react-table@^9`. The bridge imports only its types, so TanStack
is in a bundle only where the app imports it. Define `features` at module scope, so it stays the same object between renders.

## Type checks

Mistakes in a definition are compile errors with readable messages:

```text
'emial' is not a column of the table's query — it has avatar_path, bio, created_at, email, …
'password' is a secret column — a table never reads it (its migration marked it .secret())
the key 'email' holds text — say how to read it: key: { column: 'email', type: 'string' } (or 'uuid', 'bigint')
'-email' is not a sortable column — it sorts by -name, name
'deactivat' is not an ability of this policy — it has deactivate, export, …
```

The same goes for a default sort by a hidden column, an action whose handler takes other rows than the table's or another input than its schema gives, a `.visible()`
ability that wants a row, and `attach(Table.endpoints())` on a page whose route lacks what the base query needs. A handler's `ctx` is not compared
with the base query's context, so type it as `TableContext<…>` like the query.

## Testing

A test runs an action the way the browser does, and downloads an export of any length:

```ts title="modules/members/members.test.ts"
import { UserRepository, type User } from '#modules/auth';
import { createTestApp } from '@marmeon/testing';
import { it } from 'vitest';
import application from '../../bootstrap/app.ts';

it('a member who is no administrator can neither sort by e-mail nor export', async () => {
  const app = await createTestApp(application, { database: 'refresh', seed: true });
  const [, alan] = (await app.make(UserRepository).query().selectAll().orderBy('id').execute()) as User[];

  await app.actingAs(alan!).navigating().get('/members?sort=password').assertStatus(400);
  await app.actingAs(alan!).navigating().get('/members?sort=email').assertStatus(400);
  await app.actingAs(alan!).get('/members/_tables/members/export/csv').assertForbidden();
});
```

`app.actingAs(user).acting().post(url, { json: { key } })` sends a row action as `useTable()` would. The [HTTP
tests](http-tests.md#making-requests) page covers requests in tests.
