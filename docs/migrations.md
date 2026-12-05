# Migrations

## Introduction

Migrations are the history of your database's schema, kept as code next to the module that owns the tables. Each one changes the
schema a step forward and knows how to take that step back. Everyone who checks out the app runs the same steps, and your table
types are generated from them.

```ts title="modules/notes/migrations/2026_10_01_120000_create_notes_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('notes', (table) => {
      table.id();
      table.foreignId('user_id').constrained().cascadeOnDelete();
      table.string('title', 200);
      table.string('slug', 80).unique();
      table.text('body');
      table.boolean('shared').default(false);
      table.timestamp('published_at').nullable();
      table.timestamps();
      table.index('user_id');
    }),
  down: (schema) => schema.drop('notes'),
});
```

`pnpm marmeon migrate` creates the table. In development it also writes the table's type into `bootstrap/database.d.ts`, so the
next line of code that queries `notes` knows every column.

## Generating migrations

`make:migration` writes a migration into a module:

```sh
pnpm marmeon make:migration create_notes_table --module=notes
pnpm marmeon make:migration add_archived_at_to_notes_table --module=notes
```

The name decides what the file starts with. `create_…_table` creates a table with an id and timestamps. A name that ends in
`_to_…_table`, `_from_…_table` or `_in_…_table` changes that table. Any other name gives an empty migration. The name must be
snake_case, and `--module` must name a module that exists.

The file is named after the time it was made, `2026_10_01_120000_create_notes_table.ts`, and always after the latest migration of every
module under `modules/*/migrations`: the later of now and one second after the newest file name there. Only a newest stamp in the future
with a field out of range (the ranges are in [Registering what a generator writes](package-commands.md#registering-what-a-generator-writes)), or that leaves no room behind it, and a `migrations` folder of another module that cannot be read, are printed as a
warning. The file is then stamped behind its own module's migrations whose stamps are dates, or with now if even that leaves no room. A module lists the folder of its migrations once; the command adds it to the module's `index.ts` when it is missing (or prints the
line when the file has another shape or you pass `--no-register`):

```ts title="modules/notes/index.ts"
import { defineModule } from '@marmeon/core';
import routes from './routes.ts';

export default defineModule({
  name: 'notes',
  migrations: new URL('./migrations/', import.meta.url),
  routes,
});
```

Migrations run in the order of their file names across all modules, character by character, so the timestamp decides. A new file
sorts behind every migration the app has, so a foreign key from one module's table to another's (`bookings.room_id` to `rooms`)
finds the referenced table already created when the migration of the other module is generated later. The rule reads the file names
under `modules/*/migrations`, as `marmeon publish` does; a migrations folder registered anywhere else is seen only by a booted
`migrate`. Two files that two branches generate in the same second get the same stamp, and a branch merged late can bring a file
that sorts before one that has already run: check the order with `migrate:status` before you deploy. On Postgres a file that runs
too early stops with the database's error for a missing table. SQLite accepts the reference and only checks it when rows are written.
Rename a file only before it has run. The starter kit's migrations start with `0001_01_01_` and come before any you write. A `.ts`
or `.js` file in the folder whose name does not fit the pattern stops every migration command with the name it expects, and so do
two migrations with the same name and a module whose `migrations` folder does not exist.

## Migration structure

A migration file exports `defineMigration({ up, down })`. `up` makes the change, and `down` undoes it. Both receive a `Schema` and
**build a plan** with it: each call adds a step and runs nothing. When the migration runs, `migrate` carries out the steps in the
order they were added, all inside the migration's transaction (not on MySQL, except for a migration of row-only steps on `default`, see [MySQL](#mysql)).

| Method | What it adds |
| --- | --- |
| `schema.create(table, build)` | Creates a table. `build` describes its columns and indexes. |
| `schema.alter(table, build)` | Changes a table: new columns, indexes, renamed and dropped columns. |
| `schema.drop(table)` | Drops a table. |
| `schema.dropIfExists(table)` | Drops a table if it is there. |
| `schema.rename(from, to)` | Renames a table. |
| `schema.data(run)` | A change of the data: `run(db, { driver })` is an `async` function, [see below](#changing-the-data). |
| `schema.raw(statement)` | A statement the schema methods do not cover, [see below](#raw-sql). |

`up` and `down` are plain functions: `up: (schema) => { … }`. They are not `async`, and do not `await` anything. A function that
returns a promise is a type error in `defineMigration`, and `migrate` refuses it with error D14 and the name of the file. The
`schema` is closed when the function returns: a call that comes later, from inside a `schema.data()` callback for one, throws
instead of adding a step that would not be part of the plan.

A plan is the same every time it is built. Do not let the time, the environment, a file, the database or a value from another file
decide which steps `up` adds, or what they say: a migration describes one change, and the app has to know what it changed
without running it. Put what depends on the data into a `schema.data()` step.

A migration without `down` cannot be rolled back. A rollback that includes it stops before it undoes anything, with an error that names it.

A migration reaches a table only through the methods of the table description that `create` and `alter` hand to `build`
(`table.string()`, `table.index()`, `table.dropColumn()` …). What it keeps inside is not part of the API.

### Migrations from a package

A module's `migrations` folder belongs to your app, so it has to be in your repository where a review sees every change. It has to
lie, by its real path (after following symlinks), in your app or in its workspace, and no `node_modules` directory may be on the
way below that. Anything else is refused with error D20: by `migrate`, the schema projection and `db:types`, and by every query of
the running app (under `marmeon dev` there is also a warning at startup that the migrations are not watched, and every query still fails with D20).
This covers the folder, each file in it and every entry below it, so a symlink in a subfolder is checked like one at the top.
What is checked is the directory, the files and the entries with their symlinks, not the imports: a migration has to hold its content itself.
An update of a package could change a migration your database has already run, or add a `schema.data()` step, and nothing would
show in your history. A migration file that only re-exports one from a package defeats the purpose, so put the content into the
file. The same goes for a helper that a migration imports: it belongs to your app, and a symlink to one in `node_modules` or outside
the workspace is refused too.
`migrate` also names a migration whose file changed after it ran ([see below](#a-migration-that-changed-after-it-ran)), but it sees only the file, not what the file imports.

The workspace of an app is the directory of its lockfile when that declares one (`pnpm-workspace.yaml`, or `workspaces` in its
`package.json`).
The search for the lockfile stops below the first folder above your app that everyone can write to or that a user other than you, root or the owner of your app owns.
A lockfile behind such a folder does not count, and neither does one planted in it.
A package of your own monorepo is fine, with the lockfile in the root of the monorepo. Without a declaration, or with
the workspace of a tool Marmeon does not read (Deno, Rush, Nx, Lerna), only the app's own directory counts. A package manager that
keeps packages outside the repository (a cache, a global store, `link:` to another repository) puts them out of reach.
A package cache inside the app, such as `DENO_DIR` or Bun's cache directory, is not recognised: keep it outside the app.

Move the migrations into a module of your app **with the same file names** and point `migrations` at them: `migrate` knows what
has run by the file name, so files that are written again under new timestamps would be new migrations. If your module is named
differently from the package's, change the rows of the migrations table once:
`UPDATE migrations SET module = '<your module>' WHERE module = '<package module>'`.

To keep using the package's module without its migrations, take them out of the definition:

```ts
const { migrations, ...rest } = packageModule;
export default defineModule({ ...rest, name: 'permissions' });
```

`rest` is everything else the module brings (providers, routes, commands), so only the `migrations` folder is left behind.

A package of your own monorepo lives outside `node_modules` and is not affected. Only the part of the path below the app's root
is checked, so an app that is itself installed under a `node_modules` still runs.

### Changing the data

A step added with `schema.data()` runs between the steps around it. The usual shape is a column that is added with a default and then
filled with the real values for the rows that are already there:

```ts title="modules/notes/migrations/2026_10_05_090000_add_slug_to_notes_table.ts"
import { defineMigration, sql } from '@marmeon/database';

export default defineMigration({
  up: (schema) => {
    schema.alter('notes', (table) => table.string('slug').default(''));
    schema.data(async (db) => {
      await db.updateTable('notes').set({ slug: sql`'note-' || id` }).execute();
    });
  },
  down: (schema) => schema.alter('notes', (table) => table.dropColumn('slug')),
});
```

A NOT NULL column with a default is added the same way on SQLite and Postgres. On Postgres a column can instead be added nullable and
made NOT NULL after the backfill, so it keeps no default:

```ts
schema.alter('notes', (table) => table.string('slug').nullable());
schema.data(async (db) => {
  await db.updateTable('notes').set({ slug: sql`'note-' || id` }).execute();
});
schema.alter('notes', (table) => table.notNull('slug'));
```

`table.notNull('slug')` makes an existing column NOT NULL, `table.nullable('slug')` lets it hold NULL again. A row that still has NULL in the
column stops the migration with the database's error, and the migration is rolled back (not on MySQL, see [MySQL](#mysql)). SQLite changes no column in place, so `migrate`
refuses a plan with either call on SQLite before running any step, with error D18; use the form with the default there. MySQL refuses both calls before the migration runs too (D18): its `ALTER TABLE` takes the whole column again, so use `schema.raw()` with a `modify column` statement ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)).

`db` is a Kysely connection inside the migration's transaction, so a step that throws rolls back the schema steps before it too (not on MySQL, see [MySQL](#mysql)): there `db` is a transaction of the step alone, and only its rows are undone, unless the migration has row-only steps on `default`, which share one transaction with their record.
Its tables are typed loosely, because a migration runs against the schema of its own time, not the one `bootstrap/database.d.ts`
describes today. The second argument tells the driver, `'sqlite'`, `'pgsql'` or `'mysql'`, for the rare statement that differs.

A data step changes data only. A schema change in it, through the query builder (`db.schema.createTable(…)`) or as raw SQL that
begins with `create`, `alter`, `drop` or `do`, stops with error D4: add it as a step of its own with `schema.create()`,
`schema.alter()` or `schema.raw()`. So does a write to the migrator's own tables through the query builder, wherever it stands in the query (a CTE, a subquery, an `insert … select`), and raw SQL appended to a query that changes the schema. On MySQL the same holds for `migration_interruption`. Raw SQL that names `migrations` or `migration_lock` (also through `sql.id()`, `sql.table()` or an alias), alone or inside a write, stops with D4 as well, and so does a read of them in raw SQL: every word outside a string counts. The query builder may read them. The statement is read as it is sent: compiled by the connection's dialect, with names quoted and escaped, and (on Postgres) a name spelled with `U&"…"` escapes read as the name it is. A `U&"…"` name with a `UESCAPE` clause, or with an escape that cannot be read, counts as naming the migrator's tables.

This is a guard against mistakes, not a sandbox. A connection taken from `db` without its plugins or a query compiled by hand
is not looked into, and a raw statement is read by its words, not parsed. Keep to the query
builder in a data step.

### A data step a generator writes

A generator that writes a migration with a `schema.data()` step writes the whole step into the file: the function that does the work
and the data as they are when the file is generated. The file is what Marmeon records (a checksum of its bytes, [see below](#how-the-migrator-keeps-track)).
It is also what a review reads; what it imports is neither. A helper the step takes from a package,
or data it reads from one when it runs, can change with an update, and a database that is migrated later gets other data than the
one before it, with nothing in the history to say so. The example is the file such a generator writes:

```ts title="modules/notes/migrations/2026_10_05_090000_create_labels_table.ts"
import { defineMigration } from '@marmeon/database';

function tidy(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

const labels: Record<string, string> = JSON.parse('{"__proto__":"  Hidden  ","draft":"Not   published"}');

export default defineMigration({
  up: (schema) => {
    schema.create('labels', (table) => {
      table.id();
      table.string('name').unique();
      table.string('text');
    });
    schema.data(async (db) => {
      const rows = Object.entries(labels).map(([name, text]) => ({ name, text: tidy(text) }));
      await db.insertInto('labels').values(rows).execute();
    });
  },
  down: (schema) => schema.drop('labels'),
});
```

- **A helper is written out as source**, here `tidy`. `fn.toString()` is not a way to get it: it loses the variables the function
  closes over and the types, and a compiler or minifier may have changed the text. If the step needs a helper of a package, the
  generator copies its source into the file.
- **Data is `JSON.parse` of JSON text, not an object literal.** Write the text with `JSON.stringify(JSON.stringify(data))`, which gives
  a quoted string that is valid in the file. In an object literal `{ "__proto__": … }` does not become a key, so a key of that name is
  dropped; `JSON.parse` keeps it as a key of its own. Build `data` in the generator with `JSON.parse` or `Object.fromEntries` too: data built
  with an object literal has lost the key before `JSON.stringify` runs. This matters most for content people typed, where a key or a
  field named `__proto__` is a value like any other.
- **It runs on SQLite and Postgres, and on MySQL once it can be selected.** The callback gets the connection and, as its second
  argument, `{ driver }` (`'sqlite'`, `'pgsql'` or `'mysql'`), for a statement that differs. On MySQL the step is a transaction of its own, or shares the transaction of a migration of row-only steps on `default`, see [MySQL](#mysql).
- **D20 looks at the directory, not at the imports.** A file in a module's `migrations` folder and everything below it has to lie in
  your app or its workspace ([migrations from a package](#migrations-from-a-package)). An `import` of a helper that lies somewhere
  else is not followed, so a migration that imports its content passes the check and still changes with the package. Put the content into the file.

### Raw SQL

`schema.raw()` adds a statement for what the blueprint cannot express, such as an extension or an index over an expression:

```ts
schema.raw(sql`create index notes_title_lower_index on notes (lower(title))`);
schema.raw({ sqlite: sql`…`, pgsql: sql`…`, mysql: sql`…` }); // one statement per driver; SQLite and Postgres skip the step without one
schema.raw({ sqlite: sql`…`, pgsql: sql`…`, mysql: null }); // nothing to run on MySQL, said on purpose
```

The plain form runs the statement on every driver. On MySQL a step in the per-driver form needs the `mysql` key, with a statement or
with `null`: `migrate` refuses a plan whose step has none, before it runs the first migration of the run (and, for `migrate:rollback` and `migrate:reset`, before the first `down()`), with error D18 naming the
migration and the step. `mysql: undefined` counts as no statement: only `null` says nothing runs. MySQL does not run the statement of another driver by chance.

A statement that names one of the migrator's tables stops with error D4 when the plan is built; that is a check of its words, not a
parse. It reads the words outside strings and comments with the lexing of each driver: a quote inside a comment or a quoted name starts no string, and on Postgres the text between `$$` or `$tag$` counts as words, because it may be code. SQLite reads a string as a name where a name is expected (`delete from 'migrations'`), so on SQLite a `'migrations'` in raw SQL is refused too; a value you bind (`${value}`) is not part of the text. It reads a `mysql` statement the way MySQL does: a backslash escapes
a quote in a string, and a `#` starts a comment. A statement with a `/*! … */` or `/*+ … */` comment is read with every word, those in its strings and comments included, because the server may run or skip such a comment by its version. Otherwise Marmeon does not look into the statement, but it looks at the result: a statement that renames or drops a table or
column the migrations know rolls the migration back with error D3 (not on MySQL, see [MySQL](#mysql)) ([what `migrate` checks](#what-migrate-checks-after-each-migration)). A table, view, column or index it creates has no owner, no secret mark
and no timestamp or soft-delete marker, and Marmeon's picture of the schema (below) does not contain it: `selectAll()` of a table it
adds a column to leaves that column out (name it in the query), and `selectAll()` of a table it creates stays `select *`. Use the blueprint, with
`schema.create()`, `schema.alter()` and `schema.rename()`, for everything it can do: only what it describes is known. Changing a table or
column that raw SQL made with `schema.alter()` or `schema.rename()` stops with error D19, because Marmeon would not know the change.

Every migration runs in a transaction (not on MySQL, except a migration of row-only steps on `default`), so `create index concurrently` of Postgres does not work in one. A plain `create index` on a large table blocks writes to it until the index is built.

### What the migrations describe

`Migrator.projection()` computes the schema the migrations describe from their plans alone, without a database and without running
anything: every table with its columns in order, their types, nullability, defaults and secret marks, its unique column sets, indexes
(a [partial index](#partial-indexes) with its `where`, and never as a unique set) and foreign keys (with `onDelete` and `inverse`), the lists of `oneOf()` and the checks of `check()`, its `timestamps()`, `softDeletes()` and `notPivot()` marks and the module that created it. Each column's type is kept for SQLite, Postgres and MySQL; on MySQL a `text()` column is a `varchar(768)` when the same blueprint puts it in a key, and an index that a later `alter()` adds to a `text()` column does not change its type. It
replays the migrations in the order of their names, and applies the steps of each as `migrate` runs them: in an `alter`, dropped indexes first, then dropped checks, renamed columns, new columns, `notNull()`
and `nullable()` changes (by the column's name after the renames), new checks, new indexes, retired columns and last the dropped columns. A retired column stays in it, marked, and is left out of everything Marmeon derives from it except the secret marks. `schema.raw()` and
`schema.data()` steps change nothing in it. `migrate` computes it before it runs the first pending migration, so a plan it cannot hold stops the run
at once. Error D19 stops a table name that two migrations create without a `drop` between them, a column added twice, and a change of a table or column
no migration created with the blueprint (`alter`, `rename`, `renameColumn()`, `notNull()`, `nullable()`, or an index on it, or a column in the `where` of an index); dropping such a table is allowed.

`projection()` returns a copy: changing it changes nothing for the app's connections, which keep working with their own.

A table name with a dot names a table together with its schema or database, and the migrations do not describe such a table. In an `up()`, `schema.create()` and the new name of `schema.rename()` refuse it with error D31 before any statement runs: use a name without a dot. `drop()` and `dropIfExists()` still accept one, for a table of another tool; `alter()` and the old name of `rename()` of such a table end in error D19, since the migrations do not know it. A `down()` is not checked against the migrations, so `create()`, `alter()` and `rename()` accept a name with a dot there, except a `oneOf()` change of such a table, which ends in error D19 as it does for any table the migrations do not know.

Tables that nothing in the migrations creates, such as a table another tool made in the same database or one that raw SQL made, are not
in it, and neither are their columns. Create a table with `schema.create()` when Marmeon is to know it.

The projection is kept in `.marmeon/schema.json` (not committed, like the other files in `.marmeon/`), so a process does not import every
migration to learn it. `marmeon build` always computes it from the migrations and writes it over the file. Anything else that asks the
migrator for it reads the file only while it fits: it records the SHA-256 of every migration file and the version of `@marmeon/database`,
and is used only when all of them are the ones now present; otherwise the projection is computed again and written back where the
directory allows. The hash covers the migration file itself, not what it imports: a migration is self-contained and its plan the same on
every run (no time, no environment), so the file is all that can change it. [Deploying](deployment.md#building-and-starting) has the details.

The app's connections use the projection as their schema: its secret columns, soft deletes, timestamps and relations are the ones
the query builder works with, and it needs no query on the database for them. A process that serves requests loads it the same way
(the file while it fits, otherwise computed, kept in memory when the directory cannot be written), and the migrator that runs in
a process hands its own to that process's connections. [How the migrator keeps track](#how-the-migrator-keeps-track) says what
the app checks against the database. A table the projection does not know, such as one raw SQL or another tool made, passes through
the query builder as it is: no secret column, soft delete or timestamp mark applies to it.

## How the app knows its schema

The migrations are the one source, and the database holds none of what they say. The app computes a
[projection](#what-the-migrations-describe) from the migration files and keeps it in `.marmeon/schema.json`, a cache that `marmeon build`
writes fresh. [Table types](queries.md#table-types) shows the same schema as the committed `bootstrap/database.d.ts`, the one place that
lists the current definition of every table. The database holds only `migrations` and, on SQLite, `migration_lock`. On MySQL it also holds `migration_interruption`. The framework's
own tables (`jobs`, `sessions`, …) are ordinary tables that your migrations create. [How the migrator keeps track](#how-the-migrator-keeps-track)
has the states the app can find the database in, [what `migrate` checks](#what-migrate-checks-after-each-migration) the checks around
each migration, and [deploying new migrations](#deploying-new-migrations) what a release with new migrations does to a running app.
A table the projection does not know passes through the query builder unguarded, see [what the migrations describe](#what-the-migrations-describe).

## Running migrations

| Command | What it does |
| --- | --- |
| `marmeon migrate` | Runs every pending migration, in one new batch. |
| `marmeon migrate --interrupted=retry\|done` | MySQL only. Ends the refusal of [a migration that stopped halfway](#a-migration-that-stopped-halfway) after you undid (`retry`) or finished (`done`) it by hand. |
| `marmeon migrate:status [--json]` | Lists every migration, with its batch or `Pending`. See [status](#status). |
| `marmeon migrate:rollback` | Undoes the last batch. `--step=3` undoes the last three migrations instead, whatever their batch. |
| `marmeon migrate:reset` | Undoes every migration. |
| `marmeon migrate:fresh` | Drops every view and table and runs every migration again. On Postgres it also drops the functions, procedures, aggregates, standalone types (enum, domain, range, composite) and sequences no column owns, in the schemas of your tables and the current schema. Extensions stay, and so do objects in other schemas and the functions, types and sequences another role owns. A table of another role is dropped by a superuser and stops the command otherwise. `--seed` runs the [seeders](seeding.md) afterwards. |

**Each migration runs in a transaction of its own.** SQLite and Postgres both roll back a schema change, so a migration that fails
leaves no half-changed table behind, and it is not recorded. The migrations before it in the same run stay done. [MySQL](#mysql) has
no such transaction, except around a migration of row-only steps on `default`.

`migrate` and `migrate:fresh` write the table types afterwards when migrations ran, with `NODE_ENV=development` only. `--no-types`
skips that. `migrate:rollback` and `migrate:reset` do not write them: after a rollback, run `marmeon db:types` to bring the file
back in line. With `NODE_ENV=development`, `migrate` and `migrate:fresh` stop before any step (before `migrate:fresh` drops a table) when `bootstrap/database.d.ts` comes from a newer Marmeon, because they would have to write over it; `--no-types` skips this check. The [repositories and queries](queries.md#table-types) page explains the file.

Run migrations with these commands. `Migrator` is the class behind them: its `status()`, `changed()`, `missing()`, `projection()` and `files()` read and are public, but the methods that run migrations are internal and may change.
To test a migration a generator wrote, run the commands in a test app: see [testing a generated migration](database-testing.md#testing-a-generated-migration).

`migrate`, `migrate:rollback`, `migrate:reset` and `migrate:fresh` take `--wait=<seconds>` (default 60, a whole number; a blank `--wait=` is refused, not 0): how long to wait for another migration to end, see [one migration at a time](#one-migration-at-a-time).

A rollback needs the file of every migration it undoes. One whose file is gone stops it before the first rollback, with an error that names the migration. Before the first rollback, `migrate:rollback` and `migrate:reset` also check the `down()` of every migration they undo for what the driver cannot do (such as a `notNull()` on SQLite), so a refused plan undoes nothing (on MySQL what depends on the tables is checked right before each `down()`, see [what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)).

### One migration at a time

Two containers that start together and both run `marmeon migrate` do not run into each other: the second waits until the first has
finished, finds nothing left to do and exits. `migrate`, `migrate:rollback`, `migrate:reset` and `migrate:fresh` all take the
lock (`migrate:fresh` before it drops anything), `migrate:status` does not.

- **Postgres** holds an advisory lock in a transaction that stays open for the whole run, on a connection of its own, opened from
  the connection's URL and not taken from the app's pool (so `DB_POOL_MAX=1` works). The lock ends with the connection, so a
  process that crashed lets go of it by itself. If that connection ends while a migration runs, the run stops before the next
  migration with exit code 1. A migration checks the lock inside its own transaction, just before it writes its record; between
  that check and the commit a few milliseconds remain in which a lost lock goes unnoticed, and a waiting migration could read
  the list of migrations before the record is committed.
- **MySQL** holds a `GET_LOCK` on a connection of its own, opened from the connection's URL and not taken from the app's pool (so a pool
  of one works). The lock's name carries a hash of the database, because the server's locks are shared by every database on it: a
  migration of another database on the same server does not wait. The lock ends with its connection, so a process that crashed lets
  go of it by itself. Before every migration and after it, Marmeon asks the server whether this connection still holds the lock, and
  the run stops with exit code 1 when it does not. A waiting command reads the holder from `performance_schema`; where the account
  may not read it, the holder is `unknown`. The time it has run since is not known on MySQL.
  The name of the lock is not secret and `GET_LOCK` needs no privilege, so on a server that other accounts share, any of them can take the
  lock of your database and make your migrations wait; the holder it shows is what that account says of itself.
- **SQLite** keeps one row in the table `migration_lock`, with the time of the last sign of life, which every migration
  renews. A row whose process ran on the same host and is gone (a `Ctrl+C`) is taken over at once; any other row nobody has renewed
  for ten minutes belongs to a process that died, and is taken over too, with a warning. A migration that finds its row taken over
  stops before the next one. The table stays after a run, and `migrate:fresh` leaves it alone. Keep it out of your own table lists
  and dumps, like the `migrations` table.

A connection pooler in transaction mode (pgbouncer, the pooled URLs of Supabase or Neon) works too, because the open transaction
keeps the server connection. A server setting `idle_in_transaction_session_timeout` shorter than your longest migration ends that
transaction: the lock is lost, and the run stops before the next migration. Raise it for the role that migrates.

A command that cannot take the lock within `--wait` seconds (`--wait=0`: tries once) stops with exit code 1 and says who holds it:
`[marmeon:D8] Another migration has run since 2026-10-01T12:00:00.000Z (web-1:4242)`, the holder being `hostname:pid` (on MySQL the time is `an unknown time`: `[marmeon:D8] Another migration has run since an unknown time (web-1:4242)`). That wait is the lock's,
not a migration's: raise `--wait` when one of yours takes longer than a minute. `MigrationLockTimeoutError` and
`MigrationLockLostError` are what the commands report.

### MySQL

MySQL cannot be selected yet (see [the database page](database.md#mysql)); this is how its migrations run once it can.

Where this page says a migration is rolled back, that holds for SQLite and Postgres. MySQL commits every schema change as it runs it, so
a migration that changes the schema has no transaction around it and nothing to roll back: the steps that ran stay. A migration of row-only steps on `default` has one (below). What differs:

- **A failed migration leaves what it did, and a marker.** The steps before the one that failed stay in the database, and the migration is not
  recorded. The migrations before it in the same run stay done. D3 (a table or column the migrations say is there is gone) reports the
  difference but undoes nothing. The migration is marked as one that did not finish, and nothing runs on top of it until you resolve that
  ([a migration that stopped halfway](#a-migration-that-stopped-halfway), error D32).
- **A migration of `schema.data()` steps alone on `default` runs in one transaction with its record.** It has no statement that
  commits, so its rows and its record are committed together or not at all: a failure, or a lost migration lock, leaves the rows as
  they were and the migration pending, and the next run does it once. Row-only means `schema.data()` steps, and `schema.raw()` steps with `mysql: null`.
  Its marker is the first statement of that transaction, so a rollback takes it along; a statement that commits on its own (a prepared `drop`,
  a procedure that commits, which the guard of a data step cannot read) commits it with what ran, and the migration stays marked.
- **A `schema.data()` step of a migration that also changes the schema has a transaction of its own.** Its `db` is that transaction: the rows it changes are committed when the
  step ends and undone when it throws, whatever the steps around it did to the schema. A schema change in a data step is refused with
  D4 (a statement that ends the transaction of the step, such as `create`, `alter`, `drop`, `rename`, `truncate`, `lock tables`, `commit` or `rollback`, in raw SQL too: the step does not steer its transaction).
- **The record is made before the first migration.** `migrations` and `migration_interruption` exist from the first run on, so a first migration that fails leaves
  empty tables of both and the tables it made.
- **Starting again after a failed run** is described under [a migration that stopped halfway](#a-migration-that-stopped-halfway). What you
  undo by hand matters: a migration that is run again starts at its first step, so a `schema.data()` step that was committed before the failure
  runs a second time. Write data steps so that running them twice is harmless (`where` the change has not been made, or a value that is set,
  not added to).
- **A migration on a MySQL connection needs a MySQL `default`.** The marker lies beside the record of migrations, which only `default` holds. With
  another driver on `default`, `migrate`, `migrate:rollback`, `migrate:reset` and `migrate:fresh` stop with D29 before they run or drop anything.
- **A migration runs on one connection** of the pool, and the connection goes back when it ends, reset. A temporary table, a
  `@variable`, `foreign_key_checks` or `lock tables` that one migration sets is gone in the next. Write each migration so that it needs
  none of it from another.
- **A raw step needs a `mysql` statement** (or `mysql: null`), see [raw SQL](#raw-sql). `migrate:rollback` and `migrate:reset` check the `mysql` statement of a raw step, and what each step of a plan shows by itself MySQL cannot do, in every `down()` they are to run, before the first. What depends on the tables is checked against the database right before each `down()` runs, so a rollback of several migrations can stop between two: the ones rolled back are out of the record, and another call goes on ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)).
- **Tables are created in the binary collation** `utf8mb4_0900_bin`, which compares byte for byte: `'A'` and `'a'` are two values, in a
  unique index too, as on SQLite and Postgres.
- **A foreign key is a constraint of the table.** MySQL drops a `REFERENCES` written on a column, so Marmeon writes the key as `constraint … foreign key …`.
  `schema.alter()` with `dropColumn()` of a column that has a foreign key is refused before the migration runs ([see below](#what-mysql-refuses-before-a-migration-runs)):
  Marmeon does not drop the key first, so remove it with a `schema.raw()` step (`alter table … drop foreign key …`) before the column goes.
- **A UUIDv7 column exists only when its table is created**, as on SQLite: MySQL refuses to add a column whose default is computed
  from the clock and random bytes. See [UUID keys](#uuid-keys).
- **The default of a `text()` column that stays `longtext`, and of a `json()` column, is an expression**, written in parentheses, because
  MySQL takes no literal there (a `text()` in a key becomes a `varchar(768)` and keeps the literal).
  `useCurrent()` is `(utc_timestamp(3))`: the column holds UTC.

#### A migration that stopped halfway

On MySQL, `migration_interruption` is a table that `migrate` creates beside `migrations`. A row in it means a migration started and has
not finished. That includes a migration that is running now.

`migrate`, `migrate:rollback` and `migrate:reset` write the row before the first statement of every migration or `down()` that sends a statement, except one whose steps
only change rows (`schema.data()`, or `schema.raw()` with `mysql: null`) and that runs on `default`. They remove it in the transaction that records the
migration or takes its record away. A migration of row-only steps writes the row inside its own transaction with its record, so a
rollback leaves none and a statement that commits on its own leaves it. When a migration stops with its row in the table, the command says so with an error line
that names the migration, and the error of the migration follows. The row names the migration, its module, whether it was an `up()` or a `down()`,
the batch, the connection the migration runs on in `connection_name`, the time it started and the process that runs it. A statement the
server refuses before it changes anything still leaves the row, because a marker cannot tell; a check that refuses the migration before its first
statement leaves none. While the row is there, every query of a process that starts or is not ready yet fails with a `MigrationStateError` (D32).
The message names the migration, its `up()` or `down()`, the connection, the time and the process (`owner`). `migrate` without `--interrupted`, `migrate:rollback` and `migrate:reset` run no migration.
A process that was ready before the row appeared keeps answering until it restarts.

Check first that the migration is not running, because the row exists while it runs. `migrate:status` shows only that the row exists, with the migration, the time and the direction: the process that wrote it is the `owner` in the D32 message.
`marmeon migrate --wait=0 --force` (in a protected environment `--force` is needed) prints the holder of the migration lock (D8) while a migration holds it.
With the lock free it stops at the row (D32) and runs nothing. A process that was killed frees the lock while the server may still run
its last statement, so also look at `SHOW PROCESSLIST` on the server for a statement of that migration that is still running, and wait for it. Then two ways lead out, and neither runs a statement of the migration.
Both look at the database first, except `retry` after an `up()`, which meets the checks of the `migrate` run it starts. After a `down()`, `retry` expects the migration to count as ran again and the schema of the migrations that ran to be there,
including what the `down()` dropped, and `done` expects the schema without the migration. After an `up()`, `done` expects the schema with the migration. Anything missing stops the command with D3 and changes nothing.
The migration's file has to exist and has to run on the connection the row names, or the command stops with D32 and changes nothing.

- **`marmeon migrate --interrupted=retry`** after you undid by hand what the migration did. After an `up()` the migration is pending again, and
  the command runs the pending migrations, this one among them, in the order of their names. The row stays until the migration starts again and replaces it,
  so a check that refuses the run (a table the migration creates is still there, D3) leaves the row. A row of a `down()`, or of a migration that is not pending any more (its file is gone, or it is recorded), refuses the run (D32):
  nothing runs then. If a migration that sorts before it starts and stops, its row joins the others, and the next `retry` takes all of them. After a `down()` its record stays, and the command stops after it deleted
the row: run `migrate:rollback` to roll the migration back. Use `retry` when the process died before its first statement too: the schema is
  unchanged then.
- **`marmeon migrate --interrupted=done`** after you finished by hand what the migration did. After an `up()` the command records the
  migration in the batch it belonged to, with the checksum of its file as it is now, and deletes the row in one transaction. After a
  `down()` it deletes the migration's record and the row in one transaction. It stops there: run `marmeon migrate` for the migrations that are pending. Every `--interrupted` call needs the file of the migration, and refuses with D32 when no module has it.

Both take the [migration lock](#one-migration-at-a-time) (`--wait=<seconds>`), and both ask for `--force` in a protected environment like the other
commands that change the database. A `migrations` table with other columns than this release reads is refused with D1, as by the other commands, and so is a row with a direction this release does not know (a newer Marmeon wrote it).
Nothing is changed then. Without a row, the command says that nothing is to resolve, migrates nothing and ends with exit code 1.
`done` resolves the oldest row, one per call. `retry` after an `up()` covers every row of an `up()`: a `retry` run that starts a migration before the retried one and stops
there leaves a row of its own, and the next `retry` takes both. So `retry` means you undid every migration the rows name. `migrate:status` shows the oldest row only: list all of them with
`select name, direction, started_at from migration_interruption order by started_at`, or from the error lines each run printed. A row of a `down()`, or of a migration that is recorded or has no file,
beside the rows of an `up()` refuses `retry` with D32, and nothing changes: resolve that row first: a row of a `down()` with `--interrupted=done` or `--interrupted=retry` when it is the oldest (its migration stays recorded until the `down()` ends, so that is the normal state after a rollback that stopped). Marmeon never leaves a row of an `up()` whose migration is recorded; such a row comes from a hand-edited table, so check the database and delete it by hand.

On a development database, `migrate:fresh` drops every table, the one with the row included, and starts over: it deletes all data.
It is the way out when you do not want to undo anything by hand. In a protected environment (production, or `NODE_ENV` unset) it needs `--force` ([where the app is protected](#where-the-app-is-protected)).

The role your app uses has to see `migration_interruption`. MySQL hides a table a role has no privilege on, and a role that sees
`migrations` and not `migration_interruption` cannot say whether a migration has not finished, so its queries and `migrate:status` fail with D32 as well.
Grant it `select` on the table. If the table has other columns than the ones listed under [how the migrator keeps track](#how-the-migrator-keeps-track), the error is D1.

#### What MySQL refuses before a migration runs

MySQL commits each schema change as it runs it, so a migration that stops half way leaves its first half in place, and running it again fails on
that. Marmeon therefore refuses what MySQL cannot do before a migration sends its first statement, with error D18 (D5 for a name that is too
long). The database stays as it was. It checks in two steps:

- What each step of a plan shows by itself is checked for every pending migration before the first one runs (for `migrate:rollback` and `migrate:reset`, for every `down()` before the first).
- What depends on the tables, or on an earlier step of the same migration (an index on a column that step adds, say), is checked against the database as it is when that migration starts, right before its first statement, so what raw SQL did in an earlier migration counts. The migrations before it have run and are recorded, and running again starts at the one that was refused. A run or rollback of several migrations can therefore stop between two.

What it refuses, and what to do instead:

| The migration | MySQL | Instead |
|---|---|---|
| An index with `where` (a [partial index](#partial-indexes)) | MySQL has no partial indexes. | A plain index, or keep the rule in code. For a unique rule among some rows, add a generated column in raw SQL (`schema.raw()`) that is `NULL` for the other rows, and put the unique index on it. |
| `table.notNull()` or `table.nullable()` in `schema.alter()` | MySQL's `ALTER TABLE` takes the whole column definition again. | `schema.raw()` with a `mysql` statement (`alter table … modify column …`), or a new column and the values copied in a `schema.data()` step. |
| A `json()` or `binary()` column in an index, a unique column or a primary key | MySQL indexes no such column without a prefix length. | Index a `string()` column that holds what you look up. |
| An index on a `text()` column of an earlier step or migration | The column is `longtext`, which no index covers. A `text()` column is `varchar(768)` only when the `create()` or `alter()` that adds it also indexes it. | Add a `string(name, length)` column, copy the values in a `schema.data()` step and index that one. |
| An index wider than 3072 bytes | A `string()` or `uuid()` column of a table Marmeon creates counts four bytes a character (it creates every table in utf8mb4, whatever the default of the database is); a column that `alter()` adds counts the bytes of the character set that is the default of its table now, which raw SQL may have changed, and a table whose character set is not known is not held; `bigint` and `double` count 8, `integer` 4, `date` 3, `timestamp()` 7, `boolean` 1, and `decimal()` the bytes MySQL packs its digits into. A column the database has counts the bytes the catalog reports (a latin1 column one byte a character). A key of exactly 3072 bytes passes, one of 3073 is refused. A column of another type does not count, so the key may be wider than the message says. Two `text()` columns in one index are two `varchar(768)`. | Shorter `string()` columns, or fewer columns in the key. |
| An index over more than 16 columns | MySQL takes 16 at most. | Fewer columns. |
| A name of an index, a check, a foreign key, a table or a column over 64 characters | MySQL refuses it. Marmeon counts characters, not bytes. | A name of your own that fits: `table.index(columns, 'name')`; for the constraint of `oneOf()` or the key of `foreignId()`, a shorter table or column name (`check(name, …)` instead of `oneOf()`). |
| `schema.rename(from, to, { indexes: true })` of a table with a foreign key or a check (also the one of `oneOf()`) whose name starts with `from_` | MySQL renames no foreign key or check. | `schema.rename(from, to)` without `indexes` (the constraints keep their names), or a new table and the rows copied. |
| `schema.rename(from, to, { indexes: true })` that gives an index a name another index of the table has | MySQL does not tell upper and lower case apart in index names. | Drop the other index first, or rename the table without `indexes`. |
| `dropColumn()` of a column that a foreign key holds, or that a foreign key of another table references | MySQL stops with error 1828 or 1829. | Drop the key in a `schema.raw()` step before it (`alter table … drop foreign key …`). |
| `renameColumn()` of a column that a check starts with, that is, whose expression in the catalog begins with the column (also the check of `oneOf()`) | MySQL stops with error 3959. | `dropCheck()` in the same `alter()`, then rename the column, then add the check again in a later `alter()`. |
| `schema.drop()` of a table that a foreign key of another table references | MySQL stops with error 3730 (not when `foreign_key_checks` is off). | Drop the other table first, or the key. |
| `dropIndex()` of the last index that starts with the columns of a foreign key | MySQL stops with error 1553. It removes the index it made for the key itself as soon as another one starts with the same column. | Add an index that starts with the column first, in an earlier `alter()`. |

`schema.rename(from, to, { indexes: true })` on MySQL renames the indexes whose names start with `from_` in the statement that renames the table, so they change together or not at all. It reads the indexes and the foreign keys and checks from the database, so those that raw SQL made count too, and it refuses a new name over 64 characters before it renames the table.

`oneOf(column, values)` in `schema.alter()` works on MySQL: the old constraint is dropped and the new one added in one statement, so no row goes unchecked in between. `table.foreign()`, `table.check()` and `table.dropCheck()` work too.

What depends on the tables is checked against what the database role sees in `information_schema` ([the catalog of MySQL](database.md#the-catalog-of-mysql)): a row that is seen refuses the migration, and where none is seen the server decides. After a `schema.raw()` step Marmeon cannot tell what changed: it checks none of the later steps of that migration against the database (also in the `alter()` of another table) and leaves them to the server. A table the same migration creates is checked for the types of its indexed columns only, and a rename with `indexes: true` is held again right before the rename.

Not held before the migration runs, so the server refuses them with the earlier steps of the migration in place:

- `dropColumn()` of a column that a `check()` names together with other columns (error 3959). A check that names only that column disappears with it on MySQL, and the description of the migrations keeps it.
- `renameColumn()` of a column that a check names but whose expression does not begin with it.
- `dropIndex()` of a unique index that a foreign key of another table references, and `dropIndex()` of the last index of a foreign key after an earlier `alter()` of the same table in the same migration.
- `schema.drop()` of a table that a foreign key references, after a `schema.data()` step of the same migration: the step may have turned `foreign_key_checks` off for the session. A key of another table that points at a table that is not there does not count either.
- Foreign keys and checks that an earlier step of the same migration creates. A rename with `indexes: true` after such a foreign key is refused right before the rename, with the earlier steps in place.
- The constraints of a table that an earlier step of the same migration dropped a column of, and everything about a table that an earlier step renamed, apart from the types of its indexed columns. The index names of a rename count what earlier alters of the table dropped or made (not the indexes MySQL made for a foreign key once an index was made), but not after a `dropColumn()`.
- A foreign key of a table that an earlier step of the same migration created, dropped or renamed, when a table or column it references is dropped.
- A foreign key or a check that the role does not see, and an index on a column of a table the migrations and the role do not know.

### How the migrator keeps track

The migrator keeps the tables below, and the database holds nothing else of what the migrations say:

| Table | Holds |
| --- | --- |
| `migrations` | The migrations that ran, with their batch and the checksum of their file: `id`, `name`, `module`, `batch`, `checksum`. On the `default` connection only. |
| `migration_lock` | SQLite only: the row that [lets one migration run at a time](#one-migration-at-a-time). |
| `migration_interruption` | MySQL only: the migration that started and has not finished, see [a migration that stopped halfway](#a-migration-that-stopped-halfway). Its columns are `batch`, `connection_name`, `direction`, `module`, `name`, `owner` and `started_at`. |

The first `migrate` on a database creates `migrations`. On MySQL it creates `migration_interruption` first. The columns `batch, checksum, id, module, name` are its format: a table with any other
columns (but see below for the form of 0.3) was written by a newer Marmeon (or is another tool's), and every command refuses it rather than guess what the columns mean. The
same holds for the columns of `migration_lock` and of `migration_interruption`. A migration that creates, alters, drops or renames `migrations` or `migration_lock`
stops with a `SchemaError` (D4) before anything runs, and so does a `schema.data()` step writing to them. On MySQL `migration_interruption` is reserved the same way, when the migration is about to run.
On SQLite and Postgres that name is yours. Every other name is the app's,
the framework's own tables (`jobs`, `cache`, `sessions`, …) included. A connection with `managed: false` has neither table, and
the migration commands leave it alone.

**The running app reads nothing but `migrations`.** Which columns are secret, which tables have soft deletes and timestamps, and
the relations come from the [projection of the migrations](#what-the-migrations-describe): a process that serves requests computes it
from the migration files (or reads `.marmeon/schema.json`), and the migrator that runs in a process hands its projection to that
process's connections directly. The database is asked one thing, once, when the first query of a process needs the schema: which
migrations ran.

What the app does with the answer, per connection (`default` decides; the other connections take its state):

| State | When | What happens |
| --- | --- | --- |
| ready | The database has every migration the code has. | Queries run. |
| ahead | The database also has migrations the code does not know: a process of an older release during a deploy. | Queries run, with the schema the code knows: its secret columns, soft deletes and relations. Logged once. See [migrating a running app](#migrating-a-running-app). |
| pending | The database lacks a migration the code has: the app started before `migrate`, or after a rollback. The record in the form Marmeon 0.3 wrote, without `checksum`, counts as lacking too (see below). | **Every** query fails with a `MigrationStateError` (D2) that names the missing migrations, `/up/ready` is red. The database is asked again at most once a second, so the app answers a second after `marmeon migrate` ran, with no restart. A process that was ready before a rollback keeps its schema until it restarts. |
| newer | `migrations` has other columns than this release reads: a newer Marmeon migrated the database. | Every query fails (D1); `migrate`, `migrate:rollback`, `migrate:reset`, `migrate:status` and `migrate:fresh` refuse as well and change nothing. Update `@marmeon/*`. |
| interrupted | MySQL only: `migration_interruption` holds a row: a migration started and has not finished. | Every query of a new process fails (D32), and `migrate` without `--interrupted`, `migrate:rollback` and `migrate:reset` run no migration; `/up/ready` is red. See [a migration that stopped halfway](#a-migration-that-stopped-halfway). |
| unmigrated | The database has tables and no `migrations`: a database that lost it, or another tool's. | Every query fails (D1). For your own database, run `marmeon migrate`: it writes `migrations` and runs every migration, and tables it did not make stay as they are, unknown (see below). For a database another tool manages, set [`managed: false`](database.md#a-database-another-tool-manages). |

It never works as if no column were secret and no row deleted: a code with migrations the database lacks is refused rather than
trusted to have columns that are not there. A connection set to `managed: false` is the exception: it reads the catalog and knows no
secret column, no soft delete and no timestamp. If it has a `migrations` table with the columns Marmeon writes, though, Marmeon
migrates the database after all, and its queries fail (D1) until the option is removed. A `migrations` table of another shape is another
tool's and is read like any other table.

`marmeon db:show` looks at the database as it is, whatever its state. The migrator reads `migrations` with a connection of its own,
so `migrate`, `migrate:status` and `migrate:rollback` work on a database the app refuses. A Postgres role is checked like any other: the
tables are listed from the catalog whatever the role may do with them, so a role without privileges on `migrations` gets "permission
denied" on its queries instead of an app that believes no migration is missing.

`checksum` is `sha256:<hex>` of the migration file as it was when it ran, with `\r\n` read as `\n`, so a checkout with converted line
endings gives the same value. It is a record of what ran, to find out later whether a file that ran has changed; whoever can write to
`migrations` can write a checksum as well, so it detects a change and does not authenticate one. A migration whose `checksum` is `NULL`
is unknown, never changed.

A database from Marmeon 0.3 has `migrations` without `checksum`. The next `migrate`, `migrate:rollback` or `migrate:reset` carries it
over, under the migration lock and in one transaction: it adds the column and writes the checksum of the file as it is now to every
migration that has one (a migration without a file stays `NULL`), and says so. That is the one time a file becomes the reference
without having been checked, and the checksum of a row is never filled in afterwards. A migration that a process of 0.3 runs after that is recorded without a checksum and stays unknown for good. Until then every query of the app fails (D2) as
with a migration that is missing, `/up/ready` is red, and `migrate:status` and `migrate:fresh` read the old form without writing.
A database from Marmeon 0.3 has three tables more, `table_owners`, `secret_columns` and `schema_markers`.
Nothing of this release reads or writes them, and `migrate` leaves them where they are, naming them once per run: a process of 0.3 that
is still running reads them, and 0.3 reads a table that is gone as "no column is secret". Drop them by hand once no process of 0.3 runs.
`migrate:fresh` drops them with everything else.

#### What `migrate` checks after each migration

The projection says which tables and columns the database has now. After every migration (and every `down()`), in its transaction (on MySQL directly after its steps),
`migrate` reads the catalog of the connection the migration ran on and compares:

- A table or column the projection puts on that connection and the database does not have **rolls the migration back** with error D3 (on MySQL it only reports: the steps that ran stay and the migration stays marked, error D32, see [MySQL](#mysql)).
  This is what catches raw SQL that renames or drops a table or column (`` sql`alter table users rename column password_hash to pw` ``): the
  projection would go on to call `password_hash` secret and not know `pw`, which `select pw` would then return. Use `schema.alter()`
  (`renameColumn`, `dropColumn`) and `schema.rename()`, which the projection follows. The check cannot see a rename in raw SQL that
  is followed by a new column of the old name (`rename column password_hash to pw`, then `add column password_hash`): rename secret
  and soft-delete columns only with `schema.alter()` and `schema.rename()`. Raw SQL bypasses the protection.
- Before the first migration of a run, `migrate` makes the same comparison once for the migrations that already ran, so an old mismatch is
  not blamed on the first migration of the run, and refuses a run that would create a table the database has already (`already has the
  table users, which migration … creates — is this the database you mean?`). Nothing has run then, and no record is left behind: `migrations`
  is created in the transaction of the first migration (on MySQL before it, see [MySQL](#mysql)).
- A table or column the database has **beyond** the projection is no error. Raw SQL may add a column, another tool a table, and a newer
  release of the app has migrations this one does not know. `migrate` names them once per connection after the run. `selectAll()` and
  `returningAll()` of a table write out the columns the migrations know, so a column Marmeon does not know is never read by accident, and a
  table Marmeon did not create has no secret columns, soft deletes or timestamps: create what the app reads with `schema.create()`, or
  type a table of another tool with `withTables<…>()` ([queries](queries.md)). Tables of an extension (PostGIS's `spatial_ref_sys`), SQLite's
  own and the leftovers of 0.3 are not named. A framework package can mark the tables and columns it makes on a connection with raw SQL (on
  SQLite, an FTS5 table with its shadow tables), so `migrate` does not name them there either. Marmeon still does not know them, and `db:query` still
  withholds them.

Postgres cuts a table or column name at 63 bytes of the database's encoding without a word. A migration that leaves such a name usually
ends in error D3, and the message names a name over 63 bytes of UTF-8 as the possible cause: use a shorter
name. Creating a table, or a column in the same table, or renaming one, to a name that is cut to one already taken ends in Postgres's own
error instead. The comparison before a run does not name this cause.

The check compares only the names a migration leaves. A longer name that is gone by the end of the migration is not reported when a
step of the same plan made it: the plan holds it under the long name, so a later step of that plan finds it by that name.

A step that names a table, column, index or check constraint by a name Postgres would cut acts on the one that has the first 63 bytes of
the name, which is not the one you named. `drop()`, `dropIfExists()`, `dropColumn()`, `dropIndex()` and `dropUnique()` with such a name end
in error D5 before the first statement of the run, and of the rollback for a `down()`. `rename()`, `renameColumn()`, `dropCheck()`,
`schema.alter()` of such a table, and `notNull()`, `nullable()` and `oneOf()` of such a column end in error D19 in an `up()`, where the
migrations know which tables exist; in a `down()` all of them but `oneOf()` end in error D5. The table and column a foreign key points at (`constrained()`, `foreign()`), and the columns an index covers or filters on with `where`, are asked the same way, in an `up()` and in a `down()`, and end in D5. The exemption is one plan: a step may use a
name when an earlier step of the same migration created it, renamed a table or column to it, or added it. A step on a name that Postgres cuts to the same name as one the plan made withdraws that exemption, because Postgres reads the two as one. Marmeon asks the server where it cuts, in the encoding of the database. For a qualified table the table part and the schema are compared by their cuts, and a name without a schema counts as every schema. A name an earlier migration
gave is not exempt, so use the name as Postgres stored it. For a qualified table name such as `analytics.events`, Marmeon asks the schema
and the table as Postgres reads them, each on its own. Names in `schema.raw()` and in `data()` steps are not checked, and Postgres cuts
them in every statement, so use names of at most 63 bytes for temporary tables and columns too, and test your migrations on Postgres.

The names a migration gives to an index, a check constraint or a foreign key (error D5) are not measured by Marmeon: it asks the server
whether it would cut each one, so the answer is that of the database's own encoding. A name of 40 `é` is 80 bytes in UTF8 and refused,
but 40 bytes in LATIN1 and kept; 22 of them are 66 bytes in EUC_JP and refused. The names of a whole run are asked before its first
migration, and a rollback asks for the names of its `down()`s before the first one runs. The names a table renamed with `indexes: true`
gives are read from the database, so they are asked when that migration runs: on Postgres it rolls back, and the migrations of the run
before it stay. A name the encoding cannot hold ends in D5 too, naming the names it may be.

A migration is also refused, before any migration of the run has started, when the order it runs in gives another schema than the order
of the names. Every other process (the build, the types, the projection file, a second app server) replays the migrations by name, but
the database has them in the order they ran, the pending ones after. A migration with a timestamp older than one that already ran
(a branch merged late) that changes a table the later one changed would leave the two disagreeing; the message names it, and the way
out is to rename the pending file so its name sorts after the other. On a database where that file already ran, change its row in `migrations` to the new name too, or it runs again. Migrations that touch different tables run in either order and
are not affected.

[Error codes D1 to D4](errors.md#server-error-codes) name these cases.

### Migrating a running app

The app knows what the migrations marked, such as [soft deletes](#timestamps-and-soft-deletes) and
[secret columns](#secret-columns), from the [projection of the migration files](#what-the-migrations-describe), not from the
database. A running app and a migration meet in three places:

- **In the process that migrates** (`marmeon migrate`, a test), the migrator hands the schema it leaves to that process's connections as
  each migration commits. While a migration's transaction is open, the other connections keep the schema from before it and do not
  wait for it. The `schema.data()` steps of the migration see the schema as the plan has changed it up to them: a table the plan
  created, with its soft-delete mark, is known to the step that fills it, and to nobody else yet. A run that fails (`migrate`,
  `migrate:rollback` or `migrate:reset`) hands the schema back: the next query of that process compares the migration files with the
  database again, as in a process that starts, instead of trusting a run that did not finish.
- **In another process** that started before `marmeon migrate` ran, nothing changes while it runs: the process keeps the schema of its
  code, and a column the new migrations add is not in it (the state `ahead` in
  [how the migrator keeps track](#how-the-migrator-keeps-track)). A relation, and every `selectAll()` and `returningAll()` of a table
  the migrations created, name the columns the code knows (see [secret columns](#secret-columns)): a column a newer migration adds,
  secret or not, is not in the result of an old process, and a column that migration marks `.secret()` never leaves the database
  through one. A query that names the column itself, or raw SQL, still reads it.
- **In a process whose code is newer than the database**, such as an app that starts before `migrate --force` has finished, or after a
  rollback, every query is refused with a `MigrationStateError` (D2) that names the missing migrations, and `/up/ready` is red, so a load
  balancer sends no request there. The process looks at the database again at most once a second and answers as soon as the migrations
  have run. A process that was ready when a rollback ran keeps the schema it had until it restarts (the process that rolled back
  continues with the schema of the migrations that remain); one started afterwards with the newer code is pending until the next `migrate`.

A query of an old process that names a column a migration dropped fails at the database, as it would anywhere. So does every
`selectAll()`, `returningAll()`, relation and finder of that table, since they name the columns the old code knows, even when that code
no longer uses the column itself: the old process fails rather than answering with a different set of columns. See
[deploying new migrations](#deploying-new-migrations) for what to do.

Reading the whole row of a table as one value (`to_jsonb(users)`, `eb.table('users')` in a function) is refused for the same reason:
the row may hold a column this release does not know. Name the columns.

> [!WARNING]
> `migrate:fresh` drops **every** table of the database, also tables that no migration created, and every table of the other
> connections that migrations run on. Use it on a development database only.

### Deploying new migrations

A release with new migrations goes out in this order:

1. **Run `marmeon migrate --force` once**, in a one-off container or a release job, with the new release's code. Two that run at once
   are safe ([one migration at a time](#one-migration-at-a-time)).
2. **Then roll the processes.** An instance of the new release that starts before step 1 has finished is pending: it refuses every
   query and `/up/ready` is red until `migrate` has finished, and it answers within a second of it.

While the rollout runs, instances of the old release are *ahead*: the database has migrations their code does not know. They keep
their schema, select the columns they know and hide the secret ones they know, and a column or table the new migrations add is
invisible to them. That makes a migration safe for them when it only adds:

- **A new table or index, and a new column that is nullable or has a default, is safe** at any moment.
- **Dropping or renaming a column breaks the queries of the previous release.** Their `selectAll()`, `returningAll()`, relations and
  finders on that table name every column the previous release knows, so they fail for as long as the rollout lasts, even when that
  release no longer uses the column. Dropping or renaming a whole table breaks it the same way. There are three ways to deal with it:
  1. **Accept the risk, knowingly.** Drop or rename in the release that stops using the column. The old instances fail on that table
     until they are replaced; for a short rollout, or a table few requests touch, that can be the right price.
  2. **Retire the column in the release before, and drop it in the next.** `table.retire('column')` changes only what Marmeon knows:
     [see below](#retiring-a-column). The release that retires it stops reading and writing the column while the previous one still
     does, and the release after it drops it with `dropColumn()` when no instance that knows the column is left.
  3. **Stop the previous release's processes before `migrate`**, then run it and start the new release. Nothing old is running when
     the column goes; the price is the downtime between the two.

  A whole table needs no `retire()`: stop using it in one release and drop it in the next.
- **A new `NOT NULL` column** breaks the inserts of an old instance. Add it with a default, or nullable and make it `NOT NULL` with
  `notNull()` only in the release after (Postgres only; SQLite and MySQL refuse `notNull()` with D18, so use the default there).
- **A new secret column** is hidden from old instances, since they select only the columns they know. A query of theirs that names the
  column, or raw SQL, still reads it.

### A migration that changed after it ran

A migration that ran never runs again, so editing its file changes nothing in the database. `migrate` compares the checksum of each
migration that ran with the one of its file now, and says so before it runs the first pending migration (also when none is pending):

```text
2026_01_05_000000_create_accounts_table (accounts) changed since it ran in batch 1.
```

`migrate:rollback` and `migrate:reset` do the same for the migrations they are about to roll back, because the `down()` that runs is the
one of the file as it is now. `migrate:status` prints the warning for every such migration and lists it in `warnings` of its [JSON](#status).
It is a warning only: nothing stops and the exit code stays 0. A migration without a recorded checksum is unknown and never warned of. A
change to a helper that the migration imports is not seen, since the checksum covers the file alone.

To undo it, put the file back as it was and write the change as a new migration. An app can ask for the same answer in code with
`Migrator.changed()`.

The checksum covers the contents of the file, with CRLF read as LF, so a comment counts as a change, a blank line too, even though the schema stays the
same. Only a file that differs in its line endings alone (CRLF against LF) hashes the same. The warning does not tell a comment from a
new column. Take the comment out again, or put the note in the commit message or in the next migration.

### Retiring a column

```ts title="modules/notes/migrations/2026_10_20_100000_retire_legacy_slug_of_notes_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => schema.alter('notes', (table) => table.retire('legacy_slug')),
  down: () => {},
});
```

`retire()` runs no statement. The column stays in the database, and leaves what Marmeon knows of the table: `selectAll()` and
`returningAll()` no longer write it out, relations and finders no longer use it, and `marmeon db:types` leaves it out of
`bootstrap/database.d.ts`, so the code of the retiring release cannot name it. `migrate` does not report it as a column no migration
made, but the check after each migration still expects it in the database until `dropColumn()`, so do not drop it with raw SQL. The release that follows drops it with `table.dropColumn('legacy_slug')`, which runs the
`ALTER TABLE`.

- **A retired secret column stays secret** until it is dropped: a query that names it is still refused (error D9).
- **A retired column cannot be changed.** `renameColumn()`, `notNull()`, `nullable()` and an index on it stop with error D19; only
  `dropColumn()` works. Nor can a primary key, the column of `timestamps()` or `softDeletes()`, or a column another table's foreign
  key references be retired. A foreign key on a retired column and the relation it gave are no longer known; the constraint stays in
  the database until the column is dropped. On MySQL that `dropColumn()` is refused while the key exists: drop the
  key first, see [what MySQL refuses](#what-mysql-refuses-before-a-migration-runs).
- **A fixed default in a unique index is refused.** A column with a `default(value)` or `useCurrent()` default that is in a unique
  index (its own `unique()` or a composite one) gets the same value from every insert of the new release (from those written at the
  same moment, for `useCurrent()`), so the second insert could fail, or a composite index could make the other columns unique on
  their own. Error D19 asks for `table.dropUnique(name)` first, in the same `alter()` or an earlier one. A
  [partial unique index](#partial-indexes) counts the same, because the release still writes the columns of its condition, so a row
  it inserts can fall under the index. The refusal stands unless the migrations prove that no two rows can collide:
  - the default is `null` (`nullable().default(null)`), because a unique index never counts two NULLs as equal;
  - another column of a composite index is retired too, in this `alter()` or an earlier one, and is nullable with no default or a `null` default, so it is NULL in every row;
  - the condition of a partial index is one no row can meet: `null` for a `NOT NULL` column, or a value its `oneOf()` does not list. The columns are judged as they stand when `retire()` runs, and an `alter()` after which the condition could be met (for example `nullable()` on a column of the `where`, or `oneOf()` or `dropCheck()` on it) is refused with D19 until you drop the index. A primary key counts as nullable when it is neither an `id()` nor an `integer()` or `bigInteger()` key, because SQLite lets such a key hold NULL.
- **A foreign key cannot point at a retired column**: `constrained(table, column)` on one stops with error D19.
- **The column has to be nullable or have a default**, because the new release inserts without it and the database must accept
  that. A `NOT NULL` column without a default is refused with error D19 rather than left to fail on the first insert in production.
  On Postgres make it nullable in an earlier migration with `table.nullable('column')`; on MySQL do the same with `schema.raw()` and a
  `modify column` statement ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)); on SQLite, which cannot change a column,
  use the third way above.
- **Retire in the release before the drop, not in the same one.** Marmeon cannot tell which instances still run: the drop has to wait
  until every instance of the release before the retirement is gone.

For an app that ran on Marmeon 0.3, see [how the migrator keeps track](#how-the-migrator-keeps-track).

### While you develop

With `marmeon dev` the server watches the migrations directory of every module. A migration file you add, change or remove is read
again at once, with no restart: the schema of the app is computed from the files again and compared with the database. After you add
a file, every query is refused with the `MigrationStateError` (D2) that names it, until `marmeon migrate` has run in another terminal;
the app answers within a second of that. Removing a file the database has already run leaves the app running with the schema of the
files that remain. Roll a migration back with `marmeon migrate:rollback` (or start over with `marmeon migrate:fresh`) before you change it. If you
edit one that has already run, the app works with a schema that no longer matches the database, because at run time only the names of the migrations are compared with it, and
the check of the database against the migrations runs only in `migrate`. A migrations directory that is created while the server
runs is watched after the next restart. Nothing is watched with any other `NODE_ENV`: a production server reads the migration files once, when it starts.

### Where the app is protected

Outside development and tests the app is protected: in production, whatever `APP_ENV` names it, and when `NODE_ENV` is not set
at all. There `migrate`, `migrate:rollback`, `migrate:reset`, `migrate:fresh` and `db:seed` refuse to run without `--force`, and so do [`queue:clear`](queues.md#clearing-a-queue) and [`search:flush`](full-text-search.md#rebuilding-and-flushing). Each
command first names the environment it assumed, here on a staging server:

```text
Environment: production (APP_ENV=staging)
The application is protected (production (APP_ENV=staging)). Pass --force to migrate — or, on a development machine, set NODE_ENV=development (in .env or the environment).
```

A deployment runs `marmeon migrate --force` once, before the new version takes requests. The
[deployment](deployment.md#the-short-version) page shows it in a one-off container. On your machine, `NODE_ENV=development` in
`.env` needs no `--force`, and the line reads `Environment: development (APP_ENV=local, NODE_ENV from .env)`. The
[configuration](configuration.md#where-node_env-comes-from) page explains where `NODE_ENV` comes from.


### Status

`migrate:status --json` prints a [machine-readable document](console.md#machine-readable-output) with the migrations ordered by name, as the text table lists them:

```json
{
  "format": 1,
  "migrations": [
    { "name": "2026_01_01_000000_create_users_table", "module": "auth", "connection": "default", "batch": 1, "status": "ran" },
    { "name": "2026_01_05_000000_create_accounts_table", "module": "accounts", "connection": "default", "batch": null, "status": "pending" }
  ],
  "warnings": [],
  "interrupted": null
}
```

`module` is the name of the module the migration belongs to. `connection` is the connection the migration [runs on](#migrations-on-another-connection); the record that it ran is always on `default`. It is `null` when that cannot be told (the file does not load, its connection function throws, or it names a connection that is not configured), with the warning `<name>: the connection it runs on is unknown — marmeon migrate says why`; the error itself is never part of the document. The text table shows a `CONNECTION` column only when a migration does not run on `default` or its connection is unknown (shown as `?`). `status` is `"ran"` or `"pending"`; `batch` is a number for a migration that ran and `null` for a pending one; `migrations` is `[]` when no module has any. `warnings` is always there: it names each migration the record says ran but no module has a file for (`<name> ran in batch <n> but no module has its file`), which the text output prints as a warning too, and each migration whose file [changed after it ran](#a-migration-that-changed-after-it-ran) (`<name> changed since it ran in batch <n>`). `interrupted` is `null`, or on MySQL the migration that [started and has not finished](#a-migration-that-stopped-halfway) (also while it runs) with its `name`, `module`, `direction` (`up` or `down`) and `startedAt`; the text output warns about it. On MySQL, `migrate:status` fails with D32 when the role sees `migrations` and not `migration_interruption`: it cannot tell whether a migration has not finished, and says so instead of printing a list. A record this
release cannot read (other columns, see [how the migrator keeps track](#how-the-migrator-keeps-track)) fails the command: stdout stays empty, the
message with its code is on stderr, the exit code is 1.

## Columns

| Method | Postgres | SQLite | Read as |
| --- | --- | --- | --- |
| `id(name = 'id')` | `bigint`, generated | `integer`, autoincrement | `number` |
| `string(name, length = 255)` | `varchar(length)` | `varchar(length)` | `string` |
| `text(name)` | `text` | `text` | `string` |
| `integer(name)` | `integer` | `integer` | `number` |
| `bigInteger(name)` | `bigint` | `integer` | `number`, and a value beyond `Number.MAX_SAFE_INTEGER` throws |
| `float(name)` | `double precision` | `real` | `number` |
| `decimal(name, precision = 8, scale = 2)` | `numeric(8, 2)` | `numeric(8, 2)` | a string, such as `'12.50'` |
| `boolean(name)` | `boolean` | `boolean` | `true` or `false` |
| `json(name)` | `jsonb` | `json` | the parsed value, `Json` unless [you declare its type](queries.md#a-json-columns-type) |
| `uuid(name)` | `uuid` | `uuid` | `string` |
| `binary(name)` | `bytea` | `blob` | `Uint8Array` |
| `date(name)` | `date` | `date` | `'YYYY-MM-DD'` |
| `timestamp(name)` | `timestamptz(3)` | `datetime` | an ISO-8601 string in UTC, to the millisecond |
| `foreignId(name)` | `bigint` | `integer` | `number` |
| `uuidId(name = 'id')` | `uuid`, primary key, [UUIDv7](#uuid-keys) default | `uuid`, primary key, UUIDv7 default | `string` |
| `foreignUuid(name)` | `uuid` | `uuid` | `string` |

A `string()` or `text()` column that calls [`oneOf()`](#check-constraints) is read as the union of its values, not as `string`.

Two shortcuts add common columns and mark the table. `timestamps()` adds `created_at` and `updated_at`, both set to the current
time on insert (the app's clock through a repository, the database's for other writes). `softDeletes()` adds a nullable `deleted_at`. What the marks change is under
[timestamps and soft deletes](#timestamps-and-soft-deletes). Defining the same column twice throws.

### Modifiers

A column is `NOT NULL` unless you say otherwise:

| Modifier | Effect |
| --- | --- |
| `.nullable()` | Allows `NULL`. The column's type gains `\| null`. |
| `.default(value)` | A default for inserts. The value must fit the column's type, and a JSON default is a value: `.default({})`. |
| `.useCurrent()` | On a timestamp: the time of the insert is the default. |
| `.useUuidv7()` | On a `uuid` column: the database generates a [UUIDv7](#uuid-keys) when an insert gives none. |
| `.oneOf(...values)` | Holds a string column to a list: a [check constraint](#check-constraints), and the column's type is the union of the values. |
| `.unique()` | A unique index on this column, named `{table}_{column}_unique`. |
| `.primary()` | The primary key. |
| `.secret()` | A column that is never read by accident. See [secret columns](#secret-columns). |

A column with a default, or a generated id, is optional on insert: its type is `Generated<…>`. The compiler holds the modifiers to
their columns. A default that does not fit the column, `NULL` as the default of a column that is not nullable, and `useCurrent()`
on anything but a timestamp (and `useUuidv7()` on anything but a `uuid` column) are compile errors.

### Foreign keys

`foreignId()` adds the column, `constrained()` the reference, and one more call decides what happens when the referenced row is
deleted:

```ts title="modules/notes/migrations/2026_10_02_080000_create_attachments_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('attachments', (table) => {
      table.id();
      table.foreignId('note_id').constrained().cascadeOnDelete();
      table.foreignId('uploaded_by_id').constrained('users').nullOnDelete().nullable();
      table.string('name');
      table.timestamps();
    }),
  down: (schema) => schema.drop('attachments'),
});
```

`constrained()` guesses the table from the column's name in the English plural, `note_id` → `notes`, `category_id` →
`categories`, `status_id` → `statuses`, and references its `id`. Name the table when the guess is wrong, as for an irregular word
(`person_id` → `constrained('people')`), and the column when it is not `id`: `constrained('accounts', 'uuid')`. Then `cascadeOnDelete()` deletes the row along with the referenced one, `nullOnDelete()`
sets the column to `NULL`, and `restrictOnDelete()` refuses to delete the referenced row while this one points at it. Without any
of them, the database's default applies and refuses the delete as well. The compiler only offers the three after
`constrained()`, and `.nullable()` goes last, as in `uploaded_by_id` above. Both SQLite and Postgres enforce the reference. A column that exists already is tied with
[`foreign()`](#a-reference-that-comes-later) in `alter()`, on Postgres and MySQL.

Every foreign key also describes two relations, one for each table. The
[relations from foreign keys](#relations-from-foreign-keys) section shows how they are named.

### Indexes

`table.index(columns)` adds an index and `table.unique(columns)` a unique index, over one column or a list. Their names are
`{table}_{columns}_index` and `{table}_{columns}_unique`, joined by underscores, unless you pass a name as the second argument.
Postgres cuts a name at 63 bytes of the database's encoding without a word, so on Postgres a migration that would create an index with a longer default
name is refused. A table you made earlier may hold the cut name, so pass the name Postgres stored for it (`select indexname from
pg_indexes where tablename = '…'`) in a migration that exists already, and a name of your own in a new one; a later `dropIndex`
needs the name the database holds.

The unique index is what keeps a value unique when two requests insert at the same moment. A validation rule only gives the
friendly message before the insert. The [validation](validation.md#the-unique-index-is-the-truth) page shows both together.

#### Partial indexes

Pass `{ name, where }` instead of a name to index some of the rows only. `where` maps columns to a value; the entries are joined with
`and`:

```ts
schema.create('pages', (table) => {
  table.id();
  table.string('slug');
  table.string('locale');
  table.string('stage');
  table.softDeletes();
  // A slug is unique per locale among the live pages; drafts may repeat it.
  table.unique(['slug', 'locale'], { where: { stage: 'live' } });
  // Looks up the pages that are not deleted.
  table.index('slug', { name: 'pages_alive', where: { deleted_at: null } });
});
```

A string, a safe integer or a boolean gives `column = value`, `null` gives `column is null` and `{ not: null }` gives `column is not null`.
A string has up to 255 characters, without a NUL character or a backslash. A column name has no dot. An empty `where`, another kind
of value, and options other than `name` and `where` throw. Error D19 refuses a column the table does not have, and a value that is not of the
column's kind: `true` or `false` for a boolean column, a number for an integer column (a whole number as a string, such as `'9007199254740993'`,
also works there, for a `bigInteger()` above 2^53), a string for a string column. Other column types take any value. The default name of a partial index is the same as that of one without a condition, so two
indexes over the same columns need a name for one of them.

SQLite and Postgres create the index with the condition; MySQL has no partial index and refuses it before the migration runs ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)). A partial unique index is unique among the matching rows only, so it identifies no row of
the table: Marmeon does not count it as a [unique set](#what-the-migrations-describe), and a foreign key column that is unique for some rows
only stays a `hasMany`. The condition is a structure and not a SQL string because the migrations need to know which columns it uses:
Postgres drops an index when a column of its condition is dropped, and SQLite refuses to drop that column. The `where` of a partial index
is not checked against the database after the migration, as the index itself is not. `retire()` of a column that a condition names is refused with D19: drop the index first, with `dropIndex()` or `dropUnique()`. A `down()` is not checked against the projection, so a `down()` that drops a column a condition names fails in the database on SQLite. For a
condition this form cannot say, or an index over an expression, use [`schema.raw()`](#raw-sql).

The example app in `apps/web-app` has a partial unique index: the migration of `profile_links_one_featured_per_user` allows one featured link per user, and `ProfileLinkRepository.feature()` unfeatures the other one first.

### Check constraints

`oneOf()` holds a string column to a list of values. The database refuses any other value, and `Row<'memberships'>['role']` is the union
instead of `string`:

```ts title="modules/teams/migrations/2026_10_07_090000_create_memberships_table.ts"
schema.create('memberships', (table) => {
  table.id();
  table.string('role').oneOf('admin', 'member').default('member'); // 'admin' | 'member'
  table.string('state').nullable().oneOf('invited', 'active');      // 'invited' | 'active' | null
});
```

`oneOf()` works on `string()` and `text()` columns, and such a column is read as the union of its values. Each value is a string of 1 to 255 characters, none twice, and none with a NUL character or a backslash; anything else throws when the plan is built. The values are
written into the statement as quoted literals, so a quote or a semicolon in one is plain text. The constraint is named
`{table}_{column}_check` (on Postgres at most 63 bytes of the database's encoding, like an index name). A `NULL` passes it, so a column that is not
`nullable()` stays protected by `NOT NULL`. A `oneOf()` column can be added with `schema.alter()` on both drivers; an existing
row that does not fit stops the migration, which is rolled back (not on MySQL, see [MySQL](#mysql)).

Moving a value from one `oneOf()` column into another whose list is shorter needs Kysely's `$castTo<'admin' | 'member'>()` (the target column's
union) at that expression: the compiler cannot see the `where` that makes it true, and the check constraint still refuses a wrong value.

`table.check(name, sql)` adds a named check constraint of your own, in `create()` and, on Postgres and MySQL, in `alter()`. `sql` is the condition, in SQL both
drivers accept; Marmeon does not look into it:

```ts
schema.create('events', (table) => {
  table.id();
  table.timestamp('starts_at');
  table.timestamp('ends_at');
  table.check('events_dates_check', 'ends_at >= starts_at');
});
```

`table.dropCheck(name)` drops a constraint by its name, in `alter()` and on Postgres and MySQL; dropped checks run first. It also drops the constraint of a `oneOf()` list (see below to change a list instead).

A check name is used once per table: `check()` with the name of another check, or of the constraint a `oneOf()` column makes, is error D19. A `check()` that mentions a column
stops that column from being dropped on SQLite, and on Postgres `dropColumn()` drops the constraint without a word while Marmeon still describes it: drop the check first with `dropCheck()` on Postgres, and rebuild the table with raw SQL on SQLite. On MySQL a check that names only the dropped column goes with it, and Marmeon still describes it; one that names other columns too stops `dropColumn()` with the server's error 3959, which is not held before the migration runs ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)): drop that check first with `dropCheck()`.

After `dropCheck()` the column is a plain `string` in `Row<…>` again. Marmeon does not read the condition that `check()` puts in its place, so cast the lines that read the column to the union only when that condition allows exactly the union.

#### Changing the list of a column

On Postgres, `table.oneOf(column, values)` in `alter()` replaces the list of an existing `string()` or `text()` column, and `db:types` writes the new union:

```ts title="modules/teams/migrations/2026_11_02_090000_add_owner_to_membership_roles.ts"
export default defineMigration({
  up: (schema) => schema.alter('memberships', (table) => table.oneOf('role', ['admin', 'member', 'owner'])),
});
```

The values follow the rules of the column's `oneOf()`. The constraint is dropped and made again under its own name in one statement, so no row goes unchecked in between. That name is the one the
column's constraint was made with: after the recipe below renamed a column, it is still `memberships_role_with_owner_check`, and `oneOf()` finds it. A column that has no list (it never had one, or `dropCheck()` took it)
gets one under the name `{table}_{column}_check`. If a row holds a value the new list lacks, Postgres refuses the statement and the migration is rolled back (not on MySQL, see [MySQL](#mysql)) with the old list in place: rewrite those rows first in a
[`schema.data()`](#changing-the-data) step before the `alter()`. A `NULL` passes, as for `oneOf()` in `create()`. On SQLite `migrate` refuses the plan with error D18 before the first step: use the way below.

#### Adding a value to a `oneOf()` list on SQLite

This is the way for SQLite, which changes no constraint in place (and works on Postgres too). To keep the union in `db:types`, put the new list on a new column, copy the values, drop the old column and give the new one the old name. Each step is
an `alter()` of its own, because a rename runs before new columns and a drop runs last within one `alter()`:

```ts title="modules/teams/migrations/2026_11_02_090000_add_owner_to_membership_roles.ts"
import { defineMigration, sql } from '@marmeon/database';

export default defineMigration({
  up: (schema) => {
    schema.alter('memberships', (table) => table.string('role_with_owner').oneOf('admin', 'member', 'owner').default('member'));
    schema.data(async (db) => {
      await db.updateTable('memberships').set({ role_with_owner: sql`role` }).execute();
    });
    schema.alter('memberships', (table) => table.dropColumn('role'));
    schema.alter('memberships', (table) => table.renameColumn('role_with_owner', 'role'));
  },
});
```

Give the new column every modifier of the old one, such as `nullable()` and `unique()`: a NULL does not copy into a column that is not nullable, and `dropColumn()` takes the old column's unique index with it.

The migration has no `down`: taking a role out of the list would refuse the rows that use it, and a rollback or reset that includes it refuses before it rolls anything back, with error D16, which names it.

`Row<'memberships'>['role']` is `'admin' | 'member' | 'owner'` after `db:types`, and a row with another value is refused as before. Renaming a column does not
rename its constraint: the constraint keeps the name of the column it was made for, here `memberships_role_with_owner_check`, and the database names it in the
error for a refused value. So the next change of the list needs a column name the table has not used before (`role_with_guest`, not `role_with_owner` again): the old
constraint still has its name, and a second one of that name is error D19. The way works on SQLite, where `oneOf(column, values)`, `check()` and `dropCheck()` do not.

SQLite cannot add or drop a constraint of a table in place. `oneOf(column, values)`, `check()` and `dropCheck()` in `alter()` are refused with error D18 before
the first step of the migration runs. Create the table with the constraint, or rebuild the table with [raw SQL](#raw-sql) in a
`schema.raw({ sqlite: … })` step, keeping the foreign keys that point at it in mind.

### UUID keys

A UUIDv7 is a UUID that starts with the time in milliseconds, so new rows sort by creation, much like an integer key. The
database makes it, as the column's default: it holds however a row is inserted, by a repository, by Kysely or by raw SQL, and an
insert may give its own value instead. `uuidId()` and `useUuidv7()` are an option; `id()` stays the default and is a fine choice.
Which key a table gets is a decision of the app, and two patterns are on offer:

```ts title="modules/teams/migrations/2026_10_02_090000_create_team_tables.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => {
    // Pattern 1: the UUID is the primary key, and foreign keys hold it.
    schema.create('teams', (table) => {
      table.uuidId();
      table.string('name');
    });
    schema.create('members', (table) => {
      table.uuidId();
      table.foreignUuid('team_id').constrained().cascadeOnDelete();
      table.string('name');
    });
    // Pattern 2: an integer primary key for relations and joins, a UUID for URLs, mails and APIs.
    schema.create('profiles', (table) => {
      table.id();
      table.uuid('public_id').unique().useUuidv7();
      table.string('name');
    });
  },
  down: (schema) => {
    schema.drop('members');
    schema.drop('teams');
    schema.drop('profiles');
  },
});
```

`uuidId(name = 'id')` is short for `uuid(name).primary().useUuidv7()`, and `foreignUuid(name)` is `foreignId()` for a UUID: it takes
`constrained()` and the on-delete rules. With the second pattern, a repository names the public key with
`static routeKey = 'public_id'`. The database generates the key on every driver: SQLite from plain SQL (no function to register, so the
file stays usable with the `sqlite3` command line), Postgres from `gen_random_uuid()` and the clock, so Postgres 13 is enough, MySQL from
`random_bytes()` and the clock.
`marmeon db:types` types such a column as `Generated<string>`.

What the two patterns trade:

| | UUID as primary key | Integer key and a public UUID |
| --- | --- | --- |
| Index size | 16 bytes per key on Postgres (a `bigint` is 8), 36 bytes of text on SQLite. Every foreign key and every index that holds the key grows with it. | The primary key and the foreign keys stay narrow. The public key costs one more column and one more unique index. |
| Writes | A version 7 key is ordered by time, so inserts land near each other, much like an integer. A random version 4 key scatters them. Rows made within the same millisecond have no order among themselves, so order a list by a timestamp when it matters. | Same for the public key's index. |
| Enumeration | Keys cannot be counted through like `/notes/42`, `/notes/43`; an unguessable key is no substitute for checking who may see the row. | The same, as long as URLs and APIs only show the public key. |
| What the key tells | The creation time, to the millisecond. | The same for the public key. Where that matters, generate a random one yourself: `crypto.randomUUID()` on insert. |
| Changing your mind | Hard once other tables hold the key. | On Postgres, `schema.alter()` adds a public key at any time and gives every existing row its own value. On SQLite and MySQL a UUIDv7 column exists only when the table is created, and `schema.alter()` with `useUuidv7()` is refused. |

Pick what suits the table. Tables that other tables reference a lot favour the narrow key; tables whose rows are created in many
places at once, or merged from several databases, favour the UUID as key.

### Adding to an existing table

On Postgres, `schema.alter()` adds a UUIDv7 column to a table that has rows, and every existing row gets its own value:

```ts title="modules/profiles/migrations/2026_10_03_090000_add_public_id_to_profiles_table.ts"
schema.alter('profiles', (table) => {
  table.uuid('public_id').unique().useUuidv7();
});
```

On SQLite, a UUIDv7 column exists only when the table is created. SQLite adds no column whose default is computed, so a plan with
`schema.alter()` and `useUuidv7()` is refused before its first step runs, and nothing of the migration changes. To give such a table a public key on SQLite, create the
table with the column in the first place, which is easiest before the first deploy, or create a new table with the column,
copy the rows and drop the old one. Marmeon refuses `alter` on SQLite whether or not the table has rows, so a migration that
works in development works on every deploy.

MySQL refuses it too: the server rejects a new column whose default is computed from the clock and random bytes (error 1674), also on a
table without rows. Marmeon refuses the plan with error D18 before it runs a step, as on SQLite.

## Changing tables

`schema.alter()` takes the same column methods as `create()`, and a few more:

```ts title="modules/notes/migrations/2026_10_06_100000_add_archived_at_to_notes_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.alter('notes', (table) => {
      table.timestamp('archived_at').nullable();
      table.renameColumn('body', 'content');
      table.index('archived_at');
    }),
  down: (schema) =>
    schema.alter('notes', (table) => {
      table.dropIndex('notes_archived_at_index');
      table.renameColumn('content', 'body');
      table.dropColumn('archived_at');
    }),
});
```

| Method | What it does |
| --- | --- |
| `table.dropColumn(name)` | Drops a column. |
| `table.renameColumn(from, to)` | Renames a column. |
| `table.dropIndex(name)` | Drops an index by its name. |
| `table.dropUnique(name)` | Drops a unique index by its name. |
| `table.check(name, sql)` | Adds a named [check constraint](#check-constraints); in `alter()` on Postgres and MySQL, error D18 on SQLite. Works in `create()` too. |
| `table.dropCheck(name)` | Drops a check constraint by its name. Postgres and MySQL, error D18 on SQLite. |
| `table.oneOf(column, values)` | Replaces the [list of an existing column](#changing-the-list-of-a-column); `db:types` writes the new union. Postgres and MySQL, error D18 on SQLite. |
| `table.foreign(column).constrained(table)` | Ties an existing column to a table, [after the fact](#a-reference-that-comes-later). Postgres and MySQL, error D18 on SQLite. |
| `table.notNull(column)` | Makes an existing column NOT NULL. Postgres only, error D18 on SQLite and MySQL. |
| `table.nullable(column)` | Lets an existing column hold NULL. Postgres only, error D18 on SQLite and MySQL. |
| `table.retire(column)` | Takes a column out of use, one release before it is dropped. Changes no statement; see [retiring a column](#retiring-a-column). |

All but `check()` work in `alter()` only, and `create()` throws when it finds them. Each change runs as a statement of its own, because
SQLite changes a table one step at a time. The order is fixed, whatever order you write them in: dropped indexes first, then dropped
checks, renamed columns, new columns, NOT NULL and nullable changes, new foreign keys, changed `oneOf()` lists, new checks, new indexes, retired columns, and dropped columns last. A column in `notNull()`, `nullable()`, `foreign()` or `oneOf()` is named as it is after a `renameColumn`. So dropping a column and adding one of the same name needs
two `alter()` calls. Two rules come from SQLite as well: a new `NOT NULL` column needs a default, and a column with an index
cannot be dropped before its index.

### A reference that comes later

A foreign key belongs to the migration that adds its column, and that migration must run after the one that creates the referenced
table. Order the migrations when you write them, as under [generating migrations](#generating-migrations), so that the referenced
table comes first. That is only possible before the migrations have run.

A column that has run as a plain `bigInteger()` and has to point at a table created later is tied to it on Postgres and MySQL with `foreign()`:

```ts title="modules/forms/migrations/2026_11_02_080000_tie_guest_categories_to_forms.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => schema.alter('guest_categories', (table) => table.foreign('form_id').constrained('forms').nullOnDelete()),
});
```

The migration has no `down`: no migration can drop the constraint again, and a rollback that forgot the key while Postgres kept it would make the next `migrate` fail on the same constraint. A rollback or reset that includes it refuses before it rolls anything back, with error D16, which names it.

`foreign(column)` takes the same `constrained()`, `cascadeOnDelete()`, `nullOnDelete()`, `restrictOnDelete()` and `inverse()` as
[a foreign key](#foreign-keys), with the same defaults, and gives the column the constraint `{table}_{column}_fkey`; `db:types`
knows the relation afterwards. It works in `alter()` only (`create()` throws: use `foreignId()` there). Before the first statement
runs, `migrate` checks that the column exists and has no foreign key yet, that the table and the column it references exist, and that both hold the same kind of value
(an integer to an integer, a uuid to a uuid); any of them stops the migration with error D19. A row of the column that has no match in
the referenced table makes Postgres refuse the constraint, and the migration is rolled back (not on MySQL, see [MySQL](#mysql)): set those values to `NULL` or create the
rows in a `schema.data()` step first. A `nullOnDelete()` key on a `NOT NULL` column is accepted, as in `foreignId()`; deleting the referenced row then fails.

SQLite cannot add a foreign key to a table in place, and Marmeon does not rebuild the table behind your back: `foreign()` in `alter()`
is refused with error D18 before the first step. There the detour through a new column does it. It copies the values on SQLite and on Postgres, and the new column is nullable because SQLite adds no `NOT NULL`
column without a default:

```ts title="modules/forms/migrations/2026_11_02_090000_tie_forms_to_layouts.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) => {
    schema.alter('forms', (table) => {
      table.renameColumn('layout_id', 'old_layout_id');
      table.foreignId('layout_id').constrained().nullOnDelete().nullable();
    });
    schema.data(async (db) => {
      await db.updateTable('forms').set((eb) => ({ layout_id: eb.ref('old_layout_id') })).execute();
    });
    schema.alter('forms', (table) => table.dropColumn('old_layout_id'));
  },
  down: () => {},
});
```

The old column is dropped in a second `alter()` because the copy must run before it goes, and a data step runs between two steps, not inside one. A value without a row in `layouts` stops the copy on both drivers, since both enforce the reference: create the rows first, or
set those values to `NULL` in the data step. Because the columns are renamed and copied, this migration cannot be undone, and `down()` says so by doing nothing.

### Renaming a table

A migration that renames a table keeps the names of its indexes and constraints in step with it by passing `indexes`:

```ts
schema.rename('invoices', 'bills', { indexes: true });
```

Every index and constraint whose name begins with `invoices_` is renamed to begin with `bills_`, and on Postgres the
sequences of its identity columns too. A new name over 63 bytes of the database's encoding is refused on Postgres, which would cut it: rename that index
yourself first, to a name of your choice. Without the option, `rename` changes the table's name only. MySQL renames the indexes only, and refuses a table whose foreign keys or checks start with the old name ([what MySQL refuses](#what-mysql-refuses-before-a-migration-runs)).
The names of check constraints (`{table}_{column}_check` of `oneOf()`, and those of `check()`) follow on Postgres. SQLite keeps them as they were, so a later `dropCheck()` there is
not possible in either case; Marmeon's description follows Postgres.

## Secret columns

`.secret()` marks a column that must never be read by accident: a password hash, a token's hash, a two-factor secret. The
starter kit's `users` table marks its password:

```ts title="modules/auth/migrations/0001_01_01_000000_create_users_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('users', (table) => {
      table.id();
      table.string('name');
      table.string('email').unique();
      table.string('password').secret();
      table.timestamp('email_verified_at').nullable();
      table.string('locale', 35).nullable();
      table.timestamps();
    }),
  down: (schema) => schema.drop('users'),
});
```

A secret column is written like any other, but:

- `Row<'users'>` leaves it out, so it cannot reach a page's props by accident;
- the connection leaves it out of every `selectAll()` and `returningAll()`, also inside a subquery or a common table expression;
- those two name the columns the migrations know, for every table they created, not only for tables with a secret column: the
  connection sends `select "users"."id", "users"."name", … from "users"` instead of `select *`. A column the database has and the
  migrations do not describe, such as one a migration of a newer release added while an older process still runs, or one raw SQL or
  another tool added, is not selected, so it can never be a secret column that went unnoticed. Name it in the query to read it. A
  table no migration created (one raw SQL or another tool made) keeps `select *`, and so does every table of a connection with
  `managed: false`;
- a query reads it only with `secret(eb, 'password')`, in the one place that needs it. A query that names it otherwise, or reads the
  table's whole row as one value (`eb.table('users')` in a function), is refused before it is sent;
- a subquery or a common table expression that reads it with `secret()` passes it on as a secret column: the query around it asks
  with `secret()` again. That holds through a union, which lines its parts up by position, and a common table expression that
  refers to itself (with or without `RECURSIVE`), whose every column then counts as secret — the expressions of one `with` clause
  are checked as a whole, whatever their order, and one named like a table or like an expression around it is refused (rename
  it: which of the two a reference means differs between databases). A [relation](queries.md#relations-and-secret-columns)
  never loads one;
- names count without regard to case, as SQLite reads them: `TOKEN` is the secret column `token`. Two names of a query that
  differ only in case — an alias `K` inside a query on `k`, a common table expression `USERS` — are refused, since Postgres tells
  them apart;
- the value of a `set()` (an update's, an upsert's `doUpdateSet`, a merge's) and the values of an insert are read like a selection,
  so `set((eb) => ({ name: eb.ref('password') }))` is refused: the copy would sit in a readable column. A value may carry a secret
  when a secret column receives it, even one read from another table. `excluded` in an upsert is the row that was to be inserted and
  carries the table's secret columns, so `doUpdateSet({ email: eb.ref('excluded.password') })` is refused too. Rows an insert copies from a
  select may carry a column read with `secret()` only into a secret column. Statements on a table with secret columns are marked
  for observability whatever the case of its name, since SQLite reads `Users` as `users`;
- a function or table function in `FROM` that is given one is refused, as a selection of it is: its rows hold the value. A function
  call such as `eb.fn('json_each', …)` sees the items written before it, in a comma list and in any join, and a column it names is
  read like a selected one. On SQLite a table function sees the items written after it too, and it takes the values of its hidden columns from the conditions of the statement, wherever they stand: SQLite flattens a derived table or a common table expression into the select around it, and moves a `having` term. So when a table the migrations do not list (`json_each` is one, and so is a virtual table of an extension) occurs anywhere in a statement, at any depth, every `where`, `join … on` and `having` of the whole statement is read like a selection. A condition on a secret column in such a statement is therefore refused, also next to a view made by raw SQL; only a comparison of a column with a bound value, which is what `secretEquals()` makes, is allowed, since the value is what you gave and the column is not handed to a function; a plain `where(column, '=', value)` on a secret column is refused there too. A function call or raw text in `FROM` counts as such a table on SQLite, and so does a common table expression whose body is raw text or a write with `returning`. Raw SQL and parentheses in `FROM`, such as ``sql`json_each(json_array(${sql.ref('a.password')}))` ``, are read
  both ways, as one that sees the items before it and as one that does not, and a refusal of either stands — unless it is the table
  of a lateral join, which is read only as one that sees the items before it. A table passed straight into the text of a raw item (`sql.table('users')`) is taken as a name, not as the row of the table. The key of a `set()` is a name when it is a column, `sql.ref()`, `sql.id()` or a qualified column of the statement. An alias is a name when it is a plain name or `sql.id('x')`. Raw text in either is read like a value, an alias of several names is refused, and so is a table or subquery under an alias that is raw text. The text of a ``sql`…` `` template is not read. A column you
  pass into it with `sql.ref()` is checked only as far as the query builder places it, so the text can bind it somewhere else: read a
  secret column with the query builder or `secret()`. The text of a raw statement you run on its own is not read, and neither is a column
  reference you pass into it; its selects, writes and function names are. An update, delete, insert or merge inside raw SQL is checked as a
  write, and a list with an expression in it, such as `eb(eb.val(''), 'in', [eb.ref('password')])`, is read too. So is the expression of a
  generated column (`generatedAlwaysAs(sql.ref('password'))`) in `db.schema.createTable()` or `db.schema.alterTable()`; a generated
  column in `schema.raw()` is raw SQL and is not read, and a column definition with a generated expression passed into raw SQL is refused
  (D10), since the check cannot tell which table it reads;
- `db.schema.createTable().as(select)` and `db.schema.createView().as(select)` refuse a select that outputs a secret column, whatever the table: the new table is readable;
- a subquery that selects it in a `where()` is refused too, although its value stays in the database. Filter on a key instead:
  `where('id', 'in', (eb) => eb.selectFrom('accounts').select('id').where(…))`;
- an operand of a set operation or an insert's select written in parentheses (`eb.parens(…)`) is checked like one without them; the
  modifiers, limit and offset of a select are read or scanned like the rest of it; and on Postgres 18 `old` and `new` in a `returning`
  carry the secret columns of the table written, like `excluded` does in an upsert;
- a statement of a kind the check does not know, a clause of a statement or a node of a kind it has no rule for, or a join in a select of a type it does not know, is refused, never let through unchecked, and so is a name of more than 63 bytes on Postgres (which cuts it), and so is a function whose name is not a
  plain identifier (`fn('…')` and `fn.agg('…')` send the name as written): a quoted name (`fn('"MyFunc"')`) is refused, a
  schema-qualified one (`pg_catalog.lower`) still works.

The starter kit's `UserRepository` is that place. It checks a password at sign-in, and the hash travels next to the user, never
inside it:

```ts
const row = await this.query().where('email', '=', email).selectAll().select((eb) => secret(eb, 'password')).executeTakeFirst();
```

`secret` comes from `@marmeon/database`.

A value you read with `secret()` at the top level of a select, or in the `returning` of a write, is a hidden property of its row.
`JSON.stringify`, a spread, `Object.assign`, `structuredClone`, `Object.keys` and `console.log` leave it out. So it does not reach a
page's props, a JSON response, the session, a queue payload or a log by accident. The rows of a raw statement are plain rows, even
when a builder query that reads with `secret()` sits inside it, as in `` sql`select * from (${query}) as t` ``. As with all raw SQL,
keeping such a value out of what you send is your responsibility.

You still read it by name (`row.password`), by destructuring, and with `Object.getOwnPropertyNames`. A copy of the row does not carry
it, so code that reads the value off a copy reads `undefined`: a check such as whether a second factor is set up reads the original
row. `set(row)` or `values(row)` does not write it back: name the field. In a test, use `toMatchObject` or read the field by name,
since `toEqual` does not see it.

The value is hidden by its name, so a select that reads with `secret()` names its columns, each once. A `selectAll()` of a table your
migrations created is spelled out to its columns and is fine next to `secret()`. So is a `selectAll()` of a table on a connection with
`managed: false`, whose columns the catalog names. Before the query is sent, these are refused next to a `secret()` (D10):

- a `selectAll()` of a common table expression, a derived table, a view or a table no migration created, whose columns the database
  names itself: name the columns instead;
- raw SQL text anywhere in the select list, a subquery or a relation in it included: a `` sql`…` `` with text of its own,
  `sql.raw()`, `sql.join()` or a string in `sql.lit()`. Such text may hold a comma, or open a comment or a string that a later column
  closes, and so shift the columns after it. Build those columns with the expression builder: `eb.lit()` for a number, boolean or
  null, `eb.val()` for a string, `eb(a, '+', b)`, `eb.fn()` or `eb.case()` for an expression, `sql.ref()` for a column. `sql.val()`
  and `sql.id()` of one name are fine too, and so are the keys of a JSON path (`eb.ref('settings', '->>').key('theme')`). Two
  builder forms count as such text too, because Kysely writes them without a space and they may join into a comment: `eb.neg()` of
  something that may start with `-` (wrap it in `eb.parens()`), and the `#` operator, a comment on MySQL;
- a column without a name the check knows, such as a raw alias or an expression without `.as()`;
- another column under the name the value is read as, also in a common table expression's column list. SQLite numbers a repeated
  name (`x`, `x:1`, `x:2`) after it cuts a trailing `:` with any digits, so `x:` and `x:1` count as `x` too;
- an alias of the `secret()` that is not a plain name.

A query that reads a derived table or a common table expression carrying a value read with `secret()` names its columns by the names
it gives them: a name it does not give any column, such as `d.x:1`, may be one the database labelled itself, and is refused (D10).

A `union`, `intersect` or `except` takes its column names from the first select. A `secret()` in a later part hides the first select's
column it lines up with. Name that column in the first select: a set operation whose first select gives it no name is refused (D9). A
set operation in which any part reads with `secret()` is refused when a part keeps a `selectAll()` the check does not spell out, of any
table, when any part holds raw SQL text in its select list, or when the first select has that column's name twice (D10).

The check covers the select lists the value passes through. Raw SQL text in another clause of such a query, such as `where`, `from` or
a modifier, is raw SQL as everywhere else and your responsibility: a comment or a string it opens can move a value read with `secret()`
to a column the check does not hide, and the value then comes back as an ordinary property.

A result plugin that rebuilds the rows, such as `CamelCasePlugin` or `ParseJSONResultsPlugin` with `objectStrategy: 'create'`, cannot be
combined with `secret()`: it would return the value enumerable or under another name. The connection refuses a query that reads with
`secret()` before it sends it when Kysely's `CamelCasePlugin` is among its plugins, and refuses the rows of any other plugin that rebuilt
them (D10). A subclass of `CamelCasePlugin` counts as another plugin, because it may keep the rows, so its rows are refused after the
statement ran. When a write with `returning` has its rows refused, the write has run. `connections.transaction()` rolls it back when the
error leaves the callback. Run the query without that plugin.

Raw SQL is not checked, so `` sql`select * from users` `` returns the hash, and so does a
view over the table, which is raw SQL of a migration. Statements on
a table with secret columns are marked as such for whatever records queries, which then leaves their parameters out. The
[observability](observability.md#queries-and-secret-columns) page explains it.

## Timestamps and soft deletes

`timestamps()` and `softDeletes()` do more than add columns. The migrator records them as marks of the table, next to the
secret columns, and the connection reads them:

- **`timestamps()`**: a repository's `insert()`, `insertMany()`, `insertMissing()`, `relation().create()` and `attach()` set `created_at` and `updated_at`, and `update()` sets `updated_at`, to
  the app's [clock](time.md#what-follows-the-clock) — each unless the values set it themselves. The columns' default only applies to a row
  written some other way.
- **`softDeletes()`**: a repository's `delete()` sets `deleted_at` instead of deleting the row, and its `query()`, `find()`,
  `count()`, route binding and the rest leave deleted rows out, and so does every [relation](queries.md#soft-deleted-rows).
  `query().withTrashed()` and `forceDelete()` reach them on purpose.

A column of the same name without the call is an ordinary column: a `deleted_at` added with `table.timestamp('deleted_at')` deletes
nothing softly. The mark follows the table when it is renamed. It goes away when its column is dropped or renamed, and a
`softDeletes()` in the migration's `down()` brings it back. The [repositories](queries.md#repositories) page shows the methods.

## Relations from foreign keys

Each foreign key describes how two tables relate, so the relations are derived from the migrations, like the table types:

- **belongsTo**: the table with the foreign key gets a relation named after the column without `_id`. `comments.post_id` gives
  `comments.post`. So the column's name ends in `_id`: `uploaded_by_id` gives the relation `uploaded_by`, while a column
  `uploaded_by` would give a relation of its own name, and a relation never takes the name of a column.
- **hasMany**: the referenced table gets one named after the table with the foreign key, `posts.comments`.
- **hasOne**: instead of hasMany, when the foreign key column alone is unique or the primary key. A table that holds one row per
  user, `table.foreignId('user_id').primary()`, gives `users.login_activity`.
- **belongsToMany**: a table with exactly two foreign keys to two other tables, unique together, links them both ways. Each side
  is named after the other table: `posts.tags` and `tags.posts` through `post_tag`.

```ts title="modules/blog/migrations/2026_10_08_090000_create_post_tag_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('post_tag', (table) => {
      table.foreignId('post_id').constrained().cascadeOnDelete();
      table.foreignId('tag_id').constrained().cascadeOnDelete();
      table.unique(['post_id', 'tag_id']);
    }),
  down: (schema) => schema.drop('post_tag'),
});
```

A table that happens to have two foreign keys that are unique together, but is a record of its own, says so with
`table.notPivot()`: a file per user and event, say. It gets a belongsTo per key and the other tables a hasMany, and no
belongsToMany between them. Without it, such a table is read as a pivot; when the relations that gives clash with others,
`db:types` names the unique columns and suggests `notPivot()`. A primary key of its own does not decide: many pivots have an `id`. The mark can be set later in `schema.alter()`; it survives
a rename and later `unique()` and column changes, `drop()` removes it, a new `create` starts without it, and no call takes it back.

```ts title="modules/events/migrations/2026_10_08_100000_create_guest_files_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('guest_files', (table) => {
      table.id();
      table.foreignId('event_id').constrained().cascadeOnDelete();
      table.foreignId('user_id').constrained().cascadeOnDelete();
      table.string('path');
      table.unique(['event_id', 'user_id']);
      table.notPivot();
    }),
  down: (schema) => schema.drop('guest_files'),
});
```

A one-relation, a belongsTo or a hasOne, may find no row. A hasOne always may. A belongsTo finds a row only when its foreign key is
`NOT NULL` and the referenced table has no soft deletes: a soft-deleted row never comes back through a relation.

### Naming the way back

Two foreign keys to the same table would give that table two relations of one name. So when a table has two or more foreign
keys to one table, each of them names its way back with `.inverse()`, after `constrained()` and before `.nullable()`. Naming only
some of them is not enough:

```ts title="modules/blog/migrations/2026_10_08_080000_create_posts_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  up: (schema) =>
    schema.create('posts', (table) => {
      table.id();
      table.foreignId('author_id').constrained('users').cascadeOnDelete().inverse('authored_posts');
      table.foreignId('editor_id').constrained('users').nullOnDelete().inverse('edited_posts').nullable();
      table.string('title');
      table.timestamps();
    }),
  down: (schema) => schema.drop('posts'),
});
```

Now `posts` has `author` and `editor`, and `users` has `authored_posts` and `edited_posts`. Without both names, `db:types`
stops and says what to do, and the running app gives `users` neither relation:

```text
[marmeon:D26] The foreign keys of the migrations give relations that clash:
- posts has two foreign keys to users (author_id, editor_id) — name the inverse relations: .inverse('…')
See docs/migrations.md#relations-from-foreign-keys.
```

`marmeon migrate` and `migrate:fresh` check this in development before they apply or drop anything, and stop with
[D26](errors.md#server-error-codes) when a relation clashes, whatever the kind: a foreign key column without `_id`, two foreign
keys to one table without `.inverse()` names, or a relation taking a name twice. Nothing is migrated: change the migration the message
names (roll it back first if it ran). `--no-types` skips the check, and production and tests do not make it.

A foreign key to its own table follows the same rules: `categories.parent_id` gives `categories.parent` and the children as
`categories.categories`. `.inverse('children')` gives them a better name. A relation never hides a column either: a foreign key
named `owner` would give a relation `owner`, so the message asks for `owner_id` instead.

`.inverse()` names a relation; it does not make a pivot a record of its own, which only `table.notPivot()` does.

`db:types` writes the relations into `bootstrap/database.d.ts` next to the tables, as `Relations`, with the keys each one
joins on. The connection derives the same relations at runtime, from the same migrations.

## Migrations on another connection

A migration runs on another connection with `connection`: a name, or a function that reads the name from the app's configuration
when the migration runs. So a table lands where the code that uses it looks:

```ts title="modules/reports/migrations/2026_10_07_110000_create_report_runs_table.ts"
import { defineMigration } from '@marmeon/database';

export default defineMigration({
  connection: 'reporting',
  up: (schema) =>
    schema.create('report_runs', (table) => {
      table.id();
      table.string('report');
      table.timestamps();
    }),
  down: (schema) => schema.drop('report_runs'),
});
```

- **One order.** The record of every migration stays on `default`, with one batch number for all of them.
- **Two transactions.** The migration runs in a transaction of its own connection and is recorded afterwards. A migration that
  fails is not recorded. The lock is checked before the first transaction commits, but not atomically with it: if the lock is
  lost right after that, the migration is applied on its connection and not recorded on `default`, and the next run starts it again.
- **Its table's books stay with the table.** Which module owns it, which columns are secret and its marks are kept on the
  connection the table is on, so a `selectAll()` there leaves the secret columns out too.
- `migrate:fresh` drops the tables of every connection a migration runs on.
- `db:types` reads the plan of every migration, so `Tables` knows every table, wherever it lives.

A connection that is not configured stops the migration with the names of the known ones.

## The framework's tables

Some packages need a table: the database drivers of the cache, sessions and queue, notifications, uploads, sign-ins, live hints and linked provider accounts. A command writes its migration into
your app, so the table is yours to change like any other:

```sh
pnpm marmeon make:cache-table
pnpm marmeon migrate
```

| Command | Or | Tables |
| --- | --- | --- |
| `make:cache-table` | `publish @marmeon/cache` | `cache`, `cache_locks`, on the cache's connection |
| `make:session-table` | `publish @marmeon/session` | `sessions`, on the sessions' connection |
| `make:queue-table` | `publish @marmeon/queue` | `jobs` (and its `priority` column, a migration of its own), `failed_jobs`, and in a third migration `job_batches`, `job_batch_members`, `job_results`, on the queue's connection |
| `make:notifications-table` | `publish @marmeon/notifications` | `notifications`, on the notifications' connection |
| `make:uploads-table` | `publish @marmeon/storage` | `temporary_uploads`, on the uploads' connection |
| `make:sign-ins-table` | `publish @marmeon/auth` | `sign_ins`, on the default connection |
| `make:live-table` | `publish @marmeon/live` | `live_hints`, on the live connection |
| `make:social-accounts-table` | `publish @marmeon/oauth` | `social_accounts`, on the default connection ([social login](oauth.md#storing-tokens)) |

Both ways do the same: a `make:*-table` command is [`publish`](#publishing-the-migrations-of-a-package) for its own package. It
writes every migration of the package that your app lacks, with the rules of `publish` (a name that another package ships, a gap
and the choice of the module), and ends with exit code 0 and "Nothing to publish" when they are all there. The package need not be
in the `dependencies` of your app: the command comes from it. `marmeon publish <package>` also works for every package that
[declares its migrations](package-tables.md#declaring-the-migrations-a-package-ships).

Each writes into the `system` module, or the module that `--module` names. The command creates the `system` module and adds it
to `bootstrap/app.ts` when it does not exist yet; it adds `migrations` to an existing module that lacks it. A `make:*-table`
command always opens an existing `system`, whichever way the app installs the package: its own command is running, so the package
is not one the app did not ask for. (`publish <package>` is stricter, see below.) When `bootstrap/app.ts`
or the module's `index.ts` has another shape (a list kept in a variable, say), it leaves the file as it is and says what to add. A migration that any module already has
under the same name is not written again. Each migration
reads its connection from the configuration when it runs: `CACHE_CONNECTION`, `SESSION_CONNECTION`, `QUEUE_DATABASE_CONNECTION`,
`NOTIFICATIONS_CONNECTION`, `UPLOADS_CONNECTION` and `LIVE_CONNECTION`. So its tables land on the
[connection](database.md#infrastructure-connections) the driver reads and writes.

The queue's first migration creates `failed_jobs` next to `jobs`. With `QUEUE_FAILED_CONNECTION` set to another connection, it stops
with a message instead of creating the table where nothing looks. Split it then: the written migration keeps `jobs` with
`connection: '<the jobs' connection>'` in place of `queueTablesConnection`, and a migration of its own creates `failed_jobs` with
the other `connection`, as in [migrations on another connection](#migrations-on-another-connection).

`/up/ready` is red while a table of a driver you use lacks a column the code needs, and says which table and which command to run. The queue's `priority` column and its job batch tables are the exception: without them the queue stays ready, and without the `priority` column it claims without priorities and refuses a dispatch that has one.
After an update of the packages, run `marmeon publish` at a terminal, or the table's `make:*-table` command: the framework's migrations are append-only, so a change of one of these tables arrives as a new file, never as a changed one.

### Publishing the migrations of a package

```sh
pnpm marmeon publish
pnpm marmeon migrate
```

`marmeon publish` lists the installed direct dependencies that declare migrations and, at a terminal, asks which of those that lack some to publish (numbers
separated by commas, `a` for all, empty for none). Without a terminal (no TTY, `CI` set, or `--no-interaction`) it asks nothing: it
prints the list and ends with exit code 1 when something is missing, with the hint to run `marmeon publish <package>` for each;
when nothing is missing it says "Nothing to publish" and ends with 0. The list holds the installed direct dependencies that declare
migrations, with what each lacks: `@acme/permissions — lacks 1: add_grants_table`, `— not published (2)`, `— complete`, or
`— refused` with the reason on the next line.

`marmeon publish --only=migrations` is what it does without `--only`. `--only=lang` does the same for language files, see [the framework's texts](localization.md#the-frameworks-texts); `--check` stays with the migrations.

`marmeon publish <package> [--module=<name>]` copies the migrations of one package without asking. The package must be in the
`dependencies` or `devDependencies` of your app's `package.json` and installed in its `node_modules`: a package that only
another package brought is not copied; the package is looked for in the `node_modules` of the app and, in a workspace, of the
directories above it up to the first one with a lockfile.
The search stops below the first folder above your app that everyone can write to or that a user other than you, root or the owner of your app owns.
The module is `--module`; else the module whose `index.ts` carries the line `publish` writes when it creates a module for the
package; else the one the package proposes. With such a module, every file of the package that your app has must lie in it:
a file in another module stops the command with exit code 1, also when nothing is missing, because it is either a module you
moved the files to or a package that ships a name your app already uses. Without one, a file of the package in another module
stops the command the same way, unless all files are there and nothing is left to write. A proposed module that does not exist
is created and added to `bootstrap/app.ts` like the one of a `make:*-table` command. One that exists is opened without
`--module` only if it is `system` and the package is one of `@marmeon/…` that your `package.json` lists with a version range,
a dist-tag or `catalog:` (not an alias, a path, a workspace or a repository); in an app that installs the framework by
`workspace:` or `file:`, pass `--module=system`. The `make:*-table` commands are not held to that list. The tables of a package never land in one of your
modules unasked. `--module` is a kebab-case name, never a path, and needs a package.

A migration is known by its name without the timestamp, across the whole app. `publish` refuses, and writes nothing:

- **A name two packages ship.** When two installed direct dependencies ship the same name, both are refused: two migrations
  would create the same table. Only packages whose service provider your app has registered are seen: a package that declares
  migrations but is not registered (discovery turned off, say) ships nothing `publish` knows.
- **A gap.** When your app lacks a file of the package that sorts before one it has, the new file would run out of order. The
  message names both; copy the missing file from `node_modules/<package>` into that module by hand, with a timestamp before the
  one it follows (with an empty `up()` if your app does not want it).

Everything is planned before anything is written: `publish` writes nothing when it refuses, and one refusal for any chosen
package ends the command with exit code 1 and all the messages. If a write fails after the plan (a full disk, a directory
without permission), the command names the files it had written by then. A new file is put behind the newest migration of
your app, whatever its extension (`.ts`, `.js`, `.mts`, `.mjs`); a newest migration whose timestamp has a field out of range stops the command with exit code 1 and names the file. So does one that leaves no
room behind it. A day past the end of its month rolls over and is no refusal.

The command writes what is missing and skips a migration your app already has under the same name (say, one that `make:auth`
wrote), so you can run it again: when nothing is left it ends with exit code 0 and says so. The files carry a timestamp one
second apart, in the order of their file names in the package, and behind the newest migration of your app, so a copy never runs
before one that has run. A package that adds a migration in a later release needs `marmeon publish <package>` again. It does not
touch the database; run `marmeon migrate` after it. To move the tables to another module later, move the files with the same
names and change their rows in `migrations.module`.

`marmeon publish --check` writes nothing and ends with exit code 1 when a package your app publishes from (see below) lacks
a migration, or when `publish` would refuse it. A package counts as published from when `publish` made a module for it, when it
is a package of the framework with a migration in `system`, or when `marmeon-stubs.json` records one of its migrations that your app still has; a migration of your own that has the name of a file of a package
does not make it one, so packages you have not published from are left out. A package taken into an existing module with
`--module` has no line of its own there, so `marmeon check` checks it only once `publish` has recorded a file of it that still lies in your app; run `marmeon publish --check <package>` for it. With a package
(`marmeon publish --check <package>`) it checks that package. [`marmeon check`](check.md#the-app-checks) runs the same test
as `package-migrations`. Put one of them in CI after you update the packages.

Every migration `publish` writes goes into `marmeon-stubs.json` in your app's root, and so does every migration of the package that
your app already has and that equals the package's file: one set per package and directory (`@acme/permissions:stubs/migrations`) with
the package's version and, per file, its path in the package and the hash of the package's file. Commit it with the app. It is the
starting point for the next release. An app that published before the record existed gets one with the next `marmeon publish <package>`,
for the files whose copy still equals the package's; a copy that `publish` never recorded is not judged. `publish` records the packages
your `package.json` lists; the `make:*-table` commands do not record. If `marmeon-stubs.json` cannot be read (broken JSON, a format of a
newer Marmeon) or is a link out of your project, `publish` refuses and writes nothing (with or without a package, it names the file and ends with exit code 1), and `marmeon check` reports it as an error. The record also says which packages your app
publishes from: a package with a recorded migration that your app still has counts, whatever module it is in. `publish` writes only migration entries into a set of its own; a set that also holds other files (the starter kit's) is never rewritten.
A package whose version is not of the form `1.2.3` (a `workspace:` package often has none), or whose set `marmeon-stubs.json` cannot take, is copied as before, with one line saying that its migrations are not recorded, so a later change is not compared. `--accept` refuses it, unless it was recorded earlier: then `--accept` removes its migration entries and says so.

A migration that your database has run must never change, and a package that rewrites one in a later release breaks that. The record
finds a migration by its name, wherever the release puts the file. When the file of the package differs from the record, `publish`
stops. It writes no migration and ends with exit code 1 and the message `@acme/permissions changed add_grants_table since you published
it — …`, which is `D27`, and `marmeon publish --check` ends with exit code 1 too. [`marmeon check`](check.md#the-app-checks) reports
the same state as a warning, so an update never stops the app from starting. Your copy is not compared and stays as it is: it is yours
to edit, and it may lie in another module. Compare the package's file in `node_modules` with your copy and write a new migration for the
difference. Then record what you decided:

```sh
pnpm marmeon publish @acme/permissions --accept
```

`--accept` writes no migration. It records the current file of every migration of the package that your app has, takes one package and
no other option, and refuses as `publish` does when the package is no dependency of your app or cannot be read. A set takes the package's
version when its entries change, so the version is the one of the last change. Until you accept it, `publish` refuses the package, so a changed file is
never recorded unseen.
`publish` only copies files. It reads `static migrations` of the service providers your app boots, and imports the main entry of
each direct dependency a declaration points into (usually one the app has booted already; a declaration that cannot be read at all
makes it look at the entry of each direct dependency that lists providers in its `marmeon` field, to find the package that exports the provider). It reads the package's files
without following a symlink (a hard link to a file outside the package, which `realpath` does not reveal, is not detected). A
declaration that a package does not claim, because its provider is not exported from the package's main entry, or that cannot be
read and no direct dependency exports, is printed as a warning and changes nothing else. One that cannot be read and that a direct
dependency exports is that package's: `publish` refuses it, and the check fails when the app publishes from the package. Like every command of your app, `marmeon` boots your app first. Read the files of a package you do not know before you run `migrate`: they are code.

An app with a console command named `publish` of its own does not start (K8): rename it.
