# Database: Getting Started

## Introduction

Almost every app keeps its data in a database. Marmeon talks to it through [Kysely](https://kysely.dev), a query builder that
knows every table and column of your app as a type. A new app runs on SQLite, which Node brings along, so there is nothing to
install and no server to start. Postgres works the same way once you install its driver.

The default connection is a service. Ask for `Database` in a constructor and query it:

```ts title="modules/notes/controllers/ListNotesController.ts"
import type { Authenticated } from '@marmeon/auth';
import { Database } from '@marmeon/database';
import { Controller, type HttpContext } from '@marmeon/http';

export class ListNotesController extends Controller {
  readonly #db: Database;

  constructor(db: Database) {
    super();
    this.#db = db;
  }

  async handle(ctx: HttpContext<Authenticated>) {
    const notes = await this.#db
      .selectFrom('notes')
      .select(['id', 'title', 'updated_at'])
      .where('user_id', '=', ctx.user.id)
      .orderBy('updated_at', 'desc')
      .execute();
    return this.view('notes/Index', { notes });
  }
}
```

The table names, the columns and the result's type come from your [migrations](migrations.md). A misspelt column is a compile
error, and `notes` is typed as a list of `{ id, title, updated_at }`. The [repositories and queries](queries.md) page shows how to
write queries, and how a repository keeps them in one place.

## Configuration

The default connection reads these variables, checked when the app starts like all [configuration](configuration.md):

| Variable | Default | Effect |
| --- | --- | --- |
| `DB_DRIVER` | `sqlite` | The driver: `sqlite`, `pgsql` or `mysql`. |
| `DB_DATABASE` | `storage/database.sqlite` for SQLite, none for Postgres and MySQL | SQLite: the file, relative to the app's root, or `:memory:`. Postgres and MySQL: the database's name, required unless `DB_URL` is set. |
| `DB_HOST` | `127.0.0.1` | Postgres and MySQL: the server: a name, an IPv4 or IPv6 address (`::1`), or a Unix socket (Postgres: its directory, `/var/run/postgresql`; MySQL: the socket file). |
| `DB_PORT` | `5432` for Postgres, `3306` for MySQL | Postgres and MySQL: the port. |
| `DB_USERNAME` | `postgres` for Postgres, `root` for MySQL | Postgres and MySQL: the user. |
| `DB_PASSWORD` | empty | Postgres and MySQL: the password. |
| `DB_URL` | none | Postgres and MySQL: the whole address instead, `postgres://user:secret@host:5432/app` or `mysql://user:secret@host:3306/app`. |
| `DB_POOL_MAX` | `10` | Postgres and MySQL: the most connections the app's pool opens. |
| `DB_INFRA_POOL_MAX` | `4` | Postgres and MySQL: the most connections of the small pool the cache, the sessions and uploads use. See [infrastructure connections](#infrastructure-connections). |
| `DB_MANAGED` | `true` | `false` when another tool manages the database's tables. See [a database another tool manages](#a-database-another-tool-manages). |
| `DB_QUERY_ROLE` | none | Postgres: the role `marmeon db:query` must be signed in as; signed in as another, it refuses. The app does not use it. See [a role that cannot read secret columns](#a-role-that-cannot-read-secret-columns). |

The database stores of the framework's packages (the cache, sessions, queue, live updates, authentication, the social accounts of OAuth, notifications, uploads and search) run on all three drivers, except the `database` driver of search, which does not run on MySQL ([the cache](cache.md#mysql), [the sessions](session.md#the-database-driver), [live updates](realtime.md#mysql), [authentication](authentication.md#mysql), [social accounts](oauth.md#mysql), [the queue](queues.md#mysql), [notifications](notifications.md#mysql), [uploads](storage.md#mysql)). A connection with a driver Marmeon does not know is refused with `D29`, before the first statement; the `database` driver of search stops the start with [Q9](errors.md#server-error-codes) on MySQL instead.

Opening a Postgres connection fails after ten seconds, instead of waiting for a host that does not answer; this holds for the app's pools and for the connection `marmeon migrate` takes its lock on. Set `?connect_timeout=<seconds>` in `DB_URL` for a server that needs longer: whole seconds from 0 to 2147483, anything else fails the start naming `DB_URL`; `0` waits without a limit, as before. The error is `D11` with the connection named. The same limit applies to the wait for a free connection of a full pool: that failure says that no connection was free within the timeout, and the cure is a larger `DB_POOL_MAX` or shorter transactions, not the network. A connection always runs in UTC: options in the URL (`?options=-c%20search_path%3Dapp`) are kept, and a `TimeZone` among them is replaced by UTC.

A Postgres or MySQL server is either the five variables `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` and `DB_PASSWORD`, or its
whole address in `DB_URL`. When `DB_URL` is set, it wins: the five are not read. `DB_URL` must start with the scheme of `DB_DRIVER`: `postgres://` or
`postgresql://` for `pgsql`, `mysql://` for `mysql`. A URL of the other driver fails the start, so a typo in `DB_DRIVER` never sends a password to the wrong
kind of server. With `DB_DRIVER=sqlite`, `DB_URL` is not used (it is still checked as a URL). The start fails with every wrong value named at once.

`DB_HOST` is a host name (letters, digits, `-` and `_` in labels joined by dots, with one trailing dot allowed, as in `db.default.svc.cluster.local.`; a name with
other characters is used in its ASCII form, `bücher.example` as `xn--bcher-kva.example`), an IPv4 address, an IPv6 address (with brackets or without), or the absolute path of a socket. Anything else (a `?`, `#`, `@`, `/` or a port in it) fails the start naming
`DB_HOST`, since it would change another part of the address: the TLS mode, the socket, the user or the port. The `host` of a [connection definition](#more-connections) takes the same forms and
fails with a `ConfigError` that names the connection. A MySQL definition that returns a key Marmeon does not read (`user`, `ssl`, `socketPath`: use `username`, the URL's `ssl-mode`, a `host` that is a path) fails the same way.
A MySQL URL is checked by the same parser that opens the connection, so a wrong parameter, `ssl-mode` or host fails the start; the files named by `ssl-ca`, `ssl-cert` and `ssl-key` are read at the first connection.

Postgres and MySQL have no default database name: without `DB_DATABASE`, or a `DB_URL` with the database's name in its path, the start fails with
`K6`, because two apps on one server that fell back to the same name would share every table, from users and sessions to the cache.
`DB_DATABASE=:memory:` is SQLite's and fails the same way.
An empty `DB_DATABASE=` counts as not set.

```text
[marmeon:K6] Invalid configuration — the application cannot start:
  • database: DB_DATABASE — set DB_DATABASE, or DB_URL with the database's name in its path — apps on one Postgres server share their tables otherwise (docs/database.md#configuration)
```

An app whose tables are in a database named `marmeon` sets `DB_DATABASE=marmeon`.

```sh title=".env"
DB_DRIVER=pgsql
DB_HOST=db.internal
DB_PORT=5432
DB_DATABASE=notes
DB_USERNAME=notes
DB_PASSWORD=secret
```

### SQLite

SQLite runs on `node:sqlite`, which is part of Node: no native addon, nothing to build. The file is created on the first query.
Its directory must exist, so the app checks it when it starts and stops with the path when it is missing:

```text
[marmeon:D11] The directory of the SQLite database for connection "default" does not exist: /srv/app/storage (sqlite storage/database.sqlite).
```

A file database runs in WAL mode, so the development server and a command such as `migrate` can work at the same time. A
statement that finds the file locked waits up to five seconds before it fails. A transaction takes the write lock when it begins
(`begin immediate`), so a worker, a scheduler and a web process on one file wait for each other instead of failing midway with
`SQLITE_BUSY`. That lock is taken even by a transaction that only reads, and other processes' writes wait for it, up to the busy
timeout: keep transactions short, and read outside a transaction when nothing is written. `DB_DATABASE=:memory:` keeps the database in
memory, which the `.env.test` of a new app does for its tests.

SQLite has one writer at a time, and the app's file has one connection. The [transactions](transactions.md) page explains what
that means inside a transaction.

### Postgres

Postgres needs the `pg` driver in your app:

```sh
pnpm add pg@^8
```

Install it as a dependency, not a dev dependency. Without it, the first query fails and names the command. With
`DB_URL=postgres://app:secret@db:5432/app`, the message reads:

```text
[marmeon:D11] Could not connect to the database connection "default" (pgsql postgres://app:***@db:5432/app): DB_DRIVER=pgsql needs the "pg" package, which is not installed in this app: pnpm add pg@^8
```

A connection of your own names itself instead: `The Postgres connection "reporting" needs the "pg" package, …`.

Give every package of your workspace that uses `@marmeon/database` the same `pg` version as the app. Otherwise pnpm installs `@marmeon/database` twice, see [One copy of a framework package](package-publishing.md#one-copy-of-a-framework-package).

The app does not connect to Postgres when it starts, so a command that sends no query works without a running server. The first
query connects, and a deployment's `marmeon migrate --force` is that first query, so it finds a missing driver or a wrong address
before any request does. The [deployment](deployment.md#drivers-what-an-app-installs) page lists every driver an app may need.

Values come back as the same JavaScript types on both drivers, so code and tests do not change with the database:

- A `bigint` column is read as a `number`. A value beyond `Number.MAX_SAFE_INTEGER` throws a `RangeError` instead of losing
  digits. Cast it to text in the query if you need such numbers.
- A timestamp is read as an ISO-8601 string in UTC, such as `2026-10-01T12:00:00.000Z`. The connection runs in UTC.
- A `date` is read as `YYYY-MM-DD`, as stored.

An error message names the connection and where it points, with the password masked. When the server drops an idle connection,
the pool replaces it and the log says so with a warning.

A connection in use can end too, for example when the server restarts in the middle of a transaction. The running or the next
statement then fails with an error, and so does its transaction. Your app keeps running, and the next query gets another
connection. The log also has a warning when the connection ends between two statements, or breaks without a message from the
server.

### MySQL

Select MySQL with `DB_DRIVER=mysql`, or return `driver: 'mysql'` from a [connection definition](#more-connections). The server and the
account are the variables of [Configuration](#configuration), with the port `3306` and the user `root` as defaults. What Marmeon reads of a MySQL database, and which privileges the role needs,
is under [the catalog of MySQL](#the-catalog-of-mysql); how migrations run on it is under [Migrations on MySQL](migrations.md#mysql).
How a repository writes a row without `RETURNING` is under [Writing on MySQL](queries.md#writing-on-mysql), and how it compares a key under [Reading on MySQL](queries.md#reading-on-mysql).

MySQL needs the `mysql2` driver in your app, as a dependency like `pg`:

```sh
pnpm add mysql2@^3
```

Version 3.x from 3.26.5 on: the first query refuses any other and names the command.

Two things do not run on MySQL. `marmeon db:query` and the database query of the MCP server refuse a MySQL connection with
[D29](errors.md#server-error-codes), because their read-only check is written for the SQL of the other drivers. The `database` driver of
search stops the start with [Q9](errors.md#server-error-codes); use [Meilisearch](full-text-search.md#meilisearch) there. A MariaDB server is refused with `D28`
whichever way the app selects MySQL.

Some queries you write yourself give wrong rows on MySQL without an error. [Queries MySQL answers wrongly](queries.md#queries-mysql-answers-wrongly) lists them, and what to write instead.

Marmeon supports MySQL 8.4, the long-term-support release, and MySQL 9 (9.7); its tests run against both. A newer server is not refused. MariaDB is not supported, and neither are TiDB and Vitess:
they speak the protocol but are other databases. Every new connection reads the server's version and refuses one that is not
supported with `D28`, and closes it:

```text
[marmeon:D28] The MySQL connection "default" was refused: the server is MariaDB; Marmeon supports MySQL 8.4 or newer, not MariaDB (server "11.4.2-MariaDB")
```

A server that reports a MySQL 8.4 version without naming itself, such as a proxy, cannot be told apart by name; the checks of the
session below are what remain.

The address is `mysql://user:secret@host:3306/app`. Its query string takes `ssl-mode` (`DISABLED`, `REQUIRED`, `VERIFY_CA` or
`VERIFY_IDENTITY`), `ssl-ca`, `ssl-cert` and `ssl-key` (paths of files), `connect_timeout` (seconds, as on Postgres) and `socket`
(the path of a Unix socket). Any other parameter makes the connection fail, so a URL cannot switch on `multipleStatements` or the
client's flags; the message names the parameter only when it is an option of the driver. Without `ssl-mode` the connection is not
encrypted. `REQUIRED` encrypts without verifying the server; `VERIFY_CA` checks the certificate against `ssl-ca` (or the system's
authorities); `VERIFY_IDENTITY` checks that the certificate is made for the host name of the URL as well, so its host must be the
server's name: an IP address fails the connection, since there is no name to check. `ssl-ca`, `ssl-cert` and `ssl-key` need a
`ssl-mode` other than `DISABLED`: without one the connection fails with a message that names them. A file that cannot be read fails
it with the error code, never the path.

Over TCP without TLS, a password account of MySQL (`caching_sha2_password`) can need the server's public key to log in. The server
asks for it until it remembers the password: at the first login after it starts, at the first login of a new account, after a password
change and after `flush privileges`. Marmeon lets the driver fetch that key only when the host is `localhost`, an address in
`127.0.0.0/8` written as four numbers, or the IPv6 loopback `::1`. Anyone on a network path could answer with a key of their own and
read the password. `localhost` is taken at its word: Marmeon does not check what the machine resolves it to. A short form such as
`127.1` or another name of the machine counts as a network host, and so does a Docker service name such as `mysql`. There the login
fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`, even if the same login worked before.

Set `ssl-mode` in the URL for such a host. Use `VERIFY_CA` with `ssl-ca` naming the server's certificate authority (MySQL writes its
own as `ca.pem` into its data directory), or `VERIFY_IDENTITY` for a certificate made for the host name. Without `ssl-ca`,
`VERIFY_CA` accepts a certificate of any public authority, whatever name it was made for. `REQUIRED` lets the login pass as well, but
it does not verify the server, so the password goes to whoever answers: use it only on a network you trust. A connection given by
`DB_HOST` or by the parts of a definition has no `ssl-mode`, so give it a `url` (`DB_URL`). A connection over a socket needs no TLS
and no key of the server.

Every connection of the pool is set up before its first query, and read back:

- The character set is `utf8mb4` and the collation `utf8mb4_0900_bin`, which is binary: `'A' = 'a'` is false, as on SQLite and
  Postgres. The record of migrations is created in that collation, and a database you create yourself should be.
- The time zone is UTC, so a `datetime` is read and written as UTC.
- The `sql_mode` is `ONLY_FULL_GROUP_BY`, `STRICT_TRANS_TABLES`, `STRICT_ALL_TABLES`, `NO_ZERO_IN_DATE`, `NO_ZERO_DATE`,
  `ERROR_FOR_DIVISION_BY_ZERO`, `NO_ENGINE_SUBSTITUTION`, `PIPES_AS_CONCAT` and `ANSI_QUOTES`: invalid values are errors instead
  of being cut, `'a' || 'b'` is `'ab'` and `"x"` is a name, as in SQL on the other drivers. `NO_BACKSLASH_ESCAPES` is not part of
  it, and a session that has it is refused: Kysely escapes a backslash in a literal and in a JSON path, which that mode would store
  doubled.
- `completion_type` is `NO_CHAIN`, so that a commit or rollback never starts another transaction, and `session_track_system_variables` names
  `time_zone`, `autocommit`, `character_set_client`, `character_set_results`, `character_set_connection` and `completion_type`: the server
  then reports in the answer when a statement of yours changes one of them, which the checks of a lease read.
- A session that does not report these values, or does not autocommit, is refused with `D28`.

The session is set up when a connection is opened and read back. A connection that goes back to the pool is reset with
`COM_RESET_CONNECTION`, which the server answers with an open transaction rolled back and the session's variables, user variables,
`lock tables` and `get_lock` locks, `sql_select_limit`, `foreign_key_checks` and prepared statements back at their defaults; then it is set up again, read in
full, and only a connection that reads as Marmeon set it goes back. Any failure of these steps closes it. A reset does not change the
database: one that a statement moved with `use` is closed instead of returned. The database a connection must return in is the one the
server reported when it was opened, so a name written in another case in the URL is no problem. Each return costs five round trips: the
reset, the set-up, the reading, and after each of the first two the driver asks for the client character set.

A value never becomes part of a statement's text. A statement with parameters is prepared on the server (`COM_STMT_PREPARE`) and run
with the values (`COM_STMT_EXECUTE`), so no `sql_mode`, client character set or version of the driver's formatter can make a value
SQL. A statement without parameters goes over the text protocol, and the text protocol never formats a value. This has these
consequences:

- The server counts the placeholders with its own parser, in the session's mode. When its count is not the number of values, nothing
  is run and the call throws a `TypeError`: `MySQL sees 1 placeholders in the statement and 2 parameters were given; a ? inside a
  comment, a string or a "name" is not one.` A `?` inside a string, a comment, a `/*+ */` hint or (with `ANSI_QUOTES`) a `"name"`
  is no placeholder; one inside `/*! … */` is, and it binds a value like any other.
- MySQL cannot prepare some statements (`LOCK TABLES`, `BEGIN`, `SAVEPOINT`, `USE`, `XA`, `HANDLER`, `LOAD DATA`, `PREPARE`). They run
  without parameters, as before. With one, MySQL refuses the prepare with an error (`ER_UNSUPPORTED_PS` on MySQL 8.4; MySQL 9 refuses a parameter it cannot prepare with its own error), and nothing is retried as text.
- A connection holds at most 16 prepared statements; the least recently used is closed beyond that. The reset when the connection goes
  back closes them all, so none is left between leases. The server's `max_prepared_stmt_count` (16382 by default) counts the statements of
  all clients together, and a pool of many connections can reach it with a limit of 16 each.
- Statement text that MySQL reads is still the one Kysely writes: names, JSON paths and `sql.lit()` / `sql.raw()` text. A change the app
  makes to its own session inside a lease (`sql_mode`, `set names`) holds until the connection goes back and then affects only that
  text, never a value. So an answer that says that the session has `NO_BACKSLASH_ESCAPES`, or names a client character set other than
  `utf8mb4` (`set names latin1`, `set names gbk`; the server tells so with its session tracking, which Marmeon sets on every connection:
  `session_track_system_variables` names the six variables listed above), makes every later
  statement of the lease fail with `D28`, with nothing sent, and the connection is closed. The same holds for an answer that says
  `autocommit` is OFF, or `completion_type` is not `NO_CHAIN` (every connection is set to it): a commit would chain a new transaction, and the next
  statement is refused before it goes out, so nothing is committed. See [Transactions on MySQL](transactions.md#on-mysql). A lease in which an answer said so is not
  given back either, so the next one is not refused. Only what an answer says counts. A routine that sets the mode and sets it back
  stays unnoticed when the flag is gone from the answer of its call, and so does a failed statement that sent no OK packet: nothing
  is affected but the text Kysely writes. The same holds for a lease that empties `session_track_system_variables` itself, which tells
  nothing about what it changes afterwards; the way back resets it. A routine that sets the mode only inside itself can leave the bit on in its answer and make the rest of
  the lease fail, which fails closed. A value is a value in any case. Another time zone is not refused inside a lease; the connection
  is reset when it goes back, and one that a `use` moved is replaced.
- A statement prepared before a `use` keeps reading the database it was prepared in. When the server tells of the change of database
  (Marmeon sets `session_track_schema = 1` on every connection), the statements of the lease are prepared anew; if a lease switches that
  off, or a proxy keeps no session state, a statement text that was used before `use` still reads the old database in that lease.

The way back of a released connection has the connect timeout as its limit, statements that still run before the reset included: a
connection that does not answer by then is closed. A statement that you wait for has no limit of its own.

A parameter is a string, a number, a `bigint`, a boolean, a `Date`, a `Uint8Array` or `null`, the same as on SQLite. Anything else
throws a `TypeError` naming the parameter before the statement is sent: an object, an array (`JSON.stringify` a JSON value),
`undefined`, a number that is not finite, an invalid `Date` and a `Date` outside the years 0 to 9999. A `bigint` is sent as a 64-bit
integer, unsigned beyond 2^63 − 1; one outside −2^63 to 2^64 − 1 throws. A statement holds one SQL statement, and
`LOAD DATA LOCAL INFILE` is switched off.

Values come back as on the other drivers:

- A `boolean` column (`tinyint(1)`) is read as a `boolean`.
- A `bigint` column is read as a `number`; a value beyond `Number.MAX_SAFE_INTEGER` throws a `RangeError` once the whole result has
  been read, and the connection goes on. Cast it to text to read it.
- A `float` column is read with 6 significant digits, as MySQL's text protocol writes it (`1.1`, `1.23457` for 1.2345678, `16777200` for
  2^24 + 1), the same from both protocols; use `double` for more. A `time` is read as text without
  trailing zeros of its fraction (`12:00:00.25`).
- A `datetime` or `timestamp` is read as an ISO-8601 string in UTC, such as `2026-10-01T12:00:00.000Z`. Write it as a `Date` or as
  text without the `Z` (`2026-10-01 12:00:00.000`): MySQL refuses a literal with the `Z`. Text of the form `2026-10-01T12:00:00.000Z` (up to six
  decimals) is accepted for a timestamp column of the migrations, as an inserted or updated value and on the right of a comparison, `in` or `between`; the
  `Z` and the `T` are rewritten for you. Anywhere else, pass a `Date`.
- A `date` is read as `YYYY-MM-DD`, a `decimal` as text (`'12.50'`), `json` parsed as `JSON.parse` does (an integer beyond 2^53 is a rounded number, as on the other drivers), and a `blob` as bytes.

## More connections

Another database is a definition with a name. It reads its own variables, which are checked at the start like all
configuration. This one gives the cache and the sessions a SQLite file of their own:

```ts title="config/database.ts"
import { env } from '@marmeon/core';
import { defineConnection } from '@marmeon/database';

export const SystemDatabase = defineConnection('system', {
  env: env({
    SYSTEM_DB_DATABASE: env.string().default('storage/system.sqlite'),
  }),
  resolve: (e) => ({ driver: 'sqlite', database: e.SYSTEM_DB_DATABASE }),
});
```

List the definition in `config` of `defineApplication()` in `bootstrap/app.ts`, or of the module that needs it. `resolve`
returns `{ driver: 'sqlite', database }`, or a Postgres or MySQL server (`driver: 'pgsql'` or `driver: 'mysql'`). Like the default connection, a server is its parts, `host`,
`port`, `database`, `username` and `password`, or the whole address in `url`, which wins when both are given. Without `url`, the
parts default to `127.0.0.1`, `5432` (MySQL: `3306`), `postgres` (MySQL: `root`) and no password, and `database` is required. A MySQL `url` has the scheme `mysql://` and only the
query parameters [listed below](#mysql); a Postgres `url` must not be a `mysql://` one. A definition that breaks a rule fails the start naming the connection. `poolMax` and
`infrastructurePoolMax` size its pools, 10 and 4 by default. A reporting database that reads both ways:

```ts title="config/reporting.ts"
import { env } from '@marmeon/core';
import { defineConnection } from '@marmeon/database';

export const ReportingDatabase = defineConnection('reporting', {
  env: env({
    REPORTING_DB_HOST: env.string().default('127.0.0.1'),
    REPORTING_DB_PORT: env.port().default(5432),
    REPORTING_DB_DATABASE: env.string().default('reporting'),
    REPORTING_DB_USERNAME: env.string().default('postgres'),
    REPORTING_DB_PASSWORD: env.string().default(''),
    REPORTING_DB_URL: env.url({ protocols: ['postgres', 'postgresql'] }).optional(),
  }),
  resolve: (e) => ({
    driver: 'pgsql',
    url: e.REPORTING_DB_URL,
    host: e.REPORTING_DB_HOST,
    port: e.REPORTING_DB_PORT,
    database: e.REPORTING_DB_DATABASE,
    username: e.REPORTING_DB_USERNAME,
    password: e.REPORTING_DB_PASSWORD,
    poolMax: 5,
  }),
});
```

`default` is the name of the connection of `DB_DRIVER`, and `defineConnection('default', …)` throws. Ask `Connections` for any
connection by its name:

```ts title="modules/reports/MonthlyReport.ts"
import { Connections, type Connection } from '@marmeon/database';
import type { ReportingTables } from './tables.ts';

export class MonthlyReport {
  readonly #reporting: Connection<ReportingTables>;

  constructor(connections: Connections) {
    this.#reporting = connections.get<ReportingTables>('reporting');
  }

  totals() {
    return this.#reporting.selectFrom('orders').select(['month', 'total']).orderBy('month').execute();
  }
}
```

A Postgres definition can set `queryRole`, the role [`marmeon db:query`](#a-role-that-cannot-read-secret-columns) must be signed in as.

Without a type argument, `get()` types the connection with your app's tables. A name that no definition has throws at once, with
the names it knows:

```text
[marmeon:D11] Database connection "reporting" is not configured. Known: default, system. Add one with defineConnection('reporting', …) in the app's config.
```

Connections open on their first query and close when the app shuts down.
[Migrations](migrations.md#migrations-on-another-connection) and [repositories](queries.md#another-connection) can work on another
connection too.

## Infrastructure connections

Some writes must never be part of your app's transaction. A failed sign-in counted inside a transaction that rolls back would be
uncounted, and the next guess would get through. A lock taken inside one would be invisible to other processes until the commit.
So the database drivers of the [cache](cache.md#the-database-driver-and-transactions), the
[sessions](session.md#the-database-driver), [uploads](storage.md#the-uploads-table) and [live updates](realtime.md#the-database-driver) write on a connection that never joins a
transaction:

| Their connection | What they get | Inside an open transaction of the app |
| --- | --- | --- |
| Postgres | A small pool of its own to the same database, opened on first use: `DB_INFRA_POOL_MAX` connections, or `infrastructurePoolMax` of a `defineConnection()`. | Works. Their writes are committed at once and survive a rollback. |
| MySQL | A pool of its own to the same database, as on Postgres: `DB_INFRA_POOL_MAX` connections, or `infrastructurePoolMax`. | Works for the cache, the sessions, live updates and uploads. Their writes survive a rollback. |
| SQLite, a file of its own | That file. | Works. |
| SQLite, the app's own file | The file's one connection, shared. | Every statement throws an `InfrastructureTransactionError`, which says what to do. |

The pool of its own on Postgres keeps transactions that wait for a rate limit from taking every connection that the rate limit
needs. On SQLite a second connection to the app's file would wait for the open transaction's lock, forever if the transaction
waits for it. So on SQLite give the cache, the sessions and uploads a file of their own, as `config/database.ts` above does,
and point them at it with `CACHE_CONNECTION=system`, `SESSION_CONNECTION=system`, `LIVE_CONNECTION=system` and `UPLOADS_CONNECTION=system`. Outside a
transaction the app's own file works as well. Never point two connection names at the same SQLite file: a transaction of either
holds the file for both. On Postgres there is nothing to configure.

## Kysely and its version

The query builder is [Kysely](https://kysely.dev), and the framework pins it to one exact version. You write its builder through
`@marmeon/database` and never install or import the `kysely` package yourself, so the app and the framework use the same copy. Only `@marmeon/database` depends on it; the other packages of the framework take the
builder and its types from there, as your app does.
A Kysely update that changes the builder's shape comes only in a major version of Marmeon, except for a type that Kysely corrects or
tightens: see [releases](releases.md#libraries-the-framework-builds-on), which also lists what else it promises.

## Inspecting a connection

`marmeon db:show` prints where a connection points, its server's version and its tables with their number of columns and rows:

```sh
pnpm marmeon db:show
pnpm marmeon db:show --database=system
```

The password in the address is masked. `--database` names a connection, `default` without it.

The target shows the host, port and database, the user name, and of the query string only what says where the server is and how it is reached: on Postgres `host`, `port`, `sslmode` and
`application_name`, on MySQL `ssl-mode` and `socket`. The password, every other parameter (a key path, an `options` string) and the fragment never reach the output,
whether the address came from `DB_URL`, from `DB_PASSWORD` or from a connection's `password` option.

`--json` prints a [machine-readable document](console.md#machine-readable-output): `format`, `connection`, `driver` (`sqlite`,
`pgsql` or `mysql`; see [the catalog of MySQL](#the-catalog-of-mysql)), `target` (as in the text, without the driver in front), `server`, `tables` (each with
`name`, `schema` — `null` for SQLite and MySQL — `columns` and `rows`) and `warnings`.

## Querying a connection

`marmeon db:query` runs one read-only query and prints the rows as a table, or as a document with `--json`:

```sh
pnpm marmeon db:query "select id, email from users order by id"
echo "select count(*) from orders" | pnpm marmeon db:query --stdin --json
pnpm marmeon db:query "select * from things" --database=system --limit=20
```

Pass the SQL as one argument or, with `--stdin`, on standard input (at most 64 KiB, read to its end) — one of the two, not both.
`--database` names a connection, `default` without it. `--limit` is the number of rows to keep, 1 to 1000, 100 without it; one
row more is read to tell whether there were others. `--timeout` is the seconds Postgres may work on the query, 1 to 60, 10 without
it. A wrong call (both or neither of the SQL and `--stdin`, a value out of range) ends with exit code 2; a query the database
cannot run ends with exit code 1, and a query the command refuses (a write, a secret column, a connection that `--managed-only` rules
out, a role other than the expected one, a record of migrations that cannot say which columns are secret) with exit code 3 — in both the reason is on stderr and nothing on
stdout, with `--json` as well. The reason of a refusal is one line, the last that starts with `db:query refused:`.

A connection with `managed: false` has no known secret columns, so every column of it is readable. `--managed-only` makes the
command refuse such a connection before it runs anything; the [MCP `query` tool](mcp.md#query) passes it.

The command runs only with `NODE_ENV=development` or `NODE_ENV=test`, where there is a development database to look into; with any
other value, and with none, it ends with exit code 1 before it reads anything. For a running production app,
[`tinker`](console.md#tinker) is the tool.

It never goes through the app's connection pool. It opens a connection of its own and the database keeps that one read-only:
SQLite opens the file read-only and refuses everything but a plain `SELECT` through its authorizer; Postgres runs the statement in
a `READ ONLY` transaction of the `REPEATABLE READ` level, as one statement through the extended protocol, after `EXPLAIN` has shown
the plan Postgres will run and the plan has been checked. What is refused, as a list of classes:

- every statement that is not one `SELECT`, `WITH … SELECT`, `VALUES` or `TABLE`: writes, schema changes, transaction control,
  `PRAGMA`, `COPY`, `SET`, locking clauses such as `FOR UPDATE`, a second statement after the first;
- functions with side effects: on Postgres every volatile function (`nextval`, `set_config`, `pg_terminate_backend`,
  `pg_advisory_lock`, `pg_notify`, …) and a list of others that read the server's files, settings or other databases
  (`pg_read_file`, `current_setting`, `dblink`, `lo_*`, `table_to_xml`, `query_to_xml`, …); on SQLite `load_extension` and the
  tokenizer registration;
- relations that hold copies of values or credentials: on Postgres `pg_statistic` (and so `pg_stats`), `pg_authid`,
  `pg_user_mapping`, `pg_subscription`, `pg_largeobject`, `pg_db_role_setting` and `pg_settings`, and the TOAST tables; on SQLite
  `sqlite_stat*`;
- the secret columns of the migrations ([`secret()`](migrations.md#secret-columns)) that the query reads where the check sees them.
  On Postgres the check reads the plan: a scan of a table with secret columns is refused when the plan names one of them anywhere,
  or reads the table's whole row. On SQLite the authorizer refuses a read of a secret column and of a full-text index over it. On both
  drivers a generated column of a table with secret columns counts as secret. The message names the column, as `users.password`. A column stays secret while a pending migration
  renames or drops it: the database still holds it until `migrate` has run. When the record of migrations cannot say which columns
  are secret — the database has tables and no record, a migration that ran has no file, its file changed, or it has no recorded checksum — the query is refused (exit code 3)
  and the message names what to fix. A column of the database that no migration that ran describes — a table made by raw SQL, or one
  whose migration the record lost — counts as secret too, until `migrate` or a migration describes it.

The check of secret columns is help, not a guarantee. A function of the database, a view that calls one, or a table the check does
not match can return the value without naming the column where the check looks, and the value then comes back like any other. The limits below
name the ones that are known. When a person or an agent must not read the secret columns, give the command a database role that
cannot: see [a role that cannot read secret columns](#a-role-that-cannot-read-secret-columns).

Which statements, functions and relations are refused may grow in any release: gaps are closed as they are found, and the command's name,
options and document stay as they are.

The answer is limited and masked before it leaves the process:

- text cells are masked by the app's [redactor](logging.md#patterns-of-your-own) and cut at 4096 characters (`cut` counts the cells
  that were); binary cells are written as `[binary N bytes]`; big integers and dates are text;
- A result stops at 4 MiB (as JSON, after the cutting) on both drivers, with `truncated: true`; the first row is always returned.
  Postgres reads it through a cursor. On Postgres `text`, `varchar`, `json`, `jsonb` and `xml` values are cut on the server, `bytea` becomes its size, and any other value
  above 64 KiB arrives as `NULL` and counts in `cut`. The server still computes each value in full (`repeat('x', 1e9)`); only
  `--timeout` bounds that;
- the text output writes the control characters of a cell or a column name out (`\u001b`), as all console output does.

`--json` prints a [machine-readable document](console.md#machine-readable-output): `format`, `connection`, `driver` (`sqlite` or
`pgsql`), `columns` (each with `name` and `type`: the declared type on SQLite — `null` for an expression — and the type's name on
Postgres), `rows` (arrays in the order of `columns`), `truncated` (there were more rows than `--limit`, or the 4 MiB were reached),
`cut` and `warnings`.

The limits that stay open, on purpose:

- **The record of migrations is trusted.** Which columns are secret is read from the migrations the record says ran. A record
  that lost rows while their migrations' changes stayed in the database (edited by hand, or a crash between a migration and its
  row) can make a column that a lost migration marked secret look like the one an earlier migration described under the same
  name. `marmeon migrate:status` shows such a migration as pending.
- **Functions and views of the database are trusted.** On Postgres a function that is not volatile, a view, an operator and a cast
  that already exist in the database run as they are: a PL/pgSQL function marked `STABLE` can hide a volatile statement, and a
  function, or a view that calls one, may read what the migrations mark secret on its own. A materialized view over a secret column is refused, but
  one over a function that reads a secret table is not: `pg_depend` does not know what a function's body reads. A function of the app marked `IMMUTABLE` or
  `STABLE` may already run while `EXPLAIN` plans the query, before the check looks at it.
- **Virtual tables made by raw SQL are refused whole**, a full-text table among them, like any table no migration describes: what
  they keep is not known, and a trigger may have copied a secret into them. Full-text shadow tables are withheld too, and an FTS4 table declared with `content=<table>` cannot be read on the read-only connection at all. Generated
  columns of a table with a secret column count as secret themselves.
- **On Postgres a table in another schema with the name of a migrated table is held to that table's description:** its columns of the
  same names are read as described, since tables are matched by their bare name.
- **Values over 1 MiB** are refused on SQLite: ask for `length()` or `substr()` instead.
- **A connection set to `managed: false` knows no secret column:** every column is readable, because the secret columns come from the
  migrations.
- **`--timeout` bounds Postgres only.** SQLite has no way to interrupt the query: the process limit of whoever runs the command
  (the shell's `timeout`, the tool that starts it) is the bound.
- **The connection is the one `.env` names.** When the development `.env` points at a shared or production database, the command
  reads that database, read-only but readable. Rows are personal data: whatever prints them — a terminal, a log, an agent's
  transcript — holds them.

### A role that cannot read secret columns

The check of `db:query` is help. On Postgres the guarantee is a database role without `SELECT` on the secret columns: the database
refuses every query of that role that reads them, in a select list, a condition, a function call or the whole row. Postgres grants
`SELECT` on single columns. `.marmeon/schema.json`, which `marmeon schema:project` writes, marks each secret column `"secret": true`.

Grant the role a list of columns on each table it may read, and nothing else. A table you do not grant stays unreadable, and so does
a column a later migration adds: the list fails closed. The role also needs `SELECT` on `migrations`, which `db:query` reads to learn
the secret columns, and no right to create objects, since an operator or a function it creates could run with the app's rights.
Run the block as a superuser connected to the app's database (`psql -d app`): the rights on `public` and the default privileges
belong to one database, and run from another they change that one without a word.

```sql
create role app_reader login;
grant connect on database app to app_reader;
grant usage on schema public to app_reader;
grant create on schema public to app;
revoke create on schema public from public;
alter default privileges for role app revoke execute on functions from public;
grant select on migrations to app_reader;
grant select (id, title, body, created_at, updated_at) on posts to app_reader;
grant select (id, name, email, email_verified_at, locale, created_at, updated_at) on users to app_reader;
```

Postgres 15 and newer leave out the right to create in `public` for new databases. A cluster upgraded from an older version keeps it,
so the `revoke` stays in the recipe. On such a cluster `public` belongs to the superuser and the app's role `app` creates its tables
through that right of `public`: grant it to `app` before the `revoke`, or `migrate` fails. Postgres lets every role run a new
function; `alter default privileges` takes that right away for the functions `app` creates from now on, so a function the role
should call needs its own `grant execute`. Set the role's password with `\password app_reader` in `psql`, so it is in no file. In
the app's database, `select has_schema_privilege('app_reader', 'public', 'create')` must answer `f`, and `select defaclacl from
pg_default_acl where defaclrole = 'app'::regrole and defaclobjtype = 'f'` must answer one row, `{app=X/app}`:
no row means the block did not run in this database, and an entry that starts with `=` means every role still runs new functions.

To run `db:query` as the role, put the role's address into `DB_URL` in the real environment of the command, which wins over `.env`
([the environment files](configuration.md#the-environment-files)). `DB_URL` is the address of the connection `default`; another
connection reads its own variables, so `--database` reaches a connection the role does not cover unless you set those too. A missing
`DB_URL` falls back to the `DB_URL` of `.env` without a message. An empty `DB_URL` does not: it hides that one, and `DB_HOST` and the
other parts of `.env` are used. A query of a secret column as the role fails with the database's `permission denied`. On SQLite there
are no roles: the check is all there is.

Make `db:query` refuse any other role. Put this line into `.env`, next to the app's address:

```bash
DB_QUERY_ROLE=app_reader
```

Do not set it only in the environment of the agent or the command: there it is missing together with `DB_URL`. Add the line to
`.env.example`, so that your colleagues get it. For a named connection, add `queryRole` to what the `resolve` of its
[definition](#more-connections) returns, as a literal:

```ts
queryRole: 'reporting_reader',
```

`db:query` compares the login and the current role with the value, exactly as `select current_user` writes them. A role that the
URL or a setting of the login or the database (`alter role … set role`, `alter database … set role`) switches to is refused. Test
the setting once for each connection: run `db:query` without the variable that holds the role's address, with `--database=<name>`
for a named connection. It must refuse, and the refusal must name `DB_QUERY_ROLE` or `queryRole`. Another refusal, such as one
about the record of migrations, proves nothing.

An empty `DB_QUERY_ROLE`, a misspelt variable name or a misspelt key in a definition of a Postgres connection turns the check off
without a message. An empty one in the environment of the command or in `.env.{NODE_ENV}` hides the line in `.env`, so leave it
out there. An empty `queryRole` stops the start. The setting is help against a wrong connection; the guarantee is the role and its
missing grants. A SQLite connection with the setting is refused, and `db:query` refuses MySQL anyway.

What the role does not cover:

- **Views and functions run with their owner's rights.** A view or materialized view you grant the role returns what its owner reads,
  and every role may call a function that existed before the `alter default privileges`, or that another role created, unless you
  revoke it from `public`. Grant no view or materialized view over a secret column, and revoke `execute` from `public` on a
  `SECURITY DEFINER` function that reads one.
- **A grant of a whole table covers every column, also those a later migration adds.** Grant columns, not tables.
- **A copy is readable.** A value copied into a column the role may read, by the app or by a trigger, comes back.
- **Access to the app is access to its credentials.** Whoever can read `.env` or run commands in the app has the app's own role.

MySQL grants `SELECT` on single columns the same way ([MySQL](#mysql)). A histogram on a column
(`analyze table … update histogram`) can show its values to a role with a privilege on another column of the table, so create none on a secret column.

## When a table is missing

A query on a table that does not exist yet fails like any error. In development, the error page names the cause: the migrations
that have not run yet, and the command that runs them, `marmeon migrate`. When every migration has run, it suggests a migration
that creates the table. The [migrations](migrations.md) page explains both commands.

## Where the secret columns and soft deletes come from

A connection learns which columns are secret and which tables have soft deletes and timestamps from your migrations: the schema they
describe is computed from the migration files ([what the migrations describe](migrations.md#what-the-migrations-describe)), not
read from tables of the database. The database is asked which migrations ran, and only that. When it lacks one the code has, because the
app started before `marmeon migrate` or after a rollback, the connection refuses every query with a `MigrationStateError` (D2) that
names the missing migrations, and it answers again within a second of `marmeon migrate`. When the record of migrations is of a newer
release, or there is none next to tables, it refuses with D1. [How the migrator keeps track](migrations.md#how-the-migrator-keeps-track)
lists the states: a password hash or a deleted row is never shown because a migration was missing.

## A database another tool manages

Marmeon refuses to guess. A connection that has tables but no record of migrations, which Marmeon's own `migrate` writes, is
refused with error D1: without the migrations the app cannot tell which columns are secret or which rows are soft-deleted, and it never
reads that as "none". That includes a database whose tables are made by another tool, a restore
that lost the record, and a Postgres role without privileges on it. A MySQL role without privileges on `migrations` does not see the
table at all: a managed connection then sees tables without a record and is refused (D1), and a connection with `managed: false` is not
refused for the record it cannot see. See [the catalog of MySQL](#the-catalog-of-mysql).

For your own database that Marmeon is to migrate from now on, do not use `managed: false`: run `marmeon migrate`, which writes the
record of migrations and runs the migrations. Tables it did not make stay as they are and unknown to Marmeon: `migrate` names
them, and a table has no secret columns, soft deletes or timestamps unless a migration creates it. For a database that another tool owns,
say so on the connection:

```ts title="bootstrap/app.ts"
defineConnection('legacy', {
  env: env({ LEGACY_URL: env.url() }),
  resolve: (e) => ({ driver: 'pgsql', url: e.LEGACY_URL, managed: false }),
});
```

The default connection takes `DB_MANAGED=false` instead. With `managed: false` the connection reads no migrations, but the database's
catalog, as it always did: it knows every table and column that exists, their foreign keys and unique indexes, and no secret
columns, no soft deletes, no timestamps; the query builder treats every column as an ordinary one. A change another tool makes to the
tables is known to the connection after the schema change it made itself, or after a restart. `marmeon migrate`,
`migrate:fresh` and the other migration commands refuse to touch it, and a migration cannot run on it. A connection that Marmeon
migrates and reads through a role with privileges on the record of migrations stays the default. A connection that has the record of migrations
Marmeon writes (a table `migrations` with the columns `batch, checksum, id, module, name`, or `batch, id, module, name` as 0.3 wrote them) is refused with `managed: false` as well (D1): Marmeon
migrates it, so the option would hide its secret columns. A `migrations` table of another shape is another tool's.

The generated file knows no table of such a connection, so `PrimaryKeyOf<'orders'>` is `never` and a repository's `find()` refuses
every key until you declare it, once per table, next to your types for the tables:

```ts title="bootstrap/keys.d.ts"
declare module '@marmeon/database' {
  interface PrimaryKeys {
    orders: 'id';
  }
}
```

At run time the repository reads the key from the database's catalog. See [primary keys](queries.md#table-types).

### The catalog of MySQL

Marmeon reads the tables of the database the connection's URL names from `information_schema`: columns, single-column foreign keys,
unique indexes and the primary key. It does so on a connection with `managed: false`, and in the check after a migration. What it
cannot read exactly it leaves out, as the other drivers do: a foreign key over several columns, a foreign key to a table of another
database or to a column that is no unique key of its own, a primary key or unique index on a prefix of a column or on an expression (a prefix index compares only the first characters, and under a
collation such as `utf8mb4_0900_ai_ci`, the default of MySQL 8, two values that `=` calls equal can have different prefixes: the index lets
both in, and a lookup through it misses one; the collation of the column counts, not that of the connection), and views.

The role must see every table. MySQL shows a role only the tables it has a privilege on, and a table it does not show does not exist
as far as Marmeon can tell. That has six consequences:

- A migration's check after it ran counts the table as missing and fails the migration (on MySQL the steps that ran stay: every
  `create` and `alter` commits at once, so nothing is rolled back).
- A foreign key to a table the role does not see, or to a column it does not see, gives no relation. Neither does a table of which the
  role does not see every indexed column: its foreign keys are left out whole, because a key it sees one column of may be a longer one. A key
  of several columns is never read as a key of one. Grant a privilege on the whole table, not on single columns, or the relations are missing.
- On a connection with `managed: false`, a role that does not see `migrations` is not told that Marmeon migrates the database (error D1),
  and no secret column is known. Give such a role `select` on every table of the database.
- A role that sees `migrations` and not `migration_interruption` cannot say whether a migration has not finished, so every query of a
  managed connection fails with error D32. Grant it `select` on both ([a migration that stopped halfway](migrations.md#a-migration-that-stopped-halfway)).
- When an earlier migration's table is the one the role does not see, `migrate` stops before it runs anything, with error D3.
- On a connection with `managed: false`, a role that does not see `notification_delivery_proofs` delivers notifications without
  [delivery proofs](notifications.md#the-notifications-table), and nothing reports it.

The check of the tables of the cache, sessions, queue, live updates, notifications and uploads refuses a trigger on them (see the MySQL sections of [the cache](cache.md#mysql), [uploads](storage.md#mysql) and [notifications](notifications.md#mysql)), but MySQL shows a trigger only to a role with the `TRIGGER` privilege on the table. Marmeon does not ask for that privilege, since it would let the app create triggers, so for a role without it the check finds none.

`migrate:fresh` drops all tables with one `drop table`, with the foreign key checks on, and the views after them: the keys between the
tables are no obstacle. A key from a table of another database is an obstacle: the server refuses (error 3730) and, on InnoDB, drops none
of the tables, and the views stay too. Drop that table, or its key, first. Another storage engine may drop table by table. A table the role does
not see is not dropped, and a view of another database that reads a dropped table stays and fails when it is read. A drop commits an open transaction on MySQL.

`db:show` prints the server as `MySQL` and its version; its tables carry no `schema`.

## Readiness

The app's readiness check, `/up/ready`, sends `select 1` to every configured connection. One that does not answer makes the
instance "not ready" and is named in the answer, also when the database lacks migrations the code has (D2), its record of migrations cannot be
read (D1) or, on MySQL, a migration has not finished (D32). The [health checks](health.md#liveness-and-readiness) page explains readiness.

## Testing

`createTestApp(application, { database: 'refresh' })` of `@marmeon/testing` gives each test a real database, migrated once and
rolled back after every test. The [database testing](database-testing.md#how-the-database-is-reset) page explains it.
