# Query Builder

## Introduction

This experimental query builder reads your app's tables, and names every column as a value.

> [!NOTE]
> The entry point `@marmeon/database/query` is experimental. It can change in any minor version, see
> [what is public API](releases.md#what-is-public-api).

A callback gets the columns of a table, and you call a method on the column you mean. The builder reads with `select()`,
`where()`, joins, groups, subqueries, [relations](#relations), `orderBy()`, `limit()` and `offset()`. [`sql`](#your-own-sql) writes a part it has no method
for, or a whole statement.

Everything this page does not show is written with [queries](queries.md#writing-queries), which stays the standard way. That
includes pagination helpers, streaming and writing through relations, and typed methods for `union`, common table expressions, row locks and writes.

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

`all()` takes the columns of a table. Of a query that is [read like a table](#subqueries), name each column.

A query sends nothing until you call `rows()`, `first()` or `firstOrThrow()`. Awaiting a query itself is a compile error, and a
`TypeError` when it runs.

`firstOrThrow()` is for a query that always finds a row. Without one it throws a plain `Error`, which answers a request with 500.
Use `first()` when a row can be missing.

`from()` and the joins add no filter. A table with `softDeletes()` also returns its deleted rows, so add the condition yourself.
Only a [relation](#relations) leaves them out.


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
  `RangeError` there.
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
type:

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
| `exists(query)` | a query with a `select()`, or over one table | whether it finds a row |
| `n.user_id.in(query)` | a query of one column | whether the value is among them |
| `query.asValue()` | a query of one column and at most one row | that value, or `null` |
| `from({ s: query })`, `leftJoin({ s: query }, …)` | a query with a `select()`, or over one table | its columns, as `s.name` |

`asValue()` takes a query that cannot find a second row: an aggregate without `groupBy()`, or `limit(1)`. Another one is refused.
`in()` and `asValue()` also take a query over one table without `select()`, if the table has one column that can be read.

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
tables it sees.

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

`limit()` and `offset()` take a whole number from 0. Only an order that leaves no two rows equal is stable, and without one
pages can repeat or skip rows. End it in the primary key, and with joins in the primary key of every table in the query. For pages
with totals or cursors, use [pagination](pagination.md) with the other builder.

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

Each `${…}` is a column, an expression, a query with a `select()` or over one table, another `sql` piece, or a value. A value is always sent as a parameter, so text from
a request cannot become SQL. The type in `sql<string>` is your word: nothing checks it. The row holds what the driver gives, so
a condition in `sql` is `1` or `0` on SQLite and MySQL.

The text itself goes into the query as you wrote it. The builder reads it for one thing only: a piece has to stay a piece. It refuses:

- quotes, a comment or a bracket that is still open where a `${…}` or the end comes, so `'${name}'` is refused: leave out the quotes;
- a bracket that closes one the piece did not open;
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
always counts as larger, so cast it: ``sql`cast(${total} as numeric)` ``.

A list is no value. Use `in()`, or write one `${…}` for each entry. On Postgres, a value that nothing gives a type needs a
cast, such as `cast(${id} as integer)`.

### Whole statements

`db.rows()`, `db.first()` and `db.run()` send a statement you write yourself, such as a `union`, a common table expression or a
write:

```ts
const found = await db.rows(sql<{ id: number; kind: string }>`
  select id, 'note' as kind from notes where user_id = ${userId}
  union all
  select id, 'draft' as kind from drafts where user_id = ${userId}
`);

const pinned = await db.run(sql`update notes set pinned = ${true} where user_id = ${userId}`);
```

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
every position, also when a cast or data from outside names the column. `orderBy()`, `groupBy()`, `distinct()` and the functions
`count`, `sum`, `min` and `max` take neither `reveal()` nor `equalsHash()`, because an order, a group or a comparison of the rows tells
what a secret holds. A query that another one reads like a table can select what `equalsHash()` gave, and outside it is a
plain condition: whoever asks holds the hash.

A count or a sum over rows that `reveal()` chose tells about the secret too. That holds for a `reveal()` in `where()`, in an `on`,
or in a query read like a table. You can select such an aggregate, but `orderBy()` and `distinct()` refuse it, and a query that
reads it like a table cannot name it. Select the counts and sort them in your code. An aggregate that you write in the text of
`sql` is not seen. Nor is a plain column of a row that `reveal()` chose marked, not even where the join makes it equal to the secret.

A [relation](#relations) never holds a secret. `related()`, `many()` and `one()` take neither `reveal()` nor `equalsHash()`: not in what
they select, and not in a condition, an order or a query inside them. Read the column with a query of its own. `countOf()` and `has()` take
both, and with `reveal()` the number and the answer tell about the secret. You can select them and use them in `where()`, but not in
`orderBy()`, `groupBy()`, `distinct()` or an aggregate, and a query that reads them like a table cannot name them.

A query that another one reads like a table keeps its secrets: what `reveal()` gave inside is a secret column outside, and needs
`reveal()` again. The types cannot carry that through a comparison, such as `token.reveal().eq(…)`, or through `sql` around a
revealed column, so such a column cannot be read from another query: that is refused when the query runs. Select the column itself
with `reveal()` inside, ask with `reveal()` again outside, and compare or compute there. In the same way, `reveal()` in the `on` of
an outer join inside such a query marks all its columns, also plain ones, so keep it out of that `on`.

> [!WARNING]
> Rows without `orderBy()`, and rows that tie in one, may come back in the order of a secret column that has an index. Only an
> order that leaves no two rows equal hides it: end it in the primary key, and with joins in the primary key of every table in
> the query.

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
| `selectAll('users')` beside other columns | `...all(u)` in `select()` |
| `executeTakeFirst()` | `first()` |
| `where('user_id', '=', id)` | `where((n) => n.user_id.eq(id))` |
| `$if(term !== undefined && term !== null, …)` | `whereIf(term, …)` |
| `eb.or([…])`, `eb.not(…)` | `or(…)`, `not(…)` |
| `eb.fn.countAll<number>()` | `fn.count()` |
| `eb.exists(…)` | `exists(…)` |
| `with('profile_links', …)` | `related(u, 'profile_links', …)` in `select()`, under a key you choose |
| `withCount('profile_links')` | `countOf(u, 'profile_links')` in `select()` |
| `whereHas('profile_links')`, `whereDoesntHave(…)` | `where((u) => has(u, 'profile_links'))`, `not(has(…))` |
| `withRelation(…)` | `many(query)` or `one(query)` |
| `` sql`…`.execute(db) `` | `` db.rows(sql`…`) `` |
| `secret(eb, 'token_hash')` | `t.token_hash.reveal()` |
| `secretEquals(eb, 'token_hash', hash)` | `t.token_hash.equalsHash(hash)` |

With `null`, a `$if` that tests only `undefined` compared with NULL and found nothing. `whereIf()` leaves the condition out
instead, and returns every row. For such a condition, keep `where()` and handle `null` yourself.

> [!WARNING]
> A repository's `query()` leaves soft-deleted rows out, and `databaseOf(this.db)` does not. Never replace `this.query()` by it.
> `withRelation()` leaves them out too, and `many()` and `one()` do not: write the condition into their query.

The expressions of one builder are refused in the queries of the other, and each entry point has its own `sql`.
