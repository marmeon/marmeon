# Query Builder

## Introduction

This experimental query builder reads your app's tables, and names every column as a value.

> [!NOTE]
> The entry point `@marmeon/database/query` is experimental. It can change in any minor version, see
> [what is public API](releases.md#what-is-public-api).

A callback gets the columns of a table, and you call a method on the column you mean. The builder reads with `select()`,
`where()`, joins, `orderBy()`, `limit()` and `offset()`.

Everything this page does not show is written with [queries](queries.md#writing-queries), which stays the standard way. That
includes pagination helpers, `distinct`, groups and aggregates, subqueries and `exists`, `union`, common table expressions, row
locks, streaming, `or`, `sql`, relations and writes.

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

`Database<'notes'>` reads the tables of the `notes` module and the tables other modules expose. A secret column of an exposed
table cannot be read there. This is a boundary of types, like the [module boundaries](queries.md#module-boundaries) of the
other builder. The connection is the same.

Both read the default connection. A statement joins an open [transaction](transactions.md#transactions-you-control-yourself),
so you do not pass a handle around.

`databaseOf()` gives you this builder elsewhere:

| Call | Reads |
| --- | --- |
| `databaseOf(connections, 'reporting')` | the connection of that name |
| `databaseOf(trx)` | inside the transaction of that handle |
| `databaseOf(this.db)` | on the connection a class holds already, such as a repository |

```ts
import { Connections, databaseOf } from '@marmeon/database/query';

export function salesOf(connections: Connections) {
  return databaseOf<{ sales: { id: number; total: string } }>(connections, 'reporting').from('sales').rows();
}
```

`databaseOf(connections)` without a name, or with `undefined`, reads the `default` connection.

`databaseOf()` refuses these when you call it:

- a connection name that is not configured;
- a name that is no text;
- a name next to a handle, which is on one connection already;
- a handle without Marmeon's plugins, such as `infrastructure()` or `withoutPlugins()`;
- a handle with another plugin, such as `withSchema()` or the `db` of a `schema.data()` step;
- anything that is no `Connections`, connection or transaction.

A query on the handle of a finished `connections.transaction()` throws `TransactionFinishedError` and sends nothing.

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

A query sends nothing until you call `rows()`, `first()` or `firstOrThrow()`. Awaiting a query itself is a compile error, and a
`TypeError` when it runs.

`firstOrThrow()` is for a query that always finds a row. Without one it throws a plain `Error`, which answers a request with 500.
Use `first()` when a row can be missing.

The builder adds no filter. A table with `softDeletes()` also returns its deleted rows, so add the condition yourself:

```ts
const live = db.from('notes').where((n) => n.deleted_at.isNull());
```

On a connection Marmeon manages, a table your migrations did not create with `schema.create()` is refused, also one made with
raw SQL. Read it with [`withTables` of the other builder](queries.md#module-boundaries). A connection with `managed: false`
reads its tables from the database.

A method may return the query itself, without an annotation. A function that is generic over the table cannot, in a project that emits
declarations. A helper that takes any finished query is typed by
`SelectQuery<Row>`, where `Row` is the type of a row:

```ts
import type { SelectQuery } from '@marmeon/database/query';

export const firstTwo = <R>(query: SelectQuery<R>) => query.limit(2).rows();
```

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

`innerJoin`, `leftJoin`, `rightJoin` and `fullJoin` take one alias for one table and a condition for `on`. An alias is used once,
in any letter case. The columns of a table that a join can leave out are nullable in the type. MySQL has no full join, so
`fullJoin` is refused there when the query runs.

## Order and pages

`orderBy()` takes a column or a condition, and `'asc'` or `'desc'`. NULL counts as the largest value on every database: it comes last going up
and first going down. `{ nulls: 'first' }` or `{ nulls: 'last' }` places it:

```ts
db.from('notes')
  .orderBy((n) => n.title, 'asc', { nulls: 'first' })
  .orderBy((n) => n.id)
  .limit(20)
  .offset(40);
```

`limit()` and `offset()` take a whole number from 0. Only an order that leaves no two rows equal is stable, and without one
pages can repeat or skip rows. End it in the primary key, and with joins in the primary key of every table in the query. For pages
with totals or cursors, use [pagination](pagination.md) with the other builder.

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

A query that names a secret column without `reveal()` or `equalsHash()` is refused with error D9 before it is sent. That holds in
every position, also when a cast or data from outside names the column. `orderBy()` takes neither `reveal()` nor `equalsHash()`,
because the order of the rows tells what a secret holds.

> [!WARNING]
> Rows without `orderBy()`, and rows that tie in one, may come back in the order of a secret column that has an index. Only an
> order that leaves no two rows equal hides it: end it in the primary key, and with joins in the primary key of every table in
> the query.

The check covers what you name through columns. It does not stop code in the same process that patches built-ins, publishes
another schema or uses the connection directly. A connection with `managed: false` knows no secret column, so every column of it
is readable.

## Database differences

The databases do not compare everything alike:

- On Postgres, `<` and the order of text follow the collation of the database.
- On a MySQL connection with `managed: false`, `eq`, `ne`, `<`, `<=`, `>`, `>=`, `in` and `notIn` follow the collation of the
  column. `contains` does not.
- On SQLite and MySQL a UUID is kept as text. `eq` and `in` find it in capitals and in lower case. A UUID stored in mixed case is
  found only in that form.
- On SQLite, a comparison of times goes by the instant, while the order takes the stored text. A column that holds times in
  several forms sorts by its text.
- On SQLite, a stored text that does not start with a date (`YYYY-MM-DD`) is no time and matches nothing.
- On SQLite, fractions finer than milliseconds are cut. Rows of one millisecond compare as equal, but the order still
  tells them apart, so a page by time and key needs times stored in milliseconds.
- On a Postgres or MySQL connection with `managed: false`, a column that keeps microseconds is read in milliseconds. A value you
  just read may not equal its row.
- On MySQL, `contains` also finds `İ` and the Kelvin sign for `i` and `k`.
- MySQL 8.4 cuts a text off at U+023A or U+023E before `contains` searches it, so what follows is not found there.

## Moving a query

You can move one query at a time. `databaseOf(this.db)` gives this builder inside a repository:

| With [Kysely's builder](queries.md#writing-queries) | With this builder |
| --- | --- |
| `selectFrom('notes').selectAll().execute()` | `from('notes').rows()` |
| `executeTakeFirst()` | `first()` |
| `where('user_id', '=', id)` | `where((n) => n.user_id.eq(id))` |
| `$if(term !== undefined && term !== null, …)` | `whereIf(term, …)` |
| `secret(eb, 'token_hash')` | `t.token_hash.reveal()` |
| `secretEquals(eb, 'token_hash', hash)` | `t.token_hash.equalsHash(hash)` |

With `null`, a `$if` that tests only `undefined` compared with NULL and found nothing. `whereIf()` leaves the condition out
instead, and returns every row. For such a condition, keep `where()` and handle `null` yourself.

> [!WARNING]
> A repository's `query()` leaves soft-deleted rows out, and `databaseOf(this.db)` does not. Never replace `this.query()` by it.

The expressions of one builder are refused in the queries of the other.
