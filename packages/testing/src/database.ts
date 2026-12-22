import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { environment, Logger, resolveConfig, type Application } from '@marmeon/core';
import { withCode, withoutCode } from '@marmeon/core/internal';
import type { Transaction } from '@marmeon/database';

type DatabaseModule = typeof import('@marmeon/database');
type Env = Readonly<Record<string, string | undefined>>;

/** Per process (a Vitest worker): the databases already created and migrated. */
const prepared = new Map<string, Promise<void>>();

/**
 * Where a refreshed test app keeps its data: one database per test worker — a SQLite
 * file under the app's `storage/framework/testing/`, or a Postgres or MySQL database named after the app's with `_test_` and the worker process — so parallel
 * workers never meet. Returns the environment that points the app there.
 */
export interface WorkerDatabase {
  readonly key: string;
  readonly env: Record<string, string>;
  /** Postgres and MySQL: the app's own URL, to create and drop the worker's database from. */
  readonly adminUrl?: string;
}

/** The database drivers a test app's own database is made, migrated and emptied on, and what the helpers say of another one. */
const TEST_DATABASE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;
const TEST_DATABASE_FEATURE = { what: 'A test app with a database', instead: 'point the default connection at one' };

export async function workerDatabase(root: string, env: Env): Promise<WorkerDatabase> {
  const { DatabaseConfig, requireDriver } = await import('@marmeon/database/internal');
  const config = (await resolveConfig([DatabaseConfig], env)).get(DatabaseConfig) as {
    default: import('@marmeon/database').ConnectionOptions;
  };
  const options = config.default;

  // Before any directory or database is made: a driver this helper has no SQL for must not fall into the Postgres path below.
  requireDriver(options.driver, TEST_DATABASE_DRIVERS, TEST_DATABASE_FEATURE);
  if (options.driver === 'sqlite') {
    // A file, not `:memory:`: an in-memory database lives only as long as its connection, and every test app has its own.
    // Inside the app, not the shared temporary directory: there, other users could predict the name and plant a file or link.
    // Named after the process, not the pool slot: Vitest hands a slot to the next file while the previous file's worker is still
    // shutting down, and the next file deletes and migrates the file anew — under the old worker's open connection.
    const file = join(root, 'storage', 'framework', 'testing', `database-${process.pid}-${threadId}.sqlite`);

    // Before the app boots: the connection check wants the folder to exist.
    mkdirSync(dirname(file), { recursive: true });
    if (!cleaned.has(file)) removeStaleDatabases(dirname(file), file);

    return { key: file, env: { DB_DRIVER: 'sqlite', DB_DATABASE: file } };
  }

  // Only Postgres and MySQL are left: a driver added to the list above stops here until it has its own database.
  if (options.driver !== 'pgsql' && options.driver !== 'mysql')
    throw new Error(`A test app with a database has no worker database on the ${String(options satisfies never)} driver.`);
  const mysql = options.driver === 'mysql';
  // The way the driver reads the name back from the URL: `pg-connection-string` with decodeURI, MySQL's with decodeURIComponent.
  const decode = mysql ? decodeURIComponent : decodeURI;
  const url = new URL(options.url);
  // Per app too (like the SQLite file): two apps' tests in one worker must not share a schema.
  // A run of the repository's own tests tags its databases with the run's tag, so the teardown of another run leaves them alone.
  const tag = process.env.MARMEON_TEST_DATABASE_TAG ? `${process.env.MARMEON_TEST_DATABASE_TAG}_` : '';
  // Named after the process, not the pool slot (see the SQLite file): Vitest can give one slot to two files at once, and they would drop each other's database.
  const prefix = databasePrefix(
    decode(url.pathname.slice(1)) || 'marmeon',
    tag,
    root,
    mysql ? MYSQL_NAME_LIMIT : POSTGRES_NAME_LIMIT,
    mysql ? (text) => [...text].length : (text) => Buffer.byteLength(text),
  );
  const name = `${prefix}${process.pid}_${threadId}`;

  // Both servers would cut or refuse a longer name, and the drop and the sweep would then name another database than the one created.
  if (mysql) {
    if ([...name].length > MYSQL_NAME_LIMIT)
      throw new Error(
        `The test database name "${name}" is longer than the ${MYSQL_NAME_LIMIT} characters MySQL allows: shorten MARMEON_TEST_DATABASE_TAG.`,
      );
  } else if (Buffer.byteLength(name) > POSTGRES_NAME_LIMIT) {
    throw new Error(
      `The test database name "${name}" is longer than the ${POSTGRES_NAME_LIMIT} bytes Postgres allows: shorten MARMEON_TEST_DATABASE_TAG.`,
    );
  }

  // The driver reads the name back with `decode`: a name it would read as another one must not get created.
  url.pathname = `/${name}`;
  let readBack: string | undefined;

  try {
    readBack = decode(url.pathname.slice(1));
  } catch {}

  if (readBack !== name)
    throw new Error(
      `The test database name "${name}" does not survive being written into the URL (a "%" or a character a URL escapes): rename the database "${decode(new URL(options.url).pathname.slice(1))}".`,
    );

  return { key: url.href, env: { DB_DRIVER: options.driver, DB_URL: url.href }, adminUrl: options.url };
}

const POSTGRES_NAME_LIMIT = 63;
const MYSQL_NAME_LIMIT = 64;

/**
 * Creates and migrates the worker's database once per process (fresh at the start: a stale one from
 * an earlier run is dropped). Runs on the first refreshed app, before it isolates itself.
 */
export function prepareWorkerDatabase(database: DatabaseModule, app: Application, worker: WorkerDatabase): Promise<void> {
  const { key } = worker;
  let ready = prepared.get(key);

  if (!ready) {
    ready = (async () => {
      const connections = app.container.make(database.Connections);
      const options = connections.options();

      if (options.driver === 'sqlite') {
        for (const suffix of ['', '-wal', '-shm']) rmSync(`${options.database}${suffix}`, { force: true });
      } else if (options.driver === 'pgsql') {
        await recreatePostgresDatabase(database, app, options.url, worker.adminUrl!);
      } else if (options.driver === 'mysql') {
        await recreateMysqlWorker(database, app, options.url, worker.adminUrl!);
      } else {
        throw new Error(
          `A test app with a database cannot prepare its database on the ${String(options satisfies never)} driver.`,
        );
      }

      await app.container.make(database.Migrator).migrate();
    })();
    prepared.set(key, ready);
    // A failed preparation is not cached: the next test tries again and reports the same problem.
    ready.catch(() => prepared.delete(key));
  }

  return ready;
}

type EmptyingModule = DatabaseModule &
  Pick<
    typeof import('@marmeon/database/internal'),
    'isMigratorTable' | 'tableColumns' | 'requireDriver' | 'catalogRunner' | 'underCatalogPath'
  >;

/**
 * Throws unless the app's default connection is the worker's own database: an `override` or a variable that points the app elsewhere
 * must never get that database dropped, recreated or emptied. Checks what the options name; {@link emptyWorkerDatabase} asks the
 * server too, once the database exists. Returns the driver, narrowed to the ones the helpers have SQL for.
 */
export function assertWorkerConnection(
  database: DatabaseModule & Pick<typeof import('@marmeon/database/internal'), 'requireDriver'>,
  app: Application,
  worker: WorkerDatabase,
): (typeof TEST_DATABASE_DRIVERS)[number] {
  const options = app.container.make(database.Connections).options();
  // First: another driver is named, not mistaken for "another database".
  const driver = database.requireDriver(options.driver, TEST_DATABASE_DRIVERS, TEST_DATABASE_FEATURE);

  if (!sameDatabase(options, worker))
    throw new Error(
      'A test app with a database must use the worker\'s own test database; its connection "default" names another one (an override of the database configuration?).',
    );

  return driver;
}

/** The URL, or `undefined` for text that is none (a SQLite worker's file). */
function parseUrl(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

/** Whether the connection is the worker's own database; another driver throws (fail closed), and adding one to the list fails to compile here. */
function sameDatabase(
  options: ReturnType<InstanceType<DatabaseModule['Connections']>['options']>,
  worker: WorkerDatabase,
): boolean {
  switch (options.driver) {
    case 'sqlite':
      return options.database === worker.key;
    case 'pgsql':
    case 'mysql': {
      // The protocol too: `postgres://db:5432/x` and `mysql://db:5432/x` share host, port and path and are two servers.
      // The query string too: the driver lets `?host=` and `?port=` (MySQL: `?socket=`) override the authority, so it can reach another server.
      const own = parseUrl(options.url);
      const named = parseUrl(worker.key);

      if (!own || !named) return false;
      const protocols: readonly string[] = options.driver === 'pgsql' ? ['postgres:', 'postgresql:'] : ['mysql:'];

      return (
        protocols.includes(own.protocol) &&
        own.protocol === named.protocol &&
        own.host === named.host &&
        own.pathname === named.pathname &&
        own.search === named.search
      );
    }

    default:
      throw new Error(
        `A test app with a database cannot compare its connection on the ${String(options satisfies never)} driver.`,
      );
  }
}

/**
 * Empties every table of the app's connection but the migrator's (two tables, on MySQL three: `migration_interruption` too), so that the next test starts from nothing and a refreshed
 * test after an isolated one finds no leftovers: Postgres in one `truncate … restart identity cascade` (the tables of extensions
 * stay), MySQL a `truncate table` per table with foreign key checks off on one pinned connection (see {@link emptyMysqlDatabase}), SQLite a `delete from` per table with foreign keys off (an FTS5 table with its `delete-all` command where SQLite allows
 * it, then an integrity check), and the counters of `sqlite_sequence`. On Postgres and SQLite the triggers of the emptied tables are put aside for that
 * one transaction and back before it commits, so a table whose trigger refuses `TRUNCATE` or `DELETE` (an append-only log) is
 * emptied too; on MySQL `truncate` fires none. Only ever runs on the worker's own database: it throws when the connection is another one. See
 * docs/database-testing.md#testing-a-lock.
 */
export async function emptyWorkerDatabase(database: EmptyingModule, app: Application, worker: WorkerDatabase): Promise<void> {
  const driver = assertWorkerConnection(database, app, worker);
  const connections = app.container.make(database.Connections);

  if (driver === 'mysql') return emptyMysqlDatabase(database, connections, worker);
  const db = connections.get();
  const { sql, isMigratorTable, tableColumns, catalogRunner, underCatalogPath } = database;

  if (driver === 'pgsql') {
    const { rows } = await sql<{ name: string }>`select pg_catalog.current_database() as name`.execute(db);

    if (rows[0]?.name !== decodeURI(new URL(worker.key).pathname.slice(1)))
      throw new Error("A test app with a database must use the worker's own test database; the server answers for another one.");
  }

  // The tables the app's search path finds (Postgres: `current_schema()` can be an empty schema named like the role).
  const { types, extension } = await tableColumns(catalogRunner(db, driver) as never, driver);
  const names = [...types.keys()].filter(
    (name) => !extension.has(name) && !isMigratorTable(name, driver) && !name.startsWith('sqlite_'),
  );

  // Security invariant: an app guards a table with a trigger (an append-only log) against its own role in production. The triggers are
  // off only inside this one transaction, on the worker's test database (the guards above), and on again before it commits — a failure
  // rolls them back with the rest (DDL is transactional). Not a setting the trigger reads (any session could set it), not a list of
  // tables left alone (a test would find another's rows), not `session_replication_role` (superuser, and every trigger of the session).
  if (driver === 'sqlite') {
    await sql`pragma foreign_keys = off`.execute(db);
    try {
      await connections.transaction(async (trx: Transaction<any>) => {
        const triggers =
          names.length === 0
            ? []
            : (
                await sql<{
                  name: string;
                  sql: string;
                }>`select name, sql from sqlite_master where type = 'trigger' and tbl_name in (${sql.join(names)}) and sql is not null`.execute(
                  trx,
                )
              ).rows;
        // An FTS5 table keeps its index in shadow tables (`<name>_data`, `_idx`, `_config`, …), which SQLite marks as `shadow` and which
        // refuse a write. Known by those, not by its CREATE text (`using "fts5"(…)` is the same module). With external content or none it is
        // emptied through its `delete-all` command: a `delete from` after its content table leaves an index whose rows point at nothing,
        // and one without content refuses it. SQLite refuses `delete-all` when the table keeps its own content; `delete from` empties that
        // one consistently. Any other virtual table, an FTS3/4 one too, and its shadow tables keep `delete from`, so it fails loudly.
        const listed = (
          await sql<{ name: string; type: string }>`select name, type from pragma_table_list where schema = 'main'`.execute(trx)
        ).rows;
        const shadows = new Set(listed.filter((row) => row.type === 'shadow').map((row) => row.name));
        const fts = new Set(
          listed
            .filter(
              (row) =>
                row.type === 'virtual' && ['data', 'idx', 'config'].every((suffix) => shadows.has(`${row.name}_${suffix}`)),
            )
            .map((row) => row.name)
            .filter((name) => names.includes(name)),
        );
        const skipped = new Set(
          [...fts]
            .flatMap((name) => ['data', 'idx', 'config', 'docsize', 'content'].map((suffix) => `${name}_${suffix}`))
            .filter((name) => shadows.has(name)),
        );

        for (const name of fts) {
          try {
            await sql`insert into ${sql.id(name)}(${sql.id(name)}) values('delete-all')`.execute(trx);
          } catch {
            // Its own content: SQLite refuses `delete-all` there. A table that refused it for another reason refuses this too.
            await sql`delete from ${sql.id(name)}`.execute(trx);
          }
        }

        for (const trigger of triggers) await sql`drop trigger ${sql.id(trigger.name)}`.execute(trx);
        for (const name of names) if (!fts.has(name) && !skipped.has(name)) await sql`delete from ${sql.id(name)}`.execute(trx);
        // Fail closed: an index that does not match its (now empty) content stops the test app instead of answering with old rows.
        for (const name of fts) {
          try {
            await sql`insert into ${sql.id(name)}(${sql.id(name)}, rank) values('integrity-check', 1)`.execute(trx);
          } catch (error) {
            throw new Error(
              `Emptying the worker's test database left the FTS5 table \`${name}\` with an index that does not match its content. Does its \`content=\` name a view? See docs/database-testing.md#testing-a-lock.`,
              { cause: error },
            );
          }
        }

        const sequences = await sql`select 1 from sqlite_master where name = 'sqlite_sequence'`.execute(trx);

        if (sequences.rows.length > 0) await sql`delete from sqlite_sequence`.execute(trx);
        for (const trigger of triggers) await sql.raw(trigger.sql).execute(trx);
      });
    } finally {
      await sql`pragma foreign_keys = on`.execute(db);
    }

    return;
  }

  // Only Postgres is left: a driver added to the list stops here until it has its own way to empty a database.
  if (driver !== 'pgsql')
    throw new Error(`A test app with a database cannot empty its database on the ${String(driver satisfies never)} driver.`);
  if (names.length === 0) return;
  await connections.transaction(async (trx: Transaction<any>) => {
    // The tables as an unqualified name finds them (see `tableColumns`), with what the role may do to each.
    const tables = (
      await underCatalogPath(
        trx,
        (read, found: number[]) =>
          sql<{ oid: number; name: string; truncate: boolean; usable: boolean }>`
          select c.oid as oid, c.relname::pg_catalog.text as name, pg_catalog.has_table_privilege(c.oid, 'TRUNCATE') as truncate, pg_catalog.pg_has_role(c.relowner, 'USAGE') as usable
          from pg_catalog.pg_class c where c.oid = any(${found}::pg_catalog.oid[])`.execute(read),
        // Asked under the path of the app, with functions only: the relations an unqualified name finds.
        async (app) => {
          const { rows } = await sql<{
            oid: number;
            name: string;
            kind: string;
          }>`select c.oid as oid, c.relname::pg_catalog.text as name, c.relkind::pg_catalog.text as kind from pg_catalog.pg_class c where pg_catalog.pg_table_is_visible(c.oid)`.execute(
            app,
          );

          return rows
            .filter((row) => names.includes(row.name) && (row.kind === 'r' || row.kind === 'p'))
            .map((row) => Number(row.oid));
        },
      )
    ).rows;
    // Truncate triggers (bit 5 of `tgtype`) that are on: `D` is off already, and `R` fires only in the replica role.
    const triggers = (
      await underCatalogPath(trx, (read) =>
        sql<{ table: string; name: string; enabled: string }>`
        select c.relname::text as "table", t.tgname::text as name, t.tgenabled::text as enabled
        from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid
        where t.tgrelid = any(${tables.map((table) => table.oid)}::pg_catalog.oid[]) and not t.tgisinternal and (t.tgtype & 32) <> 0 and t.tgenabled in ('O', 'A')
        order by c.relname, t.tgname`.execute(read),
      )
    ).rows;
    // Before the first statement that writes: a role that cannot do it gets the reason, and nothing is emptied.
    const guarded = new Set(triggers.map((trigger) => trigger.table));
    const refused = tables.filter((table) => !table.truncate).map((table) => `\`${table.name}\``);
    const foreign = tables
      .filter((table) => table.truncate && guarded.has(table.name) && !table.usable)
      .map((table) => `\`${table.name}\``);

    if (refused.length > 0 || foreign.length > 0) {
      const reasons = [
        ...(refused.length > 0 ? [`may not truncate ${refused.join(', ')} there (TRUNCATE was revoked from it)`] : []),
        ...(foreign.length > 0
          ? [`does not own ${foreign.join(', ')}, whose truncate trigger it has to put aside for that statement`]
          : []),
      ];

      throw new Error(
        `database: 'isolated' empties every table of the worker's test database, and the role of DB_URL ${reasons.join(', and ')}. The role creates and migrates the test database: take privileges from the role the app runs as in production, not from this one. See docs/database-testing.md#testing-a-lock.`,
      );
    }

    for (const trigger of triggers)
      await sql`alter table ${sql.id(trigger.table)} disable trigger ${sql.id(trigger.name)}`.execute(trx);
    await sql`truncate ${sql.join(names.map((name) => sql.id(name)))} restart identity cascade`.execute(trx);
    for (const trigger of triggers)
      await sql`alter table ${sql.id(trigger.table)} ${sql.raw(trigger.enabled === 'A' ? 'enable always' : 'enable')} trigger ${sql.id(trigger.name)}`.execute(
        trx,
      );
  });
}

/**
 * Deletes the SQLite files (and their WAL files) of worker processes the operating system reports gone, and the files named after a pool slot
 * (`database-<n>.sqlite`), which no live process owns. Vitest ends its workers with a signal, so they cannot clean up
 * after themselves: the next worker that starts in the app does.
 */
function removeStaleDatabases(folder: string, own: string): void {
  cleaned.add(own);
  for (const name of readdirSync(folder)) {
    const match = /^database-(?:([1-9]\d{0,9})-(?:0|[1-9]\d{0,9})|\d+)\.sqlite(?:-wal|-shm)?$/.exec(name);

    if (!match) continue;
    const pid = match[1] === undefined ? undefined : Number(match[1]);

    if (pid !== undefined && (pid === process.pid || alive(pid))) continue;
    rmSync(join(folder, name), { force: true });
  }
}

/** The files of this process the scan has run for. */
const cleaned = new Set<string>();

/** Only the operating system's "no such process" (`ESRCH`) says a process is gone; a pid it cannot be asked about, or any other error, counts as alive. */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) return true;

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
  }
}

/** The servers cut or refuse an identifier at `limit` (Postgres 63 bytes, MySQL 64 characters): a long app database name gives way, never the part that tells the roots and processes apart. */
function databasePrefix(base: string, tag: string, root: string, limit: number, size: (text: string) => number): string {
  // The host too: two containers on one server can share a root and a process id, and must not sweep each other's databases.
  const suffix = `_test_${tag}${hash(`${hostname()}\0${root}`)}_`;
  // Room for the longest process and thread ids (10 digits each) and the underscore between them.
  const room = limit - size(suffix) - 21;
  let kept = base;

  while (size(kept) > room && [...kept].length > 1) kept = [...kept].slice(0, -1).join('');

  return `${kept}${suffix}`;
}

/** Once per process, per server: the worker databases of processes that are gone are dropped. */
const swept = new Set<string>();

/**
 * Drops the databases named like `own` (same app, root and tag) whose process is gone: Vitest ends its workers with a signal, so
 * they cannot drop their database themselves. A live or unknowable process keeps its database; so does anything not named exactly so (a pid or thread id with a leading zero, or of more than ten digits, is not a name a worker makes).
 * The match is made here, on the exact name, never by the server's own (loose) comparison.
 */
export async function dropStaleDatabases(
  names: readonly string[],
  drop: (name: string) => Promise<unknown>,
  own: string,
  main: string,
): Promise<void> {
  const prefix = /^(.*_)\d+_\d+$/.exec(own)?.[1];

  if (prefix === undefined) return;
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([1-9]\\d{0,9})_(?:0|[1-9]\\d{0,9})$`);

  for (const name of names) {
    const match = pattern.exec(name);

    if (!match || name === main || name === own || alive(Number(match[1]))) continue;
    // One that cannot be dropped (not the owner, say) does not stop the rest.
    await drop(name).catch(() => {});
  }
}

/** Postgres' "database does not exist" (SQLSTATE 3D000), which the connection error carries as its cause. */
function isMissingDatabase(error: unknown): boolean {
  return (error as { cause?: { code?: string } } | undefined)?.cause?.code === '3D000';
}

/**
 * Drops and creates the worker's database from the server the app's URL names. When the configured database is not there yet
 * (a second checkout with its own `DB_DATABASE`), the maintenance database `postgres` of the same server serves instead: the worker
 * databases need a server, not that database. The configured one is never created — its name comes from the app. See
 * docs/database-testing.md#running-the-tests-on-postgres.
 */
async function recreatePostgresDatabase(
  database: DatabaseModule,
  app: Application,
  url: string,
  adminUrl: string,
): Promise<void> {
  const name = decodeURI(new URL(url).pathname.slice(1));
  const configured = decodeURI(new URL(adminUrl).pathname.slice(1));

  try {
    await recreateFrom(database, app, name, adminUrl, configured);
  } catch (error) {
    // Only for that one error, and never outside a test or development run: a refused password or a dead server stays what it is.
    if (!isMissingDatabase(error) || !(environment.isTest() || environment.isDevelopment())) throw error;
    const maintenance = new URL(adminUrl);

    maintenance.pathname = '/postgres';
    try {
      await recreateFrom(database, app, name, maintenance.href, configured);
    } catch (fallback) {
      // Another failure (a refused permission, say) stays what it is; only a refused connection gets the hint.
      if (!(fallback instanceof database.DatabaseConnectionError)) throw fallback;
      throw new database.DatabaseConnectionError(
        withCode(
          'D11',
          `The test database "${configured}" does not exist, and the maintenance database "postgres" of the same server could not be used either: ${withoutCode(fallback.message)} — create "${configured}" first; the run creates its workers' databases next to it.`,
        ),
        { cause: fallback },
      );
    }
  }
}

async function recreateFrom(
  database: DatabaseModule,
  app: Application,
  name: string,
  adminUrl: string,
  configured: string,
): Promise<void> {
  // Only a name the run itself built (`<app>_test_<…>_<pid>_<thread>`) is ever dropped or created here, never the configured one.
  if (!/_test_.*_\d+_\d+$/.test(name) || name === configured)
    throw new Error(`Refusing to create the test database "${name}": it is not a worker database.`);
  const admin = new database.Connections({
    connections: { default: { driver: 'pgsql', url: adminUrl, poolMax: 1 } },
    root: app.root,
    logger: app.container.make(Logger),
  });
  const { sql } = database;

  try {
    // Opens the connection first, so that a missing database fails here, before anything is swept or dropped.
    await sql`select 1`.execute(admin.get());
    // oxlint-disable-next-line regexp/no-super-linear-move -- the name is built by the test run from the app's config
    const server = `${new URL(adminUrl).host}/${name.replace(/\d+_\d+$/, '')}`;

    if (!swept.has(server)) {
      swept.add(server);
      const { rows } = await sql<{ datname: string }>`select datname from pg_catalog.pg_database`
        .execute(admin.get())
        .catch(() => ({ rows: [] }));

      await dropStaleDatabases(
        rows.map((row) => row.datname),
        (stale) => sql`drop database if exists ${sql.id(stale)} with (force)`.execute(admin.get()),
        name,
        configured,
      );
    }

    await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin.get());
    await sql`create database ${sql.id(name)}`.execute(admin.get());
  } finally {
    await admin.destroy();
  }
}

type Admin = InstanceType<DatabaseModule['Connections']>;

/** The worker's MySQL database, dropped and created from the server the app's URL names. */
async function recreateMysqlWorker(database: DatabaseModule, app: Application, url: string, adminUrl: string): Promise<void> {
  const admin = new database.Connections({
    connections: { default: { driver: 'mysql', url: adminUrl, poolMax: 1 } },
    root: app.root,
    logger: app.container.make(Logger),
  });

  try {
    await recreateMysqlDatabase(
      database,
      admin,
      decodeURIComponent(new URL(url).pathname.slice(1)),
      decodeURIComponent(new URL(adminUrl).pathname.slice(1)),
    );
  } finally {
    await admin.destroy();
  }
}

/**
 * Drops the worker's database `name` and creates it again (utf8mb4 with the binary collation every Marmeon session uses), after the
 * databases of dead workers were swept — once per process and server. `admin` is a `Connections` with `poolMax: 1` on the server.
 * Only a name the run itself built (`<app>_test_<…>_<pid>_<thread>`) is ever dropped or created, never the configured one `main`.
 */
export async function recreateMysqlDatabase(database: DatabaseModule, admin: Admin, name: string, main = ''): Promise<void> {
  if (!/_test_.*_\d+_\d+$/.test(name) || name === main)
    throw new Error(`Refusing to create the test database "${name}": it is not a worker database.`);
  const { sql } = database;
  const options = admin.options();

  if (options.driver !== 'mysql')
    throw new Error(`Refusing to create the test database "${name}" on a connection that is not MySQL.`);
  // Opens the connection first, so that a refused one fails here, before anything is swept or dropped.
  await sql`select 1`.execute(admin.get());
  // oxlint-disable-next-line regexp/no-super-linear-move -- the name is built by the test run from the app's config
  const server = `${new URL(options.url).host}/${name.replace(/\d+_\d+$/, '')}`;

  if (!swept.has(server)) {
    swept.add(server);
    // A statement of its own on the admin connection (autocommit): it reads the schemata as they are now, in no transaction's snapshot.
    const { rows } = await sql<{ name: string }>`select schema_name as name from information_schema.schemata`
      .execute(admin.get())
      .catch(() => ({ rows: [] }));

    await dropStaleDatabases(
      rows.map((row) => row.name),
      (stale) => sql`drop database if exists ${sql.id(stale)}`.execute(admin.get()),
      name,
      main,
    );
  }

  await sql`drop database if exists ${sql.id(name)}`.execute(admin.get());
  await sql`create database ${sql.id(name)} character set utf8mb4 collate utf8mb4_0900_bin`.execute(admin.get());
}

/** MySQL's `ER_TABLEACCESS_DENIED_ERROR`, which the driver's error carries itself or as a cause. */
function isDenied(error: unknown): boolean {
  for (
    let current = error, depth = 0;
    current && typeof current === 'object' && depth < 5;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if ((current as { errno?: unknown }).errno === 1142) return true;
  }

  return false;
}

/**
 * Empties every table of the worker's MySQL database but the migrator's, on one pinned connection outside any transaction (`truncate`
 * commits an open one on MySQL): foreign key checks off, a `truncate table` per table, checks on again in a
 * `finally` (the pool's reset on return is a second net), and then every table is read for rows. `truncate` fires no triggers, so a
 * table whose trigger refuses `delete` (an append-only log) is emptied, and it restarts `AUTO_INCREMENT` as `restart identity` does.
 * Every read is a statement of its own on that connection, in no transaction's snapshot. Throws when the server answers for another
 * database than the worker's.
 */
export async function emptyMysqlDatabase(database: EmptyingModule, connections: Admin, worker: WorkerDatabase): Promise<void> {
  const { sql, isMigratorTable, tableColumns } = database;
  const expected = decodeURIComponent(new URL(worker.key).pathname.slice(1));

  await connections
    .get()
    .connection()
    .execute(async (lease) => {
      const { rows } = await sql<{ name: string | null }>`select database() as name`.execute(lease);

      if (rows[0]?.name !== expected)
        throw new Error(
          "A test app with a database must use the worker's own test database; the server answers for another one.",
        );
      const { types } = await tableColumns(async (text) => (await sql.raw(text).execute(lease)).rows as never[], 'mysql');
      const names = [...types.keys()].filter((name) => !isMigratorTable(name, 'mysql'));

      if (names.length === 0) return;
      await sql`set foreign_key_checks = 0`.execute(lease);
      try {
        for (const name of names) {
          try {
            await sql`truncate table ${sql.id(name)}`.execute(lease);
          } catch (error) {
            // Not checked beforehand: a grant can name the database by a pattern or come from a role, and a guess would refuse a user that may.
            if (!isDenied(error)) throw error;
            throw new Error(
              `database: 'isolated' empties every table of the worker's test database with \`truncate table\`, and the user of DB_URL may not drop \`${name}\` there (TRUNCATE needs DROP). The user creates and migrates the test database: take privileges from the user the app runs as in production, not from this one. See docs/database-testing.md#how-the-database-is-reset.`,
              { cause: error },
            );
          }
        }
      } finally {
        await sql`set foreign_key_checks = 1`.execute(lease);
      }

      for (const name of names) {
        const { rows: left } = await sql<{
          present: number | string;
        }>`select exists(select 1 from ${sql.id(name)}) as present`.execute(lease);

        if (Number(left[0]?.present) !== 0) throw new Error(`Emptying the worker's test database left rows in \`${name}\`.`);
      }
    });
}

function hash(text: string): string {
  let h = 0;

  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;

  return (h >>> 0).toString(36);
}
