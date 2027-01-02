# Query Builder

## Introduction

This experimental query builder reads and writes your app's tables, and names every column as a value.

> [!NOTE]
> The entry point `@marmeon/database/query` is experimental. It can change in any minor version, see
> [what is public API](releases.md#what-is-public-api).

A callback gets the columns of a table, and you call a method on the column you mean. The builder reads with `select()`,
`where()`, joins, groups, subqueries, [relations](#relations), `orderBy()`, `limit()` and `offset()`. It [writes](#writing)
with `insertInto()`, `update()` and `deleteFrom()`, and inserts or updates with [`onConflict()`](#insert-or-update). It puts the rows of
several queries together with [`union()`](#combining-queries), reads one by a [name](#naming-a-query), and reads a [tree](#trees).
[`sql`](#your-own-sql) writes a part it has no method for, or a whole statement.

A [repository](#in-a-repository) can use this builder too.

Everything this page does not show is written with [queries](queries.md#writing-queries), which stays the standard way.

```ts title="modules/notes/NoteDirectory.ts"
import { Database } from '@marmeon/database/query';

export class NoteDirectory {
  readonly #db: Database<'notes'>;

  constructor(db: Database<'notes'>) {
    this.#db = db;
  }

  latestOf(userId: number) {
    return this.#db
      .from('notes')
      .where((n) => n.user_id.eq(userId))
      .where((n) => n.deleted_at.isNull())
      .orderBy((n) => n.updated_at, 'desc')
      .orderBy((n) => n.id)
      .limit(10)
      .rows();
  }
}
```

The names and the types of the rows come from your [table types](queries.md#table-types).

## Getting the database

The import decides which `Database` a class gets. `Database` of `@marmeon/database` is [Kysely's builder](queries.md#writing-queries).
`Database` of `@marmeon/database/query` is this one. They are two tokens, so one class can ask for both:

```ts
import { Database } from '@marmeon/database';
import { Database as QueryDatabase } from '@marmeon/database/query';
```

`Database<'notes'>` reads the tables of the `notes` module and the tables other modules expose, and writes only its own. A secret column of an exposed
table cannot be read there. It sends no [whole statement](#whole-statements) either. This is a boundary of types, like the
[module boundaries](queries.md#module-boundaries) of the other builder. The object and the connection are the same as those of `Database`.

Both use the default connection. A statement joins an open [transaction](transactions.md#transactions-you-control-yourself),
so you do not pass a handle around.

`databaseOf()` gives you this builder elsewhere:

| Call | Reads and writes |
| --- | --- |
| `databaseOf(connections, 'reporting')` | the connection of that name |
| `databaseOf(trx)` | inside the transaction of that handle |
| `databaseOf(this.db)` | on the connection a class holds already, such as a repository of `@marmeon/database` |

```ts
import { Connections, databaseOf } from '@marmeon/database/query';

export function salesOf(connections: Connections) {
  return databaseOf<{ sales: { id: number; total: string } }>(connections, 'reporting').from('sales').rows();
}
```

`databaseOf(connections)` without a name, or with `undefined`, uses the `default` connection.

`databaseOf()` refuses these when you call it:

- a connection name that is not configured;
- a name that is no text;
- a name next to a handle, which is on one connection already;
- a handle without Marmeon's plugins, such as `infrastructure()` or `withoutPlugins()`;
- a handle with another plugin, such as `withSchema()` or the `db` of a `schema.data()` step;
- anything that is no `Connections`, connection or transaction.

A query on the handle of a finished `connections.transaction()` throws `TransactionFinishedError` and sends nothing.

A query built from `Database` can stand in a query of any transaction and runs inside it. One built with
`databaseOf(trx)` can only stand in a statement that runs in the same transaction. Anywhere else it is refused with a `TypeError`.

## Reading

`from()` takes a table name. `rows()` returns every row, `first()` returns the first one or `undefined`. Without `select()` a
row holds every column you can read, so it holds no secret column. `Row<'notes'>` of `@marmeon/database/query` is the type of
such a row.

```ts
const titles = await db
  .from('notes')
  .where((n) => n.user_id.eq(userId))
  .select((n) => ({ id: n.id, title: n.title }))
  .rows();
```

`select()` takes an object. Its keys are the names of the row. A value that is `undefined` leaves its column out, such as
`{ body: withBody ? n.body : undefined }`. The type of the row then has an optional key.

`all(n)` stands for every column of a table you can read, so you can add to them. A key you write after it takes the place of a
column of that name, and one that holds `undefined` there removes the column. To hide columns, use `except`: it refuses a name the
table does not have.

```ts
import { all, coalesce } from '@marmeon/database/query';

const rows = await db
  .from('notes')
  .select((n) => ({ ...all(n, { except: ['updated_at'] }), body: coalesce(n.body, '') }))
  .rows();
```

Only `except` and `undefined` leave a column out. Taking a key off the object or filtering its entries does not: the query reads
the column all the same. The types refuse most such selections, which is a help and no guarantee. A key written before `all()`
that names a column it gives is refused when the query runs, because an object keeps the first place of a key.

`all()` takes the columns of a table, and of a [named query](#naming-a-query). Of a query that is [read like a table](#subqueries), name each
column.

A query sends nothing until you call `rows()`, `first()`, `firstOrThrow()` or [`stream()`](#streaming), or give it to
[`paginate()` or `cursorPaginate()`](#pages). Awaiting a query itself is a compile error, and a `TypeError` when it runs.

`firstOrThrow()` is for a query that always finds a row. Without one it throws a plain `Error`, which answers a request with 500.
Use `first()` when a row can be missing.

`from()` and the joins add no filter. A table with `softDeletes()` also returns its deleted rows, so add the condition yourself.
A [relation](#relations) and `query()` of a [repository](#in-a-repository) leave them out.

```ts
const live = db.from('notes').where((n) => n.deleted_at.isNull());
```

On a connection Marmeon manages, a table your migrations did not create with `schema.create()` is refused, also one made with
raw SQL. Read it with [`withTables` of the other builder](queries.md#module-boundaries). A connection with `managed: false`
reads its tables from the database.

A method may return the query itself, without an annotation. A function or a method that is generic over the table cannot, in a
project that emits declarations: write its queries in the class that names the table. The types need `strict` in your
`tsconfig.json`. A helper that takes any finished query is typed by `SelectQuery<Row>`, where `Row` is the type of a row:

```ts
import type { SelectQuery } from '@marmeon/database/query';

export const firstTwo = <R>(query: SelectQuery<R>) => query.limit(2).rows();
```

A helper that adds a condition to a query over one table names the table. Write `DB` as a type that has it, because a `DB` of
`any` takes no table with a [secret column](#secret-columns):

```ts
import type { Tables } from '@marmeon/database';
import type { TableSelectQuery } from '@marmeon/database/query';

export const notDeleted = <DB extends Pick<Tables, 'users'>, R, S>(query: TableSelectQuery<DB, 'users', R, S>) =>
  query.where((u) => u.deleted_at.isNull());
```

In such a function the compiler does not know the type of a column, so it can refuse a value that fits, such as
`u.name.eq('x')`. For a column that is never NULL, name its type:
`const id: Expr<number> = u.id; return id.eq(1)` takes `1` and refuses `'x'`.

## Conditions

A column has `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `notIn`, `isNull` and `isNotNull`. A text column also has `contains`.
A time also compares with a `Date`. A JSON column takes `isNull` and `isNotNull` only.

Every `where()` adds to the ones before it, so all conditions hold. Chain the calls:

```ts
db.from('notes')
  .where((n) => n.user_id.eq(userId))
  .where((n) => n.pinned.eq(true));
```

> [!WARNING]
> `where((n) => n.user_id.eq(userId) && n.pinned.eq(true))` keeps only the last condition. JavaScript's `&&` returns its right
> side, so the check on `user_id` is gone and the query reads the notes of everyone.

`and()`, `or()` and `not()` combine conditions inside one call. Each takes conditions, and `and()` and `or()` at least one:

```ts
import { and, or } from '@marmeon/database/query';

db.from('notes')
  .where((n) => n.user_id.eq(userId))
  .where((n) => or(n.pinned.eq(true), and(n.title.contains(term), n.body.isNotNull())));
```

A comparison with NULL is NULL, not false. `not()` of it is NULL too, so a row with NULL in the column matches neither.

`null` is not a value you compare with: use `isNull()`. A value that does not fit the column, such as text for a number, is
refused before the query is sent. A column of a type the builder does not know, such as a Postgres enum, an interval or a
SQLite `time`, can be selected, but not compared or sorted.

Use only the columns your callback gets. A column you keep from another query's callback compiles, and is refused when the query runs.

A helper can take a column and return a condition. `Expr<number>` is a column or value of that type, and `Condition` is what
`where()` takes:

```ts
import type { Condition, Expr } from '@marmeon/database/query';

export const ownedBy = (owner: Expr<number>, userId: number): Condition => owner.eq(userId);
```

```ts
db.from('notes').where((n) => ownedBy(n.user_id, userId));
```

A helper that compares a time takes `Expr<string | null, Date>`, which fits a time column with and without NULL.

`contains(text)` finds the text anywhere in the value, in any letter case for letters with one lower case. Accents count. An
empty text adds no condition. It takes at most 64 different letters outside ASCII that have a capital.

## Optional conditions

`whereIf(value, condition)` adds the condition unless the value is `undefined` or `null`, and hands the value to it. `false`,
`0` and `''` add it.

```ts
db.from('notes')
  .where((n) => n.user_id.eq(userId))
  .whereIf(term, (n, value) => n.title.contains(value))
  .whereIf(pinnedOnly || undefined, (n) => n.pinned.eq(true));
```

> [!WARNING]
> A condition that limits what someone may see belongs in `where()`, which refuses `undefined` and `null`. `whereIf()` would
> leave the condition out and return everyone's rows.

For a switch, pass `flag || undefined`. The types refuse a value that can be `false` when the condition takes no second
parameter, because `false` would add the condition too. They cannot see whether your condition uses that parameter.

`whereIf(flag && value, …)` hands `false` to the condition when the flag is off. A text column refuses that when you compile. A
boolean column takes it and filters by `false`. Write `flag ? value : undefined`.

## Joins

Name each table with an alias, then join the others. `select()` is required:

```ts
const rows = await db
  .from({ n: 'notes' })
  .innerJoin({ u: 'users' }, ({ n, u }) => u.id.eq(n.user_id))
  .select(({ n, u }) => ({ title: n.title, author: u.name }))
  .rows();
```

`innerJoin`, `leftJoin`, `rightJoin` and `fullJoin` take one alias for one table, or for [one query](#subqueries), and a condition for `on`. An alias is used once,
in any letter case. The columns of a table that a join can leave out are nullable in the type. MySQL has no full join, so
`fullJoin` is refused there when the query runs.

## Groups and counts

The callback of `select()` gets a second argument with `count`, `sum`, `min` and `max`. Without a group they compute one row
from all rows the query finds:

```ts
const { total, last } = await db
  .from('notes')
  .where((n) => n.user_id.eq(userId))
  .select((n, fn) => ({ total: fn.count(), last: fn.max(n.updated_at) }))
  .firstOrThrow();
```

`groupBy()` gives one row for each group, and `having()` chooses among the groups. Both need tables with an alias. They and
`orderBy()` take the same second argument there:

```ts
const busy = await db
  .from({ n: 'notes' })
  .innerJoin({ u: 'users' }, ({ n, u }) => u.id.eq(n.user_id))
  .groupBy(({ u }) => [u.id, u.name])
  .having((_, fn) => fn.count().gt(10))
  .orderBy((_, fn) => fn.count(), 'desc')
  .orderBy(({ u }) => u.id)
  .select(({ u }, fn) => ({ name: u.name, notes: fn.count() }))
  .rows();
```

- `fn.count()` counts rows. `fn.count(n.title)` counts the rows where the column is not NULL. After a `leftJoin`, count the id of
  the joined table: `fn.count()` would count 1 for a row the join found nothing for.
- `sum`, `min` and `max` skip NULL. Without a row to compute from they give `null`.
- Without `groupBy()`, a `having()` or `orderBy()` with an aggregate needs an aggregate in `select()` too, or the query is
  refused when it runs. `sql` in `select()` counts as an aggregate there, because nobody reads it, and then the database judges.
- A sum of whole numbers is a number. One that is too large for a JavaScript number throws a `RangeError`. A sum of decimals is
  text, as a decimal column is. SQLite adds decimals as floating point numbers, so a sum with more than 15 digits throws a
  `RangeError` there. In a column of a [whole](#combining-queries) that holds a sum, every value is counted like the sum, so a
  large value of another query throws too.
- `min` and `max` take numbers, text, times and dates, and `sum` takes numbers and decimals, not times. The types cannot tell a
  UUID or a decimal from text, so a wrong one is refused when the query runs.

In a query with a group or an aggregate, name every other column of `select()`, `having()` and `orderBy()` in `groupBy()`. A query
that does not is refused when it runs, because a group has many values of that column.

`groupBy()` takes a column, a list of columns, or something computed from columns alone. To group by something with a value in it,
select it in a query of its own and [read that like a table](#subqueries).

`distinct()` gives each row once. Such a query is sorted only by what it selects: `orderBy()` names a selected column, or a selected
expression without a value or a query in it. A sorted one also refuses two names that a database takes for one, such as `id` and
`ID`.

```ts
const titles = await db
  .from('notes')
  .select((n) => ({ title: n.title }))
  .distinct()
  .orderBy((n) => n.title)
  .rows();
```

`coalesce(value, fallback)` gives the value, or the fallback where it is NULL. The fallback is a value or an expression of the same
type. MySQL keeps 65 digits of a decimal, so a fallback or a [`constant()`](#combining-queries) with too many digits before the point
is refused there with a `TypeError`. For a decimal column with digits after the point, SQLite takes at most 15 digits, also of a
whole number, and refuses more with a `TypeError`:

```ts
import { coalesce } from '@marmeon/database/query';

const rows = await db
  .from('notes')
  .select((n) => ({ id: n.id, body: coalesce(n.body, '') }))
  .rows();
```

## Subqueries

A query without `rows()` can be a part of another one. It names the columns around it through the callback it stands in:

```ts
import { exists, not } from '@marmeon/database/query';

const withoutNotes = await db
  .from({ u: 'users' })
  .where(({ u }) =>
    not(
      exists(
        db
          .from({ n: 'notes' })
          .where(({ n }) => n.user_id.eq(u.id))
          .select(({ n }) => ({ id: n.id })),
      ),
    ),
  )
  .select(({ u }) => ({ name: u.name }))
  .rows();
```

| Call | Takes | Gives |
| --- | --- | --- |
| `exists(query)` | a query with a `select()`, or a `from('table')` without an alias | whether it finds a row |
| `n.user_id.in(query)` | a query of one column | whether the value is among them |
| `query.asValue()` | a query of one column and at most one row | that value, or `null` |
| `from({ s: query })`, `leftJoin({ s: query }, …)` | a query with a `select()`, or a `from('table')` without an alias | its columns, as `s.name` |

`asValue()` takes a query that cannot find a second row: an aggregate without `groupBy()`, or `limit(1)`. Another one is refused.
`in()` and `asValue()` also take a `from('table')` without an alias and without `select()`, if the table has one column that can be read.

```ts
const rows = await db
  .from({ u: 'users' })
  .select(({ u }) => ({
    name: u.name,
    latest: db
      .from({ n: 'notes' })
      .where(({ n }) => n.user_id.eq(u.id))
      .orderBy(({ n }) => n.id, 'desc')
      .select(({ n }) => ({ title: n.title }))
      .limit(1)
      .asValue(),
  }))
  .rows();
```

A query in `from()` or a join is read like a table. It sees none of the tables beside it:

```ts
const perUser = db
  .from({ n: 'notes' })
  .groupBy(({ n }) => n.user_id)
  .select(({ n }, fn) => ({ user_id: n.user_id, notes: fn.count() }));

const rows = await db
  .from({ u: 'users' })
  .leftJoin({ s: perUser }, ({ u, s }) => s.user_id.eq(u.id))
  .select(({ u, s }) => ({ name: u.name, notes: coalesce(s.notes, 0) }))
  .rows();
```

- `notIn()` takes no query. Beside a query that finds one NULL it would match no row, so write `not(exists(…))`.
- An alias inside a query differs from the aliases around it, in any letter case.
- A column that may be absent, such as `withBody ? n.body : undefined`, is no column of the query that reads it, and
  `asValue()` takes no query that selects only such a column.
- The parts are built on the same connection as the whole. A query of another connection is refused.

## Combining queries

`unionAll()` adds the rows of another query. The callback gets the same database and gives a query that selects the same names:

```ts
import { constant } from '@marmeon/database/query';

const feed = await db
  .from('notes')
  .where((n) => n.user_id.eq(userId))
  .select((n) => ({ id: n.id, kind: constant('note'), title: n.title, at: n.created_at }))
  .unionAll((db) =>
    db
      .from('drafts')
      .where((d) => d.user_id.eq(userId))
      .select((d) => ({ id: d.id, kind: constant('draft'), title: d.title, at: d.created_at })),
  )
  .orderBy((row) => row.at, 'desc')
  .orderBy((row) => row.kind)
  .orderBy((row) => row.id)
  .limit(20)
  .rows();
```

| Call | Gives |
| --- | --- |
| `unionAll(…)` | the rows of both, all of them |
| `union(…)` | the rows of both, each once |
| `intersect(…)` | the rows that are in both, each once |
| `except(…)` | the rows of this query that the other one does not have, each once |

`constant()` selects a value of yours: text, a number, `true`, `false`, a `Date` or `null`. Its type is the value itself, so `kind` above is
`'note' | 'draft'`. Beside a column of any text, the type of `constant('note')` is `string`. A `Date` reads as a string, like a time column.
Write `constant(null)` where one query has no such column.

- `constant()` throws a `TypeError` for NaN, an infinity, a `bigint`, an invalid `Date` and a year outside 1 to 9999. It also refuses text
  with NUL or half a surrogate pair.
- What `constant(null)` gives, or `constant()` of a value that may be `null`, you can only select and test with `isNull()`.

- Columns are put together by their name, whatever their order. A name that only one query selects is refused.
- `db.from()` in any query of the chain adds no filter and gives soft-deleted rows too. Write `deleted_at.isNull()` into each query that
  needs it. `this.query()` of [a repository](#in-a-repository) leaves them out, for its own query only.
- The calls run from left to right on every database: `a.union(b).intersect(c)` is what `a` and `b` give, as far as `c` has it too. For
  another order, combine inside the callback: `a.union((db) => b.intersect((db) => c))`.
- `orderBy()`, `limit()` and `offset()` after the call are those of the whole, and before it those of the one query. An order without a
  `limit()` or an `offset()` would be lost there and is refused.
- Without `orderBy()` the rows come in no order, also after `unionAll()`.
- The whole has no `where()`, `whereIf()`, `select()` or joins. Put them into each query. To use `groupBy()` or `distinct()`, read the whole
  with `db.from({ r: query })`. The rows of a whole cannot be locked. A query that you put together only sometimes is read the same way,
  `db.from({ r: rows })`, and sorted there.
- NULL equals NULL in `union()`, `intersect()` and `except()`.
- [Another query](#subqueries) can read the whole, for instance to filter, join or count its rows.
  [`paginate()` and `cursorPaginate()`](#pages) take it too. A `limit()` of one of its queries stays, and a page counts what it leaves.
- One chain takes 500 queries. More are refused with a `TypeError` on every database, because SQLite takes no more.
- A [lock](#locking-rows) is refused, on the whole and in each of its queries.

### Which columns fit together

A database makes one column out of two, and some change values on the way or refuse. So the queries have to give the same kind of value
under a name. The rest is refused with a `TypeError` before the query is sent, such as a number beside text, or a column of text beside a
UUID:

- Whole numbers and floating-point numbers together are floating-point numbers. A whole number beyond 2^53 is rounded then.
- Decimals with different digits after the point get the most of them: `1.5` beside `1.25` is `1.50`.
- A `constant()` is taken as what the column holds. A text beside a decimal, a time or a UUID takes the form of that column. One that is none
  is refused, and on SQLite a decimal with more than 15 digits.
- What [`sql`](#your-own-sql) gives goes beside text, as text, beside `constant(null)`, and beside what other `sql` gives, as the database
  takes it. Beside anything else it is refused, because nobody knows its type and some databases change the other values to fit it.
- A column that is `constant(null)` in the first two queries cannot take `sql` or a type the builder does not know from a later one. Begin
  with a query that has the column.
- JSON goes beside JSON and `constant(null)` only.
- The rows of a [relation](#relations) and a column that may be absent are no columns here.
- `union()`, `intersect()` and `except()` compare every column, so they take no JSON and no column whose type the builder does not know.
  In a chain this goes for all queries up to the last such call. `unionAll()` takes them.

They also take no [secret column](#secret-columns). After `unionAll()` a column is secret as soon as one of its queries gives a secret under
the name.

## Naming a query

`cte()` gives a query a name. Every query that starts on what it returns can read it like a table, as often as it needs:

```ts
const busiest = await db
  .cte('counted', (db) =>
    db
      .from({ n: 'notes' })
      .groupBy(({ n }) => n.user_id)
      .select(({ n }, fn) => ({ user_id: n.user_id, notes: fn.count() })),
  )
  .cte('most', (db) => db.from({ c: 'counted' }).select(({ c }, fn) => ({ notes: fn.max(c.notes) })))
  .from({ u: 'users' })
  .innerJoin({ c: 'counted' }, ({ u, c }) => c.user_id.eq(u.id))
  .innerJoin({ m: 'most' }, ({ c, m }) => m.notes.eq(c.notes))
  .orderBy(({ u }) => u.id)
  .select(({ u, c }) => ({ name: u.name, notes: c.notes }))
  .rows();
```

What the query selects are the columns of the name. A time stays a time, and a column that can be NULL stays one. Without `select()`, a
query over one table gives every column that is not secret.

- `cte()` returns a place to start queries, with `from()`, `cte()` and `recursiveCte()`. Keep it in a variable and start several queries on
  it, also parts of others: `n.user_id.in(named.from('counted').select(…))`. It does not write, and has no `rows()` for a whole statement.
- A named query sees the ones before it, not itself and not a later one. It sees no source around it, even where the query that reads
  it stands inside another one. Compare with the row outside where you read the name.
- The name follows the rules for an alias. The name of an earlier query is refused, in any letter case. The name of a table your `Database`
  sees is a compile error, in the same letter case. At run time the name of a table is not refused: the named query wins for the queries that
  start there, and the table stays readable from the database itself.
- `all()` takes what a named query gives. [Relations](#relations) are those of a table, so load them inside the named query or join the table.
- A [lock](#locking-rows) is refused, over a named query and in it.
- An order in a named query decides only which rows its `limit()` leaves. Order the query that reads it.
- `db.from()` in a named query gives soft-deleted rows too. `this.query()` of [a repository](#in-a-repository) leaves them out.
- Every named query is checked, also one that nobody reads. One query sees at most 100 of them. MySQL nests fewer: about 30, where each
  reads the one before it. The compiler stops at about 17 in a chain without `select()`, so give a long chain a `select()` in each.

The database decides whether it computes a named query once or for each query that reads it. A `sql` in it that gives another value each time,
such as a random number, can differ between two readers.

## Trees

`recursiveCte()` reads rows that lead to other rows, such as folders in folders. `start` gives the first rows. `next` reads them by the name
and gives the rows below them, then the rows below those, until a step finds none:

```ts
const inside = await db
  .recursiveCte('tree', {
    start: (db) =>
      db
        .from('folders')
        .where((f) => f.id.eq(folderId))
        .select((f) => ({ id: f.id, parent_id: f.parent_id, name: f.name })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ f: 'folders' }, ({ t, f }) => f.parent_id.eq(t.id))
        .select(({ f }) => ({ id: f.id, parent_id: f.parent_id, name: f.name })),
  })
  .from('tree')
  .orderBy((t) => t.name)
  .orderBy((t) => t.id)
  .rows();
```

For the way up, join the other way round: `f.id.eq(t.parent_id)`. The rows come in no order without `orderBy()`.

Each row is there once, and a row that is already there leads nowhere again. So the query ends, also where the data goes round in a circle. For this
to hold, `next` only hands on columns, `constant()` and `coalesce()` of them. A value it computes would be a new one in every step. A column
that a joined subquery or named query computes is refused too. The `depth` of another tree may be handed on.

Such a value takes `maxDepth`: the rows of `start` have the depth 0, and rows deeper than `maxDepth` are left out without an error. It is a whole number
from 1 to 1000000, and adds the column `depth`:

```ts
import { sql } from '@marmeon/database/query';

const paths = await db
  .recursiveCte('tree', {
    start: (db) =>
      db
        .from('folders')
        .where((f) => f.parent_id.isNull())
        .select((f) => ({ id: f.id, path: f.name })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ f: 'folders' }, ({ t, f }) => f.parent_id.eq(t.id))
        .select(({ t, f }) => ({ id: f.id, path: sql<string>`concat(${t.path}, ' / ', ${f.name})` })),
    maxDepth: 20,
  })
  .from('tree')
  .orderBy((t) => t.path)
  .rows(); // { id: number; path: string; depth: number }[]
```

> [!WARNING]
> With `maxDepth`, a row is another one at each depth, so data with a circle gives its rows again until `maxDepth`. Where a selected value tells
> the paths apart, such as a path, and a row has several parents, the number of rows can double with every step. Keep `maxDepth` near the depth
> you expect, and stop a long query with a [signal](#stopping-a-query).

To delete a tree, look for its keys: `db.deleteFrom('folders').where((f) => f.id.in(tree.from('tree').select((t) => ({ id: t.id }))))`, where
`tree` is what `recursiveCte()` returned. A condition on `depth` is never a filter by itself there, because the rows of `start` have the depth 0.

On MySQL, this delete fails where a foreign key of the table to itself has neither `cascadeOnDelete()` nor `nullOnDelete()`, because MySQL
checks the key row by row. With `cascadeOnDelete()`, delete the root alone. MySQL cascades a chain of at most 15 rows. For a longer one, and
without either, take `maxDepth` and delete the rows of the deepest `depth` first, one depth at a time. [Which rows](#which-rows) says more about
deletes on MySQL.

`next` is one query that reads the name once, in its `from()` or in a join:

- The join is one that always has the row: `innerJoin()`, or `leftJoin()` with the other table on its right. A query inside `next` cannot read
  the name.
- It joins with `innerJoin()` and `leftJoin()` only. `rightJoin()` and `fullJoin()` are refused, because not every database takes them in a
  recursion.
- It has no `distinct()`, `groupBy()`, `having()`, aggregate, `orderBy()`, `limit()`, `offset()` or lock, and no `union()` or sibling. Those
  would be the ones of a single step. Write them into the query that reads the tree. `start` takes all but a lock. A lock is refused over a
  tree too, so lock the rows with a query of their own, by their keys.
- It selects the names of `start`, with the same kinds of values. The compiler refuses a column that can be NULL in `next` and
  never is in `start`. Where `start` has `constant(null)`, the column holds what `next` gives. Beside `sql` in `next`, write
  ``sql`cast(null as …)` `` in `start` instead.
- Write `start` before `next`: the compiler reads the columns from it.
- JSON, bytes, the rows of a [relation](#relations) and columns of a type the builder does not know are refused. Join the table outside by its
  key. That goes for [secret columns](#secret-columns) too, with `reveal()` as well.
- What [`sql`](#your-own-sql) gives goes beside text, and beside other `sql`. With `maxDepth`, write the same cast in both, because the databases
  take the type of `start` for both, and MySQL rounds or refuses what does not fit. Without it, `next` takes no `sql`, so `sql` in `start` goes
  beside text and `constant(null)` only.
- `where()` takes any condition, `sql` too.

In a [repository](#in-a-repository), start from `this.db.recursiveCte()`, or `this.db.cte()` for a named query. Use `this.query()` in `start` and
in `next` to keep to the rows of the repository. A `start` on `db.from()` takes soft-deleted rows and rows out of its scope.

> [!NOTE]
> A row that a condition leaves out cuts off everything below it. With `this.query()` of a repository in `next`, that goes for a soft-deleted folder: the
> folders in it are missing, though they are not deleted. `db.from()` gives the deleted ones too.

## Relations

The foreign keys of your migrations [relate your tables](queries.md#relations). `related()` loads the rows that belong to a row, inside
it and in the same query:

```ts
import { all, countOf, has, related } from '@marmeon/database/query';

const rows = await db
  .from('users')
  .where((u) => has(u, 'notes'))
  .select((u) => ({
    ...all(u),
    total: countOf(u, 'notes'),
    latest: related(u, 'notes', (notes) =>
      notes
        .where((n) => n.pinned.eq(true))
        .orderBy((n) => n.updated_at, 'desc')
        .limit(3)
        .select((n) => ({ id: n.id, title: n.title })),
    ),
  }))
  .rows();
```

| Call | Gives |
| --- | --- |
| `related(u, 'notes', callback)` | a list for a hasMany or belongsToMany, one row for a belongsTo or hasOne |
| `countOf(u, 'notes', callback)` | the number of rows, for a hasMany or belongsToMany |
| `has(u, 'notes', callback)` | whether there is a row: a condition, so `not(has(…))` asks for none |
| `many(query)` | the rows of any query, as a list |
| `one(query)` | the first row of any query, or `null` |

The first argument is the columns of a table, as your callback gets them. That works with an alias and beside a join too. The second is
the name of a relation of that table. A wrong name is a compile error that lists the right ones. A module names only relations whose
tables it sees, and in a [write](#writing) only those between its own tables.

The callback is optional. It gets the related rows and returns them. All three take `where()`, `whereIf()` and `withTrashed()`
there, and `related()` also takes `orderBy()`, `limit()`, `offset()` and `select()`. Without `select()` a related row holds every column you
can read. A condition can name the columns around it, and a callback can load, count or ask for relations again. A callback has no
`fn`: count with `countOf()`, and load a query that aggregates with `one()` or `many()`. A relation whose key is a secret column is
refused.

- `limit()` and `offset()` count for each row outside.
- A list without an order comes by the primary key, and so do rows that tie in the order. A table without a primary key has no
  such order. A part of the key that is secret, JSON or of a type Marmeon does not know is left out of it.
- A list without rows is `[]`. One row that is missing is `null`. The type leaves `null` out only for a belongsTo whose key is `NOT NULL`
  and whose table has no soft deletes. `where()`, `whereIf()`, `limit()` and `offset()` in the callback bring it back, and so does a
  join that can leave out the row outside.
- Soft-deleted rows are left out, and so are rows that a soft-deleted row of the pivot leads to. `withTrashed()` keeps them for that
  relation, and not for one inside it.
- Values are those of the same columns outside. That includes bytes, which come as bytes. The exception is a value of a type Marmeon
  does not know, from a column or from [your own SQL](#your-own-sql). On Postgres, whole numbers, decimals, floating point numbers,
  bytes, dates, times, booleans, text, UUIDs and JSON come as they do outside. So do lists of whole numbers, booleans, text, UUIDs,
  JSON and times of day. Other types come as the text Postgres writes for them, such as an interval, a point, a list of decimals or a
  domain of your own. A domain over `boolean` is then the text `'false'`, which counts as true in an `if`.

`many()` and `one()` load rows no foreign key describes, or a query that groups or joins. The query names the columns around it, as a
[subquery](#subqueries) does. It keeps its own order, and nothing is added to it: no order by the key and no filter for deleted rows.

```ts
import { many } from '@marmeon/database/query';

const rows = await db
  .from({ u: 'users' })
  .select(({ u }) => ({
    name: u.name,
    titles: many(
      db
        .from({ n: 'notes' })
        .where(({ n }) => n.user_id.eq(u.id))
        .groupBy(({ n }) => n.title)
        .orderBy(({ n }) => n.title)
        .select(({ n }, fn) => ({ title: n.title, notes: fn.count() })),
    ),
  }))
  .rows();
```

Rows inside a row can only be selected. A query that reads this one like a table can select them too. They are not compared, sorted or
counted, and are no part of `sql`. A query with `distinct()` cannot select them.

On MySQL, the rows one relation loads for one row have to fit into `max_allowed_packet`, which is 64 MB unless your server says
otherwise. Beyond it you never get a shorter list: the query fails. Load fewer rows with `limit()`, or select fewer columns.

## Order and pages

`orderBy()` takes a column, a condition or something computed, and `'asc'` or `'desc'`. NULL counts as the largest value on every database: it comes last going up
and first going down. `{ nulls: 'first' }` or `{ nulls: 'last' }` places it:

```ts
db.from('notes')
  .orderBy((n) => n.title, 'asc', { nulls: 'first' })
  .orderBy((n) => n.id)
  .limit(20)
  .offset(40);
```

The builder takes from your migrations whether a column can hold NULL. Where `schema.raw()` took the NOT NULL away, MySQL and
SQLite put NULL first going up, also with `{ nulls: 'last' }`, and last going down, also with `{ nulls: 'first' }`.

`limit()` and `offset()` take a whole number from 0. Only an order that leaves no two rows equal is stable, and without one
pages can repeat or skip rows. End it in the primary key, and with joins in the primary key of every table in the query, except
one that a [secret may leave empty](#secret-columns). For pages
with totals or cursors, use [`paginate()` and `cursorPaginate()`](#pages).

## Pages

`paginate()` and `cursorPaginate()` of this entry point do for these queries what [pagination](pagination.md) describes, with the
same options, the same result and the same cursors. A cursor of the other builder holds a time in milliseconds, so on a column
that keeps microseconds the first page after you move a query can repeat or skip rows.

`cursorPaginate()` refuses an option it does not know, so pass `cursor: ctx.query.cursor` and not the whole query. `paginate()`
takes the whole query.

```ts
import { cursorPaginate, paginate } from '@marmeon/database/query';

const query = db
  .from('notes')
  .where((n) => n.user_id.eq(userId))
  .select((n) => ({ id: n.id, title: n.title, updated_at: n.updated_at }));

const page = await paginate(query.orderBy((n) => n.title).orderBy((n) => n.id), ctx.query);

const more = await cursorPaginate(query, { column: 'updated_at', direction: 'desc', cursor: ctx.query.cursor, encrypter });
```

`pageQuery()` comes from this entry point too, and is the same function as that of `@marmeon/database`.

`paginate()` counts what the query gives: the groups of a grouped query, the distinct rows of a `distinct()` one. Both statements
run where the query was built, so a query of `databaseOf(trx)` is counted and read in that transaction. A page far beyond the last
one is empty.

`cursorPaginate()` orders by the values that your `select()` gives under the names in `column` and `key`, and leaves out an
`orderBy()` of the query. They can be columns, aggregates and computed values. Every row comes once over all pages, also with
times finer than a millisecond, which a row shows cut off. That holds while the columns have the types that the schema knows.
Some values cannot be named there, and are refused with a `TypeError` before the query is sent:

- a [secret column](#secret-columns), also with `reveal()`, because the order would tell what it holds
- JSON, bytes, the rows of a relation, and a column whose type the builder does not know
- what [`sql`](#your-own-sql) has a part in, because nobody knows its type
- a name that `select()` does not give

`key` is `id` unless you name another, and no two rows of the query may share it. Where the rows have no `id`, the types ask you
to name it, and so they do in a function that is generic over its row. Two rows on both sides of the end of a page that
are equal in all of these values are refused with a `TypeError`, because the next page would leave one out. With a join that gives a row
several times, select a key that tells the rows apart.

> [!WARNING]
> The migrations say which column can hold NULL and of which type it is. Where `schema.raw()` took the NOT NULL away, the pages can
> leave out the rows with NULL in that column, or throw a `TypeError` where a page ends on one. Where it, or another tool, changed the
> type of a column, pages can leave out rows, or throw a `TypeError` instead of giving the same page again.
>
> Keys that differ only in what the collation of the column ignores are the same key and are not refused, so the next page leaves the
> second row out.

Both refuse a query that has a `limit()`, an `offset()` or a [lock](#locking-rows). To page through the first hundred rows, read
that query [like a table](#subqueries):

```ts
const newest = db.from('notes').orderBy((n) => n.id, 'desc').limit(100).select((n) => ({ id: n.id, title: n.title }));

const page = await paginate(
  db.from({ n: newest }).orderBy(({ n }) => n.id).select(({ n }) => ({ id: n.id, title: n.title })),
  ctx.query,
);
```

## Locking rows

`forUpdate()` locks the rows a query reads until the [transaction](transactions.md) ends. Another transaction that wants to change or lock
them waits. `forShare()` lets others lock the rows with `forShare()` too, and keeps what it locks from being changed. That is not every
column on MySQL, as the warning below says:

```ts
await connections.transaction(async () => {
  const seat = await db
    .from('seats')
    .where((s) => s.id.eq(id))
    .forUpdate()
    .firstOrThrow();

  await db
    .update('seats')
    .set({ free: seat.free - 1 })
    .where((s) => s.id.eq(id))
    .run();
});
```

Outside a transaction the lock is gone as soon as the statement is done, so it protects nothing.

| Option | Rows that another transaction holds |
| --- | --- |
| none | The query waits for them. |
| `{ skipLocked: true }` | They are left out. |
| `{ noWait: true }` | The query fails at once with an error of the database. |

With `innerJoin()`, the rows of every table are locked. Rows that `offset()` passes over are locked too. What a query inside the
locked one reads is not locked: a [relation](#relations), a count, a query in a condition, and `asValue()`, `one()` and `many()` in
`select()`. After a wait it can also be older than the locked row. When it has to fit, read it with a query of its own that locks
too: a plain read on MySQL shows what the transaction saw at its first one. A count takes no lock, because `forUpdate()` with
`fn.count()` is refused: lock the rows and count them in your code.

A lock is refused with a `TypeError` where the databases would lock different rows or none: with `leftJoin()`, `rightJoin()` and
`fullJoin()`, with `groupBy()`, an aggregate of `fn` and `distinct()`, where the query reads another query like a table, and in a
query that is a part of another one or [puts several together](#combining-queries), and over or in a [named one](#naming-a-query). The builder does not read your [`sql`](#your-own-sql): with an aggregate or a window function
in it, Postgres fails. A query takes one lock.

SQLite has no row locks. The query runs there without one, and gives rows that `skipLocked` would leave out: a transaction that
writes holds the whole database. MySQL locks every row it looks at, not only those it gives, so a condition needs an index.

> [!WARNING]
> To hand one free row to each worker, read it with `forUpdate({ skipLocked: true })` and update it by its id, in one transaction.
> A condition in the update alone can give two workers the same row on Postgres.

> [!WARNING]
> On MySQL, `forShare()` locks only the index that it reads, with or without a join, so another transaction can still change a column
> outside that index. Select such a column, or use `forUpdate()`.

## Streaming

`stream()` gives the rows one by one, so a large result is never all in memory:

```ts
for await (const note of db.from('notes').stream()) await archive.add(note);
```

It works on SQLite and MySQL. On Postgres it throws a `TypeError` at the call: read the rows in parts there with `cursorPaginate()`, or
with [`chunk()`](#batches) of a repository.

The loop keeps its connection until it ends. A `break`, a `return`, an error and its [signal](#stopping-a-query) give it back. On
MySQL the driver reads the rest of the rows first. In a transaction, and on SQLite, other queries share that connection:
[finish the loop](queries.md#queries-take-turns) before you send one.

## Stopping a query

`rows()`, `first()`, `firstOrThrow()`, `stream()` and `run()` take an `AbortSignal`, and so do those of `db` that take a whole
statement:

```ts
const notes = await db.from('notes').rows({ signal: AbortSignal.timeout(2000) });
```

When it aborts, the call rejects at once with the reason of the signal. A statement that still waits for a connection or for its
turn is never sent, also one behind another in a transaction. On MySQL it counts as sent once its turn began. One that was sent
is not stopped: the database may still carry it out, also a write, and its connection is free only after that. When it then
fails, your call does not get the error. [`onQuery()` listeners and `db.query` subscribers](observability.md) get it, as for
every statement. The app's log gets a warning with the code of the error. It leaves out the text of the database for a statement
on a table with secrets, during a migration, and on a connection with `managed: false`. A stream is closed as soon as its signal
fires, also while the body of the loop waits, and its next read throws the reason.

SQLite runs a statement without a break, so a signal that fires meanwhile does not stop it: the call gives its result, and a write is
done. A stream notices a signal there only when the loop waits for something else. An insert that the builder sends as several
statements is one such case: a timeout cannot fire between them, so the insert succeeds. When your code calls `abort()` meanwhile,
the insert rejects once it was taken back.

To know that a write did not happen, run it in a [transaction](transactions.md) and let the error leave it: then all of it is taken
back. An insert that the builder sends as several statements is taken back on its own.

## Writing

`insertInto()`, `update()` and `deleteFrom()` write one table. Nothing is sent before `run()`, which gives the number of rows:

```ts
await db.insertInto('notes').values({ user_id: userId, title: 'Milk' }).run();

const changed = await db
  .update('notes')
  .set({ title: 'Oat milk' })
  .where((n) => n.id.eq(id))
  .run();

const gone = await db
  .deleteFrom('notes')
  .where((n) => n.user_id.eq(userId))
  .where((n) => n.updated_at.lt(lastYear))
  .run();
```

`Database<'notes'>` writes only the tables of the `notes` module, not those other modules expose.

> [!WARNING]
> This is not a [repository](queries.md#repositories). `deleteFrom()` deletes for good, also in a table with `softDeletes()`. An
> `update()` changes only what `set()` names and leaves `updated_at` as it is, and its condition also finds soft-deleted rows.
> `insertInto()` leaves `created_at` and `updated_at` to the clock of the database.

### Values

`values()` takes one row or a list of rows. What you pass is read when you call it, so a later change to your object changes nothing.

- A column that a row leaves out, or gives as `undefined`, gets its default. In `set()` it stays as it is.
- `set()` needs at least one column with a value and throws a `TypeError` otherwise. Check for an empty change before you call it.
- A column the table does not have is refused, also where its value is `undefined`.
- `null` is NULL. A column that takes no NULL refuses it.
- The rows of one list may name different columns.
- An empty list writes nothing, sends nothing and gives `0`.

Each value is checked against its column before the statement is sent, on every database. Refused is what one database would store
in another form than the next: a decimal with more digits after the point than the column, a time without a zone, text that is too
long. JSON is given as its text, `JSON.stringify(value)`. The database alone judges a value for a column whose type the builder does
not know.

Both `values()` and `set()` take [`sql`](#your-own-sql) and a query with [`asValue()`](#subqueries).

`set()` also takes a callback. It gets the columns of the row as they were, and what it returns can be a column, a condition,
a query or `sql`:

```ts
await db
  .update('notes')
  .set((n) => ({ views: sql<number>`${n.views} + 1`, views_before: n.views }))
  .where((n) => n.id.eq(id))
  .run();
```

[`countOf()`](#relations) goes into a whole-number column, and `has()` into a boolean one. The rows of `related()`, `many()` and
`one()` go into no column, also not into one that holds JSON.

An expression has to be of the kind of its column. The types catch only a part of the wrong ones: a time into a text column compiles.
The rest is a `TypeError` before anything is sent. Nobody knows what `sql` gives, so it goes into every column.

- In `sql<…>`, name the type the column reads as. Nobody checks it.
- A condition is NULL where it compares with NULL, and by its type every one can be. For a boolean column that takes no NULL, write
  `coalesce(condition, false)`, also around a relation: `coalesce(has(…), false)`.
- In an insert, SQLite and MySQL give an integer primary key that counts up by itself the next number for an expression that is
  NULL. MySQL does the same for `0`, where Postgres and SQLite store `0`.

A statement takes a limited number of values: 65,535 on Postgres and MySQL, 32,766 on SQLite. An insert, update or delete beyond
that is refused. For many rows, use [`insertMany()`](queries.md#repositories) of a repository, which writes them in parts. A read
has the same limit: `in()` with more values than one statement takes fails with the error of the driver.

### Which rows

An update or a delete runs only with a condition that can leave out a row. Without one it is refused with a `TypeError`, and nothing
is sent. Where you mean every row, say so with `all()`:

```ts
await db.deleteFrom('drafts').all().run();
```

`all()` stands instead of `where()`. The two together are refused. There is no `whereIf()` here, because a value that is missing
would then reach more rows.

The condition can ask for a [relation](#relations): `where((u) => not(has(u, 'notes')))` chooses the rows without notes.

Several `where()` calls all hold, and one of them has to be able to leave out a row. The builder judges that by the form of the
condition. These count as no condition:

- what always holds: `contains('')`, `notIn([])`, a column that equals itself, `isNotNull()` of a column that is never NULL;
- what names no column of the row: `sql` without one, a comparison of two [`constant()`](#combining-queries) values, or an `exists()`
  whose query has no condition that names the row;
- `in()` with a query that gives that same column of the whole table, also through a left, right or full join that keeps all of its
  rows, a group by that column, or `coalesce()`;
- `in()` with a named or nested query whose `except()` compares more than the column you read, where its left side gives that whole column:
  what differs in another column is not taken away;
- `has()` of a relation that every row has, because its foreign key is `NOT NULL` and neither a filter nor soft deletes leave out
  a row;
- `not(has(…))`, or `countOf()` compared with `0`, with a filter that can never find a row, such as `in([])` or `isNull()` of a
  column that is never NULL;
- `not()` of an `in()` or `exists()`, and `in()` with an `except()`, where the query to leave out can never find a row by your schema:
  one with `isNull()` of a column that is never NULL, also inside `and()` and `not()`;
- an `and()` of only such parts, an `or()` with one such part, and the `not()` of what never holds.

A `not()` is judged part by part, so `not(and(a, b))` is refused where `not(a)` or `not(b)` would be refused alone.

The builder also stops where a condition asks for far more queries than it holds, and then refuses it. Named queries, each of which
reads the one before twice or asks it again with `in()`, do that. Ask fewer queries in the condition, or select the ids first and
compare them with `in()`. Select them in the same transaction as the write, because rows can change before it.

`contains('')` and an empty list are written without their column, so they name none. That is so also inside `sql` or as a side of a
comparison: ``sql`${n.title.contains('')}` `` names no column of the row.

A condition that never holds, such as `in([])`, is fine. It writes no row and gives `0`.

> [!WARNING]
> This catches a condition that got lost. It does not prove that your condition is the right one. The builder looks at each part alone
> and does not read the text of `sql`. All of these reach every row:
>
> - `or(n.views.lt(5), n.views.gte(5))`, ``sql`${n.id} is not null` `` and a list that holds every id;
> - a query or a relation that finds the row itself, or the row its `NOT NULL` key points to, such as `n.user_id.in()` with the id of
>   every user, or `n.id.in()` with an inner join from `notes` to `users`;
> - a `not(exists())`, a `not(in(…))` or an `except()` whose query finds nothing, in your data or by its own condition, and an
>   `except()` of the same query;
> - `not(has())` of a relation that no row has;
> - a query to leave out that never finds a row for a reason the builder does not see, such as `n.id.isNull().in([true])`;
> - a comparison that every value passes, such as a count that is at least `0`, or a `limit()` that no table reaches;
> - `sql` around an `or()` with a part that names no column of the row, such as ``sql`${or(n.id.eq(1), sql`1 = 1`)}` ``.
>
> In a query or a relation of the condition, a `whereIf()` with a missing value,
> `contains('')` or `notIn([])` drops that filter, and the write can then reach other rows.

Under `exists()`, leave out `select()` where the query is a `from('table')` without an alias. Where you need it, select a column and not
`sql`. `sql` there could be an aggregate, so the builder cannot tell which rows the query finds.

A query in `set()` or in the condition can read the table that is written, and so can a relation that leads to it or has it as its
pivot. Both see the rows as they were before the statement. In a query, give the table a name of its own:

```ts
const newest = db
  .from({ other: 'notes' })
  .orderBy(({ other }) => other.id, 'desc')
  .select(({ other }) => ({ id: other.id }))
  .limit(100);

await db
  .deleteFrom('notes')
  .where((n) => not(n.id.in(newest)))
  .run();
```

SQLite and MySQL copy the whole table for that before they write, so mind its size. On SQLite only what stands in `set()` needs the
copy. On MySQL, the copy also locks every row of the table until the transaction ends, so two such writes wait for each other. Two
inserts that read their own table can still end in a deadlock error there. A table that only the text of `sql` names is not copied:
MySQL can refuse the statement, and SQLite can read rows that it has changed already.

While MySQL still looks for the rows of a delete, its foreign keys already delete and change the rows that hang on those it found. So
where the condition reads more than the primary key of the row, the builder has MySQL choose all rows by their primary key first. `sql`
in the condition counts as more. For a table without a primary key, such a delete is refused before it is sent if a
[relation](#relations) shows a foreign key to the table. If none does, it is sent as it is. Some foreign keys give no relation, such
as one of several columns, two from the same table without `.inverse()`, or one from `schema.raw()`. With such a key, the delete can take
rows that your condition did not choose: give the table a primary key.

> [!WARNING]
> The builder takes the primary key from your migrations and does not read the SQL of `schema.raw()`. If `schema.raw()` changes the
> primary key of a table on MySQL, for example from `id` to `tenant_id, id`, a delete there still goes by `id`. It then also takes the
> rows of other tenants that have the same `id`. Delete from such a table with
> [your own SQL](#whole-statements).

An update on MySQL has a limit too. A foreign key from `schema.raw()`, or on a connection with `managed: false`, can have
`on update cascade` or `on update set null`. Do not change the column it refers to in an update that reads the table with that key, or
one that hangs on that table, in its condition or in `set()`. The update can then change other rows or write other values.

### Rows back

`returning()` gives columns of the written rows, and what is computed from them. It runs with `rows()`, `first()` or `firstOrThrow()`:

```ts
const note = await db
  .insertInto('notes')
  .values({ user_id: userId, title: 'Milk' })
  .returning((n) => ({ id: n.id, at: n.updated_at }))
  .firstOrThrow();
```

Each of the three writes every row, also `first()`. After an update you get the new values, after a delete the old ones. The rows
come in no order. `...all(n)` gives every column you can read, as in [`select()`](#reading). A query or a relation inside
`returning()` is refused.

MySQL has no `returning`, so it is refused there before anything is sent. `insert()` and `update()` of a
[repository](queries.md#repositories) give the row back on every database.

### Insert or update

`onConflict()` says what an insert does with a row whose key is there already: `doUpdate()` changes that row, and `doNothing()`
leaves it as it is.

```ts
await db
  .insertInto('activity')
  .values({ user_id: userId, visits: 1, last_seen_at: new Date() })
  .onConflict((a) => a.user_id)
  .doUpdate((a, excluded) => ({
    visits: sql<number>`${a.visits} + ${excluded.visits}`,
    last_seen_at: excluded.last_seen_at,
  }))
  .run();
```

The callback of `doUpdate()` gets the row that is there, and `excluded`, the row that was to be inserted. It returns what `set()` of
an update takes.

`onConflict()` takes all columns of the primary key or of one unique index, in any order: `(m) => [m.team_id, m.user_id]`. On a
connection of your migrations, an index with a condition, on a prefix or an expression, or from `schema.raw()` does not count. On a
connection with `managed: false`, the keys come from the database, so an index that you made by hand counts too. There, on Postgres,
an index with `include` columns is not recognised as a key by its key columns.

#### What is refused

These are refused with a `TypeError` before anything is sent:

- a row that leaves out a column of the key or gives `null` for it;
- a `doUpdate()` that changes a column of the key;
- `excluded.visits` where a row leaves `visits` out: the databases do not agree on what it would hold;
- on MySQL, a key value such as `0` for an auto-increment column. MySQL would replace it with a new id, so each run would write another
  row. Your migrations say which columns those are, and with `managed: false` the database does. A value that `sql` or a query
  computes is not judged.

With `doUpdate()`, these are refused too:

- two rows with the same key in one insert, because the second would change what the first wrote. Whether two texts are the same is up to
  the collation of the column, so there the database can be the one that refuses. Then nothing is written either. A MySQL server that
  limits `max_sort_length`, as the option `--maximum-max-sort-length` does, can miss two such rows among long text keys, and only warns;
- several rows with a key that `sql` or a query computes, or whose column holds a float, JSON or a type the builder does not know.
  Insert such rows one at a time.

#### The row that changes

`doUpdate()` changes only a row whose key equals the one you give, as the column of the key compares. A database can take another index
for the conflict than the one you mean: MySQL any unique index, Postgres and SQLite every unique index on the columns of the key. The
builder therefore has the database compare the key of the row it found, and the whole insert fails if it is not yours. That needs
nothing from your schema, so it also holds for an index that the builder does not know.

With `doUpdate()`, `run()` throws and no row is changed in these cases:

- another unique index already holds a value of the new row, and your key finds no row. That includes a second index on the columns of
  the key that takes more for equal, such as one with another collation;
- `doUpdate()` writes a value that another row holds.

Where your key finds its row and another index finds a second one, Postgres and SQLite change the row of your key, and MySQL can refuse.
A MySQL table whose engine has no transactions, such as MyISAM, keeps the rows that were written before the one that fails.

`isUniqueViolation()` of `@marmeon/database` [tells the error](queries.md#errors) on every database, with one exception. On Postgres,
two rows of one insert that only a second index takes for one give the `TypeError` about two rows, and `isUniqueViolation()` is `false`
for it. Where the comparison of the key fails the insert, the error names no column, so `failOnDuplicate()` passes it on as it is.

> [!NOTE]
> For that comparison, your MySQL user needs `select` on the columns of the key, and `update` on the first column that `onConflict()`
> names, which gets its own value back.

> [!WARNING]
> On a connection of your migrations, the builder takes the key from them and does not ask the database whether its index is there. If
> `schema.raw()` changes the primary key of a table or drops the unique index that your `onConflict()` names, Postgres and SQLite report
> an error. MySQL reports none and inserts a second row with the same key. A unique index on exactly these columns, made with
> `create unique index`, makes the upsert change the row again. Remove the second rows first, or the database refuses the index.

#### Leaving the row as it is

`doNothing()` inserts only the new rows. `run()` counts those, and `returning()` gives only those, so `first()` can be `undefined`.
A row that another unique index on the columns of the key takes for equal is left out too. SQLite can report a unique violation
instead, depending on the order of the indexes. A value that a unique index on other columns holds is still an error, where your key
finds no row.

Of two new rows with the same key, the first is kept. Where only the column takes two values for one, the one that comes first in the
order of the keys is kept: text in another letter case with a case-insensitive collation, or on Postgres two times that a coarser
column rounds together.

MySQL does not say which rows are new, so `doNothing()` is refused there. Use [`insertMissing()`](queries.md#repositories) of a
repository, which runs on every database.

#### Order and other details

- The rows are written in the order of their keys, not in yours. Two inserts of the same keys then wait for each other instead of
  ending in a deadlock. On MySQL, inserts that share only some of their keys can still end in one. So can two inserts that write a text
  key in different letter case where the column takes both for one.
- With `doNothing()`, where `sql` or a query computes the key of one row, all of them are written in your order, so two such inserts
  can end in a deadlock.
- New ids follow the order in which the rows are written, and `returning()` does not promise the order of your list.
- With `doUpdate()` and several rows, MySQL gets each text key twice, so you reach its limit of 65,535 [values](#values) sooner.
  `insertMany()` of a repository writes in parts, but cannot update the row that is there.
- The row is found also when it is soft-deleted, and it stays deleted. `updated_at` stays as it is unless you name it.
- A key that is a [secret column](#secret-columns) needs no `reveal()`, because it is only compared.

### Writes on each database

| | Postgres | MySQL | SQLite |
| --- | --- | --- | --- |
| `returning()` | yes | refused | yes |
| Two columns that take each other's value | yes | refused | yes |
| Rows that name different columns | one statement | one statement | one for each run of equal columns, all or nothing |
| A row whose value is read from the written table | yes | only as the one row of its insert | yes, where all rows name the same columns |
| `doUpdate()` | yes | yes | yes |
| `doNothing()` | yes | refused | yes |
| `doUpdate()` with a query on the written table | yes | refused | only for one row |
| A delete with a condition, from a table without a primary key, where a relation shows a foreign key to it | yes | refused | yes |

MySQL carries out the assignments of an update, also those of `doUpdate()`, one after the other. The builder puts one that reads a column before the one that
changes it, so each reads the old value. It does not read the text of `sql`: write `${n.views}`, not `views`.

On SQLite, an insert of rows that name different columns opens a savepoint inside a transaction. Await it before you send the next
statement: if the insert fails, a statement that you sent beside it is taken back with it, although it reported success. Where the insert goes through
`databaseOf(trx)`, Marmeon [refuses](transactions.md#savepoints-beside-each-other) the second statement instead.

`run()` counts alike on all three:

- An insert gives the rows it wrote, and a delete the rows its condition chose.
- An update gives the rows its condition chose, also those that held the value already.
- An insert with [`doUpdate()`](#insert-or-update) gives every row you passed, also one that changes nothing, and one with
  `doNothing()` only the new ones.
- Rows that a foreign key deletes or changes along with them, and what a trigger writes, are not counted. One case differs: where a delete
  chooses a row and also the row it hangs on, in the same table with `cascadeOnDelete()`, Postgres counts both, and MySQL and SQLite may count only one.

On SQLite, a time is stored in UTC with milliseconds, also when an expression gives it. On SQLite and MySQL, a UUID is stored in lower
case. So they [compare and sort](#database-differences) as one form. A number that `sql` computes for a decimal or whole-number column
is rounded to the digits of the column, as the other databases do. SQLite computes in floating point, so a value in the middle can
go the other way: ``sql`1.005` `` in a column with two digits is `1.00` there and `1.01` elsewhere. On SQLite, a text that `sql`
gives there is stored as it is. So is a result beyond the range or the length of the column, which the others refuse.

Without `onConflict()`, `run()` throws the driver's error for a value that a unique index holds already. `isUniqueViolation()` of `@marmeon/database`
[tells it](queries.md#errors). For a [`Result`](errors.md#results), use `tryInsert()` or `tryUpdate()` of a
[repository](queries.md#repositories).

## Your own SQL

`sql` of `@marmeon/database/query` writes what the builder has no method for. It stands where a value or a condition does:

```ts
import { sql } from '@marmeon/database/query';

const long = await db
  .from('notes')
  .where((n) => sql<boolean>`length(${n.title}) > ${40}`)
  .select((n) => ({ id: n.id, loud: sql<string>`upper(${n.title})` }))
  .rows();
```

Each `${…}` is a column, an expression, a query with a `select()` or a `from('table')` without an alias, another `sql` piece, or a
value. A value is always sent as a parameter, so text from
a request cannot become SQL. The type in `sql<string>` is your word: nothing checks it. The row holds what the driver gives, so
a condition in `sql` is `1` or `0` on SQLite and MySQL.

The text itself goes into the query as you wrote it. The builder reads it for one thing only: a piece has to stay a piece. It refuses:

- quotes or a comment that is still open where a `${…}` or the end comes, so `'${name}'` is refused: leave out the quotes;
- a bracket that is still open at the end, or that closes one the piece did not open;
- a semicolon, a backslash before a quote, and a `/*!` comment on MySQL;
- the parameters of the database written by hand: `$1` and dollar quotes, `?` on SQLite and MySQL, and `:name`, `@name` and `#` on
  SQLite.

Pass such text as a value: `${'a;b'}`. JavaScript reads the escapes of a template first, so a pattern with a backslash is a value too.
Inside a [relation](#relations), a value of a type the builder does not know can come in another form, and `sql` around a boolean
column gives `1` or `0` on MySQL, where it gives `true` or `false` outside.

In a query with a group or an aggregate, nobody checks a column inside `sql`. SQLite then answers with the value of any row of the
group.

In `groupBy()` and `orderBy()`, SQL that is only a whole number is refused, because a database reads it as the position of a selected
column. This catches a mistake and is no guarantee.

A value inside your own `sql` is compared as the database reads it. On SQLite, text beside a computed number is never equal and
always counts as larger, so cast it: ``sql`cast(${total} as numeric)` ``. MySQL compares text with a number or a boolean as numbers,
so ``sql`${n.title} = ${value}` `` with the number `0` holds for nearly every title. Check that a value from a request is text before
you put it there, or use `eq()`.

A list is no value. Use `in()`, or write one `${…}` for each entry. On Postgres, a value that nothing gives a type needs a
cast, such as `cast(${id} as integer)`.

### Whole statements

`db.rows()`, `db.first()` and `db.run()` send a statement you write yourself, such as one that no method here builds, or an insert of what
a query finds:

```ts
const found = await db.rows(sql<{ user_id: number; notes: number }>`
  with written as (select user_id, count(*) as notes from notes group by user_id)
  select user_id, notes from written where notes > ${10}
`);

const pinned = await db.run(sql`update notes set pinned = ${true} where user_id = ${userId}`);
```

`Database<'notes'>` has none of the three, and neither does `databaseOf()` of a `Database<'notes'>` of `@marmeon/database`: nobody
reads the text of a statement for the tables a module may touch. A class of a module that sends one asks for `Database` too.

- `rows()` gives every row, and `first()` gives the first one or `undefined`. `first()` reads all of them, so write `limit 1`.
- The type in `db.rows(sql<…>)` names one row, so it is an object.
- `run()` gives the number of rows an insert, update or delete wrote, as the database counts them, and `0` for a statement that writes
  no rows. MySQL counts a row that `on duplicate key update` changes twice. Behind `with`, the statement after the common table
  expressions decides: a write inside one of them, under a `select`, gives `0`.
- A query is a part of it in brackets: ``sql`with recent as ${query} select …` ``, or
  ``sql`insert into archive (id, title) select * from ${query} as q` ``.
- The statement joins an open transaction, as every query does.
- The rows come as they do from a [raw query](queries.md#writing-queries). The builder adds nothing to the statement: no `updated_at`,
  and no filter for deleted rows.

> [!WARNING]
> Nobody reads the text of `sql` for names. A secret column or a table of another module that you write into the text is neither
> refused nor left out: ``sql`select * from users` `` returns the password hashes. Inside a query, name a secret column as
> `${u.password}`, and the check holds. A whole statement has no columns to name, so what you write into its text is yours to
> check. A statement whose text names a table with secret columns is still marked in the
> [query log](observability.md#queries-and-secret-columns).

## In a repository

`Repository` of `@marmeon/database/query` is the [repository](queries.md#repositories) you know, with this builder in it. A class
[moves](#moving-a-class) when its import changes. The compiler then names every query in it that is still written the other way:

```ts title="modules/notes/NoteRepository.ts"
import { Repository } from '@marmeon/database/query';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;

  latestOf(userId: number) {
    return this.query()
      .where((n) => n.user_id.eq(userId))
      .orderBy((n) => n.updated_at, 'desc')
      .limit(10)
      .rows();
  }
}
```

The methods that take and return rows are the same: `find()`, `firstWhere()`, `insert()`, `update()`, `delete()`, `relation()`,
`transaction()`, `using()` and the others. So are the [route binding](queries.md#route-binding) and the rules
[`unique` and `exists`](validation.md#database-rules-and-why-they-never-run-live). These four have the types of this builder:

| Member | Gives you |
| --- | --- |
| `this.query()` | a query of the table without soft-deleted rows; `.withTrashed()` keeps them |
| `this.db` | the `Database` of this builder, on the connection or the transaction of the repository |
| `this.paginate(query, ctx.query)` | a [page](#pages) of a query |
| `this.chunk(size, query?)` | every row in batches, by primary key |

`this.query()` stays `this.query()` when you move a class, and `this.db.selectFrom()` becomes `this.db.from()`.
`this.query()` takes no join and no `groupBy()`: [Moving a class](#moving-a-class) shows what to write. `query()` and
[relations](#relations) leave soft-deleted rows out: `this.db.from('notes')` has them all.

This class has no member that gives you Kysely's builder. Write what this builder has no method for as a
[whole statement](#whole-statements): `this.db.run(sql…)` and `this.db.rows(sql…)`. A class that needs Kysely keeps its import.

### Which rows it has

Override `query()` to say which rows the repository has:

```ts
export class TeamNoteRepository extends NoteRepository {
  override query() {
    return super.query().where((n) => n.team_id.eq(currentTeam()));
  }
}
```

Every method that reads keeps to them, also with a relation, in a route binding and in `unique` and `exists`. So do `update()`,
`tryUpdate()`, `delete()`, `forceDelete()` and `restore()`: a row that `query()` leaves out is changed by none of them, and they
answer as for a row that is not there. The `Repository` of `@marmeon/database` narrows its reads alone.

- `query()` takes conditions and an order. With a join, a group, a limit, an offset, `distinct()`, a lock, an aggregate, a
  `union()` or one of its siblings, a start on `cte()` or `recursiveCte()`, or a query of another table, every method that reads a
  row, or changes one by its key, throws a `TypeError` and sends nothing. The inserts do not ask `query()`. Put a limit or a join where
  you call `query()`.
- Such a write first reads the row and locks it, then writes, in one transaction. The conditions of `query()` stand in the write
  again, so a row that another transaction took out of them meanwhile stays as it is. On SQLite, the transaction locks the file.
  On MySQL, a condition that reads the repository's own table locks all of its rows until the transaction ends.
- A condition can ask for rows of another table, such as `has(n, 'team')`. Postgres does not lock them. On MySQL, a write by key
  and `relation()` lock them in share mode until the transaction ends. Two transactions that each write a row of one team, and
  then write that team, deadlock there. Lock the team first, with [`forUpdate()`](#locking-rows), in both.
- On MySQL, a `sql` condition in `query()` whose text reads the repository's own table fails every write by key with "You can't
  specify target table". Reads work. Write such a condition with the builder.
- On MySQL, `relation()` sends an update of the row `id` that changes nothing. The update triggers of its table fire.
- Where your own migration gave the primary key more columns than your types say, a write of a class with its own `query()` that
  would change two rows of the repository throws a `TypeError` and changes none.
- Inside any transaction, also one of `connections.transaction()`, run these writes one after the other, as
  [the other calls that need a savepoint](transactions.md#savepoints-beside-each-other).
- An order in `query()` would be lost in [`union()` and its siblings](#combining-queries), so they refuse `this.query()` then. Read it
  like a table: `this.db.from({ r: this.query() })`.
- What you insert is not checked: `insert()`, `insertMany()` and `insertMissing()` write any row. `update()` may move a row out of the
  repository, and gives it back as it is stored.
- `relation(id, …)` looks for the row `id` among the rows of the repository, and asks again once it holds the row. The
  related rows are not narrowed by a repository of their own.
- Your own `this.db` queries are not narrowed.

`using()` builds a new repository from the class. `transaction()` does the same on a repository that you bound to a connection with
`using()`. What you assigned to the old object is not on the new one. So set what decides the scope in the constructor, or read it
inside `query()`.

- `using()` throws when the new `query()` has fewer conditions, or when only the old one throws. It compares only the number of
  conditions, so another column, operator or value, or a change inside an `or` or a subquery, goes unnoticed.
  When the new `query()` throws at `using()`, the check runs at the first method that reads or changes a row; what you read
  with `query()` yourself is not checked.
- The writes by id, `tryUpdate()` and `relation()` keep to the conditions of the object you call them on.
- In the callback of `transaction((repository) => …)`, the methods of `repository` that read or change a row, `chunk()` included,
  keep to the conditions of both objects. Where the two differ, they may find no row. The same holds in an overridden `update()` or
  `insert()` that `tryUpdate()` or `tryInsert()` calls. The writes by id in that `update()` also keep to the conditions that the
  object had when you called `tryUpdate()`.
- `repository.query()` keeps only to its own conditions. It can give rows that your object leaves out, also through `paginate()`.

### Batches

`chunk()` reads the rows in the order of the primary key, one query for each batch. The callback says which rows, and what you get
of them. You may leave the key out of `select()`:

```ts
for await (const notes of this.chunk(500, (query) => query.where((n) => n.archived_at.isNull()))) {
  await this.export(notes);
}
```

A row that is removed meanwhile makes the next batch skip none. A row added meanwhile comes at the end, or not at all when it is
committed later with a smaller key. The callback cannot set an order, a limit, an offset or `distinct()`, or call `union()` or one
of its siblings. A key that is a secret column, or of a type this builder does not order, is refused.

### Both kinds together

Repositories of both entry points run in one transaction. Inside `connections.transaction()` they join it by themselves, and with
`using(trx)` you bind each one to the same handle. A rollback takes back what both wrote. `using()` takes the handle `trx`, not a
`Database` of this builder.

### Differences

- `findBy()` and `firstWhere()` compare a JSON column on Postgres, as the other class does: an object is sent as JSON text, and a
  string is read as JSON text. On SQLite and MySQL they refuse one, except with `null`. On SQLite, the other class compares a text
  or a number there. With `managed: false`, they compare a text or a number on SQLite too.
- `unique` and `exists` refuse a JSON column on every database, and their `where` adds conditions only.
- On SQLite, a stored text that reads as a time comes back in one form: `2026-10-01T12:00:00.000Z`.
- On SQLite, `unique` finds a UUID written in capitals. `unique` and `exists` fail for a list or an object, which no column holds.
- `query()` and the methods that read or change a row refuse a table made with `schema.raw()`, as
  [every query of this builder](#reading) does. `insertMany()` without `returning` still writes such a table, and so does `insert()`
  on SQLite and Postgres. Their `try…` forms do the same.
- `using()` of this class refuses a handle with another plugin, such as `db.withSchema()` or the `db` of a `schema.data()` step.
  Such a step keeps the other class, or writes with its `db`.

## Secret columns

A [secret column](migrations.md#secret-columns) is not selected or compared by itself. You ask for it by name:

- `reveal()` reads its value, for the one place that needs it, such as checking a password.
- `equalsHash(hash)` compares it with the hash of a random token, or with a keyed MAC. It takes at least 32 printable ASCII
  characters without a space, or 16 bytes, and compares as the column compares, which on the tables of the migrations is letter for letter.

```ts
const token = await db
  .from('personal_access_tokens')
  .where((t) => t.token_hash.equalsHash(hash))
  .select((t) => ({ id: t.id }))
  .first();
```

A query that reads, compares, sorts or groups by a secret column without `reveal()` or `equalsHash()` is refused with error D9
before it is sent. That holds in every such position, also when a cast or data from outside names the column. `orderBy()`, `groupBy()`, `distinct()` and the functions
`count`, `sum`, `min` and `max` take neither `reveal()` nor `equalsHash()`, because an order, a group or a comparison of the rows tells
what a secret holds. A query that another one reads like a table can select what `equalsHash()` gave, and outside it is a
plain condition: whoever asks holds the hash. Once the query that asks is read with `from()` or by its name,
you can also order, group and `distinct()` by the answer.

[`union()`, `intersect()` and `except()`](#combining-queries) compare the rows of their queries, so none of these can select what
`reveal()` or `equalsHash()` gave. Nor can they select an aggregate over rows that `reveal()` chose, or a `countOf()` or `has()` that uses
`reveal()`. Both may stand in the `where()` of such a query. `unionAll()` takes them, and `orderBy()` after it refuses a column that holds a
secret.

A count or a sum over rows that `reveal()` chose tells about the secret too. That holds for a `reveal()` in `where()`, in an `on`,
or in a query read like a table. You can select such an aggregate, but `orderBy()`, `distinct()`, `union()`, `intersect()` and `except()`
refuse it, and a query that reads it like a table cannot name it. Select the counts and sort them in your code. An aggregate that you write in the text of
`sql` is not seen. Nor is a plain column of a row that `reveal()` chose marked, not even where the join makes it equal to the secret.

An outer join tells about a secret as well, where a `reveal()` stands in its `on` or chose the rows of the query it joins: which rows
have a partner is then what the secret says. You can select the columns of the side that may be empty, but `orderBy()`, `groupBy()`,
`distinct()` and a cursor refuse whatever names it, with error D9, except a name written in the text of your own `sql`, which nobody
reads. A `reveal()` that the joined query only selects decides no partner.

You can still sort by the side that keeps all of its rows, and by the sources of inner joins. The warning below names the limit for
rows without an order. `union()`, `intersect()` and `except()` refuse every column of such a query, also those of the side that keeps all
of its rows. A query that reads it like a table can name none of them. `unionAll()` takes them.

A [relation](#relations) never holds a secret. `related()`, `many()` and `one()` take neither `reveal()` nor `equalsHash()`: not in what
they select, and not in a condition, an order or a query inside them. Read the column with a query of its own. `countOf()` and `has()` take
both, and with `reveal()` the number and the answer tell about the secret. You can select them and use them in `where()`, but not in
`orderBy()`, `groupBy()`, `distinct()`, `union()`, `intersect()`, `except()` or an aggregate, and a query that reads them like a table cannot
name them.

A query that another one reads like a table keeps its secrets: what `reveal()` gave inside is a secret column outside, and needs
`reveal()` again. The types cannot carry that through a comparison, such as `token.reveal().eq(…)`, or through `sql` around a
revealed column, so such a column cannot be read from another query: that is refused when the query runs. Select the column itself
with `reveal()` inside, ask with `reveal()` again outside, and compare or compute there. In the same way, a `reveal()` that says which rows of
an outer join have a partner marks all columns of such a query, also plain ones. Keep it out of the `on` and of the query that is joined.

The same goes for a [named query](#naming-a-query): its secrets are secret again for everyone who reads the name, and a query without `select()`
leaves them out. A name can be read from several places, so a query that used `reveal()` or `equalsHash()` anywhere is refused where the name stands in
an order, a group, an aggregate or a relation, or in what `distinct()` or `union()` compares. What another query computes from the name is a value
like any other, as with a subquery. [`recursiveCte()`](#trees) compares each row with the rows before, so it never gives a secret. Both may
stand in the `where()` of `start` and `next`.

> [!WARNING]
> Rows without `orderBy()`, and rows that tie in one, may come back in the order of a secret column that has an index. Only an
> order that leaves no two rows equal hides it: end it in the primary key, and with joins in the primary key of every table in
> the query. Leave out a side that a secret may leave empty, which no order can name.

The column that `values()`, `set()` or `doUpdate()` writes to needs no `reveal()`. A secret of `excluded` does, and it goes
only into a secret column: `doUpdate((_, excluded) => ({ token_hash: excluded.token_hash.reveal() }))`. Pass them only fields that
you have validated: an object from a request can name a secret column too.

A secret goes only into a secret column. A [write](#writing) into any other column refuses it with error D9, also where it stands in
`coalesce()` or `sql`, or where `reveal()` only chooses the rows of a query or a relation whose value is written. A secret column takes a plain value, a
plain column, and another secret when you ask for it with `reveal()`. `returning()` gives a secret back only with `reveal()`. The answer
of `equalsHash()` can be written into any column that holds true or false. A plain value that you write under a `where()` with `reveal()`
shows everyone who reads that column which rows the secret chose.

```ts
await db
  .update('users')
  .set({ password: await hasher.hash(password) })
  .where((u) => u.id.eq(id))
  .run();
```

An error of the builder never quotes a value. An error of the database can. On Postgres, `detail` holds the values of a duplicate
key, and the whole row for a refused NULL or a failed check, secret columns included. `where` can quote the start of a JSON
document, or the statement a database function ran. `internalQuery` holds such a statement, with the values put into it, when
Postgres refuses it before it runs. The logger and the failed jobs write all three as `[redacted]`
([logging](logging.md#keeping-secrets-out-of-the-log)). Your code still reads them on the error. The message is logged on every
database, and it can quote a value too. Postgres names a value that a column's type refuses
(`invalid input syntax for type uuid: "…"`). MySQL names the value of a duplicate key.

The check covers what you name through columns, not the text of [your own SQL](#your-own-sql). It does not stop code in the same process that patches built-ins, publishes
another schema or uses the connection directly. A connection with `managed: false` knows no secret column, so every column of it
is readable.

## Database differences

The databases do not compare everything alike:

- On Postgres, `<` and the order of text follow the collation of the database.
- On a MySQL connection with `managed: false`, `eq`, `ne`, `<`, `<=`, `>`, `>=`, `in`, `notIn`, `groupBy()` and `distinct()` follow
  the collation of the column. `contains` does not.
- On SQLite and MySQL a UUID is kept as text. `eq` and `in` find a value you give in capitals and in lower case, and
  `in(query)` finds what the query gives in the same way. A UUID stored in mixed case is found only in that form. Two columns that
  you compare have to be stored in the same form: that holds in a join, with `eq(query.asValue())` and for the two keys of a
  [relation](#relations) too.
- On MySQL, a relation whose two keys are of different kinds, such as a number and text, or of a kind Marmeon does not know, is
  refused with error D29. MySQL would compare them as numbers and find rows of another owner. Keys of text are compared letter for
  letter, whatever their collation. On SQLite, a relation is refused the same way where the key that references is a number by its
  declared type and the referenced key is not, or where a key is declared `any`. A `uuid` column counts as a number there.
- On SQLite, a comparison of times goes by the instant, while the order, `groupBy()`, `distinct()`, `min` and `max` take the stored
  text. In a column that holds times in several forms, one instant can be two groups.
- `union()`, `intersect()` and `except()` find two values equal where `eq` between two columns does, except these. A UUID is
  found in any letter case and comes in lower case. On SQLite, a time comes in UTC, and a stored text that is no time equals itself.
  On a MySQL connection with `managed: false`, text is compared letter for letter. As with `eq`, a time finer than a millisecond is
  compared as the database keeps it, so two rows can look the same.
- On a SQLite connection with `managed: false`, a column with `collate nocase` or `rtrim` is compared by it in the same places.
- On a connection with `managed: false`, a boolean column that holds another number than `0` or `1` reads as `true`, and
  `eq(true)` does not find it.
- On a Postgres connection with `managed: false`, a `char(n)` column loses the spaces at its end in a [tree](#trees). `eq` finds it
  either way.
- On Postgres, a `citext` column of a table that is not managed here is compared letter for letter once it stands beside a `constant()`
  or `constant(null)`.
- On a MySQL connection with `managed: false`, `unionAll()` converts text too, and an order of the whole follows `utf8mb4_0900_bin`.
- On MySQL, a condition around an `intersect()` or `except()` is not carried into its queries. `explain` shows that each of them then reads
  all the rows its own `where()` leaves, which is slow on large tables. Put the condition into each query. The `where()`, order and `limit()`
  of a query itself use an index as they do on their own.
- On MySQL, a query on the side of a join that may have no row is read the same way, where it selects a `constant()` or another computed
  value: the `on` is not carried into it. So is such a query inside a [named query](#naming-a-query), on whatever side that is read.
- On MySQL, a condition on a side of an outer join that may have no row is often checked row by row. Check such a query with your
  own data. An `or()` over that side reads every row of the join, and an `or()` over the other side alone keeps its indexes.
  Comparisons of two columns keep their index. A check row by row can also make the query that holds it run once for each row
  outside.
- On MySQL, the query of `in()`, `exists()` or `has()` can run once for each row outside. That is so in the `on` of a left, right or
  full join, and of an inner join that a right or full join follows. It is also so where the query puts queries together, in `in()`
  with a query on its left, and in a statement with an outer join where the query checks a value row by row.
- On MySQL, some joins use no hash join: those of a query inside another one that joins twice or more, with an outer join. So do
  the joins in a list that the `on` of an outer join asks for with `in()`, and those in a [named query](#naming-a-query) that
  selects columns only, where the statement has an outer join. Give the columns they join on an index: without one, MySQL compares
  every pair of rows.
- On MySQL, a query that another one reads like a table, and that has an outer join inside, does not get the conditions from
  outside. Where MySQL computes such a query on its own, as with `distinct()`, `union()` or `groupBy()`, it reads all of it
  before a condition outside applies. A [named query](#naming-a-query) that selects columns only is merged instead. Put the
  condition inside where that matters.
- On MySQL, a query with `groupBy()` and `orderBy()` that runs for each row outside, as in `one()`, reads all of its groups before
  `one()` or `limit()` takes the first, where it holds a query in `select()`, `having()` or `orderBy()`. Leave out a `groupBy()` that
  puts no rows together.
- On MySQL, a value in [`sql`](#your-own-sql) takes at most 16383 characters of text or 65535 bytes in what these select: a query
  inside another one, the queries of `union()` and its siblings, and one with `distinct()`, `groupBy()`, or a join and an order. A
  longer one is refused. `constant()` and `coalesce()` take any length, and so does ``cast(${text} as char(100000))``, where you say
  the length.
- On MySQL 8.4, a query inside one [`sql`](#your-own-sql) with an aggregate, as in ``sql`coalesce(sum(${c.n}), ${query})` ``,
  can give `NULL` in `select()` and `having()`. That happens in a query inside another one that has no `groupBy()` and finds no
  row, for example where its `where()` looks up a key that is not there. With a window over the query in `sql`, as in
  ``sql`sum(${query}) over ()` `` beside an aggregate, it happens on every version. Write it with `coalesce()` and `fn`, as in
  `coalesce(fn.sum(c.n), coalesce(query.asValue(), 0))`. `fn` has no window: there, put `coalesce()` around the query inside
  the `sql`, as in ``sql`sum(${coalesce(query.asValue(), 0)}) over ()` ``.
- On MySQL, an aggregate of `sql` can count wrongly in a query inside another one with `one()` or `limit(1)`, no `groupBy()`
  and a condition on a key. Right are `fn.count()`, `sql` that is one call as a whole: `count(*)`, or over a column given as a
  value, as in ``sql`max(${c.n})` ``, and `fn` over a column, or over `sql` with a column given as a value, as in
  ``fn.count(sql`case when ${c.n} > ${10} then 1 end`)``, as [what you write with `sql`](#what-you-write-with-sql) has it. A
  column written as text, as in ``sql`max(t.n)` `` or ``fn.max(sql`t.n`)``, is not enough, nor is a call of `sql` with an
  expression around it, as in ``sql`coalesce(sum(${c.n}), 0)` ``, or `fn` over a query.
- On MySQL, `in()` over a query with an aggregate and no `groupBy()`, and `exists()` over such a query with `having()`, can
  answer wrongly where that query has a condition on a key. Compare with its value instead, as in `o.total.eq(query.asValue())`.
- In a [tree](#trees), text is compared letter for letter on every database, whatever the collation of its column, except where `start` gives `sql` and
  `next` gives `sql` or `constant(null)`: that compares by its own collation. On MySQL, a text there takes at
  most 1048576 characters. A longer one is an error of the database and is never cut. A value in `sql` has the limit of a query
  inside another one.
- On MySQL, a [named query](#naming-a-query) is computed in full before it is read where it selects a computed value, has `distinct()`,
  `groupBy()`, `limit()` or `offset()`, or reads another named one. Each query that reads it copies its rows, and those of a [tree](#trees). Put a condition into
  it where you can, because one outside is not carried into it.
- MySQL ends a recursion after 1000 steps unless a statement says otherwise. The statement of a [tree](#trees) says so, and the setting of the
  connection stays as it is.
- On SQLite, a stored text that does not start with a date (`YYYY-MM-DD`) is no time and matches nothing.
- On SQLite, fractions finer than milliseconds are cut. Rows of one millisecond compare as equal, but the order still
  tells them apart, so a page you write yourself with a time and a key needs times stored in milliseconds.
  [`cursorPaginate()`](#pages) does not.
- On a Postgres or MySQL connection with `managed: false`, a column that keeps microseconds is read in milliseconds. A value you
  just read may not equal its row.
- On a MySQL connection with `managed: false`, text in a collation that ignores spaces at its end is sorted by its first 1024
  bytes. `cursorPaginate()` can leave out rows whose texts differ only after them.
- On MySQL, `contains` also finds `İ` and the Kelvin sign for `i` and `k`.

## Moving a query

You can move a whole [class](#moving-a-class), or [one query](#moving-one-query) at a time. Both builders use the same connection
and the same open transaction.

The table shows how you write each part. You import `all()`, `or()`, `not()`, `exists()`, `coalesce()`, `related()`, `countOf()`,
`has()`, `many()`, `one()` and `sql` in the right column from `@marmeon/database/query`:

| With [Kysely's builder](queries.md#writing-queries) | With this builder |
| --- | --- |
| `selectFrom('notes').selectAll().execute()` | `from('notes').rows()` |
| `select(['id', 'title as name'])` | `select((n) => ({ id: n.id, name: n.title }))` |
| `selectAll('users')` beside other columns | `...all(u)` in `select()` |
| `executeTakeFirst()`, `executeTakeFirstOrThrow()` | `first()`, `firstOrThrow()` |
| `where('user_id', '=', id)` | `where((n) => n.user_id.eq(id))` |
| `where('views', '>=', 10)` | `where((n) => n.views.gte(10))`, and `ne`, `lt`, `lte`, `gt` |
| `where('id', 'in', ids)`, `where('id', 'not in', ids)` | `where((n) => n.id.in(ids))`, `where((n) => n.id.notIn(ids))` |
| `where('body', 'is', null)`, `where('body', 'is not', null)` | `where((n) => n.body.isNull())`, `where((n) => n.body.isNotNull())` |
| `whereRef('views', '>', 'user_id')` | `where((n) => n.views.gt(n.user_id))` |
| `$if(term !== undefined && term !== null, …)` | `whereIf(term, …)` |
| `eb.or([…])`, `eb.not(…)` | `or(…)`, `not(…)` |
| `orderBy('updated_at', 'desc')` | `orderBy((n) => n.updated_at, 'desc')` |
| `selectFrom('notes').innerJoin('users', 'users.id', 'notes.user_id')` | `from({ n: 'notes' }).innerJoin({ u: 'users' }, ({ n, u }) => u.id.eq(n.user_id))` |
| `selectFrom('notes').groupBy('user_id')` | `from({ n: 'notes' }).groupBy(({ n }) => n.user_id)` |
| `eb.fn.countAll<number>()` | `fn.count()` |
| `eb.fn.sum('views')`, `eb.fn.max('views')` | `fn.sum(n.views)`, `fn.max(n.views)` |
| `eb.fn.coalesce('body', eb.val(''))` | `coalesce(n.body, '')` |
| `eb.exists(…)` | `exists(…)` |
| `with('profile_links', …)` | `related(u, 'profile_links', …)` in `select()`, under a key you choose |
| `withCount('profile_links')` | `countOf(u, 'profile_links')` in `select()` |
| `whereHas('profile_links')`, `whereDoesntHave(…)` | `where((u) => has(u, 'profile_links'))`, `not(has(…))` |
| `withRelation(…)` | `many(query)` or `one(query)` |
| `` sql`…`.execute(db) `` | `` db.rows(sql`…`) ``, or `` db.run(sql`…`) `` for a write |
| `paginate(db, query, …)`, `cursorPaginate(query, …)` | `paginate(query, …)`, `cursorPaginate(query, …)` of this entry point |
| `union(query)`, `unionAll(query)`, `intersect(query)`, `except(query)` | `union(() => query)` and so on, with the same names in both |
| `db.with('recent', (db) => query)` | [`db.cte('recent', (db) => query)`](#naming-a-query) |
| `db.withRecursive('tree', …)` with a `union` | [`db.recursiveCte('tree', { start, next })`](#trees) |
| `forUpdate().skipLocked()` | `forUpdate({ skipLocked: true })` |
| `stream()`, `execute({ signal })` | `stream()`, `rows({ signal })` or `run({ signal })` |
| `insertInto('notes').values(row).execute()` | `insertInto('notes').values(row).run()` |
| `insertInto('notes').values(row).returning('id').execute()` | `insertInto('notes').values(row).returning((n) => ({ id: n.id })).rows()` |
| `onConflict((oc) => oc.column('email').doUpdateSet({ name }))` | `onConflict((u) => u.email).doUpdate(() => ({ name }))` |
| `onConflict((oc) => oc.column('email').doNothing())` | `onConflict((u) => u.email).doNothing()` |
| `onDuplicateKeyUpdate({ name })` on MySQL | `onConflict((u) => u.email).doUpdate(() => ({ name }))` |
| `updateTable('notes').set(values).where('id', '=', id).execute()` | `update('notes').set(values).where((n) => n.id.eq(id)).run()` |
| `set((eb) => ({ views: eb('views', '+', 1) }))` | `` set((n) => ({ views: sql<number>`${n.views} + 1` })) `` |
| `deleteFrom('notes').where('id', '=', id).execute()` | `deleteFrom('notes').where((n) => n.id.eq(id)).run()` |
| `numUpdatedRows`, `numDeletedRows` of the result | the number that `run()` gives |
| `db.transaction().execute(async (trx) => …)` | `connections.transaction(async () => …)`, see [transactions](transactions.md#running-a-transaction) |
| `secret(eb, 'token_hash')` | `t.token_hash.reveal()` |
| `secretEquals(eb, 'token_hash', hash)` | `t.token_hash.equalsHash(hash)` |

A `$if` that tests only for `undefined` lets `null` through. Its query then compares with NULL and finds nothing. `whereIf()`
leaves the condition out for `null` too, so you get every row. Where `null` can arrive, keep `where()` and handle `null` yourself.

> [!WARNING]
> A repository's `query()` leaves soft-deleted rows out and keeps the conditions of an override. `databaseOf(this.db)` and
> `this.db.from('notes')` do neither, so never replace `this.query()` by one of them. For a join or a `groupBy()`, read
> `this.query()` [like a table](#moving-a-class).
> `withRelation()` leaves deleted rows out too. `many()` and `one()` do not, so write the condition into their query.

A query refuses the expressions of the other builder. Each entry point has its own `sql`.

### Moving a class

This repository uses Kysely's builder:

```ts title="modules/notes/NoteRepository.ts"
import { Repository } from '@marmeon/database';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;

  latestOf(userId: number) {
    return this.query()
      .select(['notes.id', 'notes.title'])
      .with('user', (user) => user.select('name'))
      .where('user_id', '=', userId)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(10)
      .execute();
  }

  totals(userId: number) {
    return this.query()
      .select((eb) => [eb.fn.countAll<number>().as('notes'), eb.fn.count<number>('body').as('written')])
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow();
  }

  async pin(id: number): Promise<boolean> {
    const result = await this.db
      .updateTable('notes')
      .set({ pinned: true })
      .where('id', '=', id)
      .where('pinned', '=', false)
      .executeTakeFirst();

    return result.numUpdatedRows === 1n;
  }
}
```

Change the import, and then each query that the compiler names. The callers stay as they are, because the methods return the same
rows:

```ts title="modules/notes/NoteRepository.ts"
import { related, Repository } from '@marmeon/database/query';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;

  latestOf(userId: number) {
    return this.query()
      .where((n) => n.user_id.eq(userId))
      .orderBy((n) => n.updated_at, 'desc')
      .orderBy((n) => n.id)
      .limit(10)
      .select((n) => ({
        id: n.id,
        title: n.title,
        user: related(n, 'user', (user) => user.select((u) => ({ name: u.name }))),
      }))
      .rows();
  }

  totals(userId: number) {
    return this.query()
      .where((n) => n.user_id.eq(userId))
      .select((n, fn) => ({ notes: fn.count(), written: fn.count(n.body) }))
      .firstOrThrow();
  }

  async pin(id: number): Promise<boolean> {
    const changed = await this.db
      .update('notes')
      .set({ pinned: true })
      .where((n) => n.id.eq(id))
      .where((n) => n.pinned.eq(false))
      .run();

    return changed === 1;
  }
}
```

The compiler does not name everything that changes. In a moved class, `update()`, `tryUpdate()`, `delete()`, `forceDelete()` and
`restore()` keep to [the rows of `query()`](#which-rows-it-has). A write through `this.db`, such as the one in `pin()`, does not.
A few methods [differ](#differences).

`this.query()` has no join and no `groupBy()`. Read it like a table, and you keep its rows. A `groupBy()` starts the same way:

```ts
this.db
  .from({ n: this.query() })
  .innerJoin({ u: 'users' }, ({ n, u }) => u.id.eq(n.user_id))
  .select(({ n, u }) => ({ id: n.id, author: u.name }))
  .rows();
```

This form refuses a [lock](#locking-rows), and it gives no [relations](#relations) and no [secret columns](#secret-columns). For a
join that needs one of them, start with `this.db.from({ n: 'notes' })`, and write the condition on `deleted_at` and those of an
overridden `query()` yourself.

A class that asks for `Database` moves in the same way. `Database<'notes'>` of this entry point sees the same tables, and it takes
no [whole statement](#whole-statements), as ``sql`…`.execute(db)`` does not compile with `Database<'notes'>` of
`@marmeon/database`. Other classes can stay on Kysely's builder. [One transaction](#both-kinds-together)
holds the writes of both.

### Moving one query

The class keeps its import. `databaseOf(this.db)` gives one method this builder:

```ts title="modules/notes/NoteRepository.ts"
import { Repository } from '@marmeon/database';
import { databaseOf } from '@marmeon/database/query';

export class NoteRepository extends Repository<'notes'> {
  static table = 'notes' as const;

  pinnedOf(userId: number) {
    return databaseOf(this.db)
      .from('notes')
      .where((n) => n.user_id.eq(userId))
      .where((n) => n.pinned.eq(true))
      .where((n) => n.deleted_at.isNull())
      .rows();
  }
}
```

The condition on `deleted_at` stands there because the table has `softDeletes()`. Repeat the conditions of an overridden
`query()` there too. In a class that holds a `Database<'notes'>` of `@marmeon/database`, `databaseOf()` keeps the boundary of the
module, so it sends no [whole statement](#whole-statements).

### What you write with `sql`

- There is no `like()`. [`contains()`](#conditions) finds a text anywhere and needs no pattern. For the start of a text, or for exactly the
  rows your pattern finds today, keep `like`: ``where((n) => sql<boolean>`${n.title} like ${pattern}`)``. Add `escape '!'` only
  where your code escapes the text in the pattern with `!`, as [text from a request needs](queries.md#writing-queries). On
  SQLite, `contains('ä')` also finds `Ä`, and `lower(title) like '%ä%'` does not.
- Arithmetic, `case`, `avg` and the functions of your database stand in [`sql`](#your-own-sql).
- `fn.sum()` takes a column. To count the rows of a condition, give `count()` a `case`:
  ``fn.count(sql`case when ${n.views} > ${10} then 1 end`)``.
- An insert of what a query finds, and an update that joins another table, are [whole statements](#whole-statements).

> [!WARNING]
> `doUpdate()` has no `where()`. Do not leave out the condition of a `doUpdateSet(…).where(…)`: the upsert would change rows that
> it leaves alone today. Write it as a [whole statement](#whole-statements) and send it with `db.run()`.

### What is different

- `paginate()` takes the query first and no `db`.
- NULL comes last going up and first going down [on every database](#order-and-pages). Kysely's builder leaves that to the
  database. SQLite and MySQL do the opposite. To keep their order, pass `{ nulls: 'first' }`, or `{ nulls: 'last' }` for `'desc'`.
- The builder refuses a value that does not fit its column before it sends the query, such as text for a number or a time without
  a zone. It refuses `null` and `undefined` in a comparison too. Only a write refuses a text that is too long.
- Text that is no UUID gives a `TypeError` for a UUID column. On SQLite and MySQL, Kysely's builder finds no row for it. Check an id from a
  URL first, or use `find()` or `findByRouteKey()`, which [check the format](queries.md#reading).
- An empty list is fine in a read: `in([])` finds no row, and `notIn([])` finds every row.
- An update or a delete [needs a condition](#which-rows), or `all()`. `notIn([])` alone is none.
- `onDuplicateKeyUpdate()` updates on a conflict with any unique key. `doUpdate()` changes
  [only the row of your key](#the-row-that-changes). Where another unique key holds a value and your key finds no row, it throws.
- `fn.sum()` of whole numbers is a number on every database. `eb.fn.sum()` gives text on MySQL, and on Postgres for a
  `bigInteger()` column.
- The types of `fn.sum()`, `fn.min()` and `fn.max()` without a group include `null`, which they give when there is no row.
- On SQLite, the builder compares a time by its instant and not as text.
