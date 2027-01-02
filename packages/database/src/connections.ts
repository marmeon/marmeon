import { drivers } from './connection-key-state.ts';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { Redactor, TransactionError, TransactionFinishedError, token, type Application, type Logger } from '@marmeon/core';
import {
  bindTransaction,
  guardedLog,
  maskedFor,
  messageBase,
  observe,
  publishEnded,
  rollBackOnErr,
  runTransaction,
  shownInWarning,
  stackOf,
  transactionOf,
  withCode,
  type TransactionFrame,
} from '@marmeon/core/internal';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import {
  Kysely,
  sql,
  TableNode,
  type CompiledQuery,
  type Dialect,
  type KyselyPlugin,
  type LogEvent,
  type OperationNode,
} from 'kysely';
import type { Connection, Transaction } from './builder.ts';
import type { ExposedTables, ModuleDatabase, Modules, TableOwners, Tables } from './types.ts';
import { DEFAULT_INFRASTRUCTURE_POOL_MAX, describeConnection, type ConnectionOptions } from './config.ts';
// Puts the relation methods on Kysely's select builder when it loads — every connection made here offers them.
import './chain.ts';
import {
  MarmeonDriver,
  DatabaseConnectionError,
  shielded,
  unshielded,
  multipleConnections,
  UncheckedDriver,
  withMarmeonDriver,
} from './driver.ts';
import { refuseAfterEnd, tellsConnection } from './handle-guard.ts';
import { InfrastructureDriver, type InfrastructureUsage } from './infrastructure.ts';
import { onlyMigratorTables, registerInspection, registerMigrator } from './migrator-connection.ts';
import { SchemaMetadata, type SchemaSource } from './metadata.ts';
import { createMysqlDialect } from './mysql.ts';
import { unknownDriver } from './supported-driver.ts';
import { MigrationStateError } from './migration-state.ts';
import { migrationFiles } from './migrations/files.ts';
import { createPostgresDialect } from './postgres.ts';
import { asksForSecrets, failedAfterAbort, wasSkipped, withStatements } from './query/statement.ts';
import { RelationsPlugin } from './relations.ts';
import { fold } from './secret-guard.ts';
import { SchemaResolver } from './schema-resolver.ts';
import { loadProjection } from './schema/projection-file.ts';
import { emptyProjection, type SchemaProjection } from './schema/projection.ts';
import { createSqliteDialect, OWN_DECODED } from './sqlite.ts';

/**
 * The default connection, typed by the app's tables: `constructor(db: Database)`.
 *
 * Module boundaries are opt-in: with a module's name — `Database<'user-profile'>` —
 * the module sees its own tables for everything, and other modules' `exposes` tables for reading and
 * joins only. At runtime it is the same connection either way; the boundary is a type.
 */
export type Database<M extends keyof Modules & string = never> = [M] extends [never]
  ? Connection<Tables>
  : ModuleDatabase<Tables, TableOwners, ExposedTables, M>;
export const Database = token<Connection<Tables>>('Database');

/**
 * What a transaction may be isolated at. No `'read uncommitted'`: Postgres treats it as `'read committed'`, and SQLite has one
 * writer at a time and ignores every level.
 */
export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

const ISOLATION_LEVELS: readonly string[] = ['read committed', 'repeatable read', 'serializable'] satisfies IsolationLevel[];

/** How `connections.transaction()` runs. */
export interface TransactionOptions {
  /** The connection (default: `default`). */
  readonly connection?: string;
  /** For the outermost transaction only (a nested one is a savepoint). */
  readonly isolationLevel?: IsolationLevel;
}

/** One executed (or failed) query — for the query log, tests counting queries, and devtools. */
export interface QueryEvent {
  readonly connection: string;
  readonly sql: string;
  readonly parameters: readonly unknown[];
  readonly durationMs: number;
  /** Set when the query failed. */
  readonly error?: unknown;
}

/** Refuses a connection whose driver cannot open one: a driver the types do not name (a connection built without `defineConnection`, or a cast, can carry one). MySQL is taken here. */
function openable(options: ConnectionOptions): void {
  switch (options.driver) {
    case 'sqlite':
    case 'pgsql':
    case 'mysql':
      return;
    default:
      return unknownDriver(options);
  }
}

/** The app's database connections — opened on first use, closed on shutdown: `connections.get<ReportingTables>('reporting')`. */
export class Connections {
  readonly #options: ReadonlyMap<string, ConnectionOptions>;
  readonly #root: string;
  readonly #logger: Logger;
  /** The app the queries are reported for on the `db.query` channel — none: not reported (scratch connections). */
  readonly #app: Application | undefined;
  /** The time rows are stamped with (`created_at`, `updated_at`) — the app's clock; the wall clock without one. */
  readonly #now: () => number;
  /** What a connection's failure is masked with in the log: the app's (the names its packages add count too). */
  readonly #redactor: Redactor;
  readonly #instances = new Map<string, Instance>();
  /** Infrastructure handles, per connection and user. */
  readonly #infrastructure = new Map<string, Connection<any>>();
  /** Postgres and MySQL: the infrastructure's own pool, per connection. */
  readonly #pools = new Map<string, MarmeonDriver>();
  readonly #listeners = new Set<(query: QueryEvent) => void>();
  /** The schema a migrator of this process handed over: every connection, opened now or later, has it as its schema. */
  #published: SchemaProjection | undefined;
  /** Runs of a migrator of this process that hold the migration lock now: see {@link whileMigrating}. */
  #migrating = 0;
  #destroyed = false;

  /** @internal — the service provider builds it; an app gets it from the container. */
  constructor(options: {
    connections: Readonly<Record<string, ConnectionOptions>>;
    root: string;
    logger: Logger;
    app?: Application;
    now?: () => number;
  }) {
    // At boot, not at the first query: a definition made by hand can carry a driver the types do not name.
    for (const connection of Object.values(options.connections)) openable(connection);
    this.#options = new Map(Object.entries(options.connections));
    this.#root = options.root;
    this.#logger = options.logger.child({ channel: 'db' });
    this.#app = options.app;
    this.#now = options.now ?? Date.now;
    this.#redactor = options.app?.container.has(Redactor) ? options.app.container.make(Redactor) : new Redactor();
  }

  /** The connection by name (default: `default`, from `DB_DRIVER`). Typed by `Tables` unless given its own. */
  get<DB = Tables>(name = 'default'): Connection<DB> {
    return this.#instance(name).db as Connection<DB>;
  }

  /**
   * Runs `callback` in a transaction — and everything it awaits with it: repositories, the database queue, in-process event
   * listeners and any `db` of this connection join on their own. It commits when the callback resolves and rolls back when it
   * throws (rethrowing the error) or returns an `err` (returning it; `commitAnyway(err(…))` commits); a nested call is a
   * savepoint. Work that runs after the transaction finished throws `TransactionFinishedError` instead of running outside it.
   * See `docs/transactions.md#running-a-transaction`.
   */
  async transaction<R>(callback: (trx: Transaction<Tables>) => R | PromiseLike<R>, options: TransactionOptions = {}): Promise<R> {
    const name = options.connection ?? 'default';

    if (options.isolationLevel !== undefined && !ISOLATION_LEVELS.includes(options.isolationLevel)) {
      throw new TypeError(
        `transaction({ isolationLevel: '${String(options.isolationLevel)}' }): the level is one of ${ISOLATION_LEVELS.map((level) => `'${level}'`).join(', ')}.`,
      );
    }

    const { db, driver } = this.#instance(name);

    if (options.isolationLevel && transactionOf(driver)) {
      throw new TransactionError(
        `transaction({ isolationLevel: '${options.isolationLevel}' }) inside another transaction of "${name}" becomes a savepoint, which has no isolation level of its own — set it on the outermost transaction.`,
      );
    }

    return runTransaction(
      driver,
      name,
      (frame) => {
        const builder = options.isolationLevel ? db.transaction().setIsolationLevel(options.isolationLevel) : db.transaction();

        // What the callback asked for, and what execute() came to.
        let ending: 'commit' | 'rollback' | undefined;
        let outcome: 'committed' | 'rolled back' | undefined;

        return builder
          .execute(async (trx) => {
            bindTransaction(trx, frame);
            // The end is known once execute() has settled: until then a commit that was started may still fail and roll back.
            refuseAfterEnd(trx, () => {
              if (outcome) return new TransactionFinishedError(frame, outcome);
              if (ending === 'commit') return new TransactionFinishedError(frame, 'finished');
              if (ending === 'rollback') return new TransactionFinishedError(frame, 'rolled back');

              return driver.endedError(frame);
            });
            try {
              const result = rollBackOnErr(await shielded(async () => callback(trx as Transaction<Tables>)));

              ending = 'commit';

              return result;
            } catch (error) {
              ending = 'rollback';
              throw error;
            }
          })
          .then(
            async (result) => {
              // closed() can still roll back and throw: until it has resolved, nobody is told how the transaction ended.
              try {
                await driver.closed(frame, true);
              } catch (error) {
                outcome = 'rolled back';
                throw error;
              }

              outcome = 'committed';

              return result;
            },
            async (error: unknown) => {
              outcome = 'rolled back';
              await driver.closed(frame, false);
              throw unshielded(error);
            },
          );
      },
      (run) => driver.exclusive(run),
    );
  }

  /**
   * The connection for infrastructure — the cache with its rate limits and locks, sessions: it NEVER joins the app's
   * transactions, so a rate-limit hit or a lock survives a rollback and other processes see a lock at once. On Postgres a
   * small pool of its own; on SQLite the file's one connection, and in a test's isolated connection its one physical
   * connection — there every statement inside an open transaction throws `InfrastructureTransactionError` (`usage.remedy`
   * says what to do) — never a silent join. Runs single statements only. See `docs/database.md#infrastructure-connections`.
   */
  infrastructure<DB = any>(name = 'default', usage?: InfrastructureUsage): Connection<DB> {
    const key = `${name}\0${usage?.system ?? ''}`;
    let db = this.#infrastructure.get(key);

    if (!db) {
      const main = this.#instance(name);
      const options = this.options(name);
      const dialect = this.#dialect(options, name); // for its compiler and adapter only — the driver is below
      const driver = new InfrastructureDriver({
        main: main.driver,
        // Every connection of this app on the same SQLite file: a transaction of any of them holds the file.
        peers: () =>
          [...this.#instances.values()]
            .filter((other) => other === main || (main.file !== undefined && other.file === main.file))
            .map((other) => other.driver),
        ...(options.driver === 'pgsql' || options.driver === 'mysql' ? { pool: () => this.#pool(name, options) } : {}),
        ...(usage ? { usage } : {}),
      });
      const adapter = dialect.createAdapter();

      db = new Kysely<any>({
        dialect: {
          createAdapter: () => multipleConnections(adapter),
          createQueryCompiler: () => dialect.createQueryCompiler(),
          createIntrospector: (kysely) => dialect.createIntrospector(kysely),
          createDriver: () => driver,
        },
        log: (event) => this.#log(name, event),
      });
      this.#infrastructure.set(key, db);
    }

    return db as Connection<DB>;
  }

  /** @internal — what a connection knows about its schema (relations, markers, secret columns), as far as it is loaded. */
  metadata(name = 'default'): SchemaMetadata {
    return this.#instance(name).metadata;
  }

  /**
   * @internal — runs `work`, a migrator's run under the migration lock, with every statement of every connection marked as touching
   * secrets. What the connections are handed during a run lags behind the database: the schema of the migrations that ran is
   * published before the pending ones run, and a migration's tables exist before its record is written and its schema is handed on.
   */
  async whileMigrating<R>(work: () => Promise<R>): Promise<R> {
    this.#migrating++;
    try {
      return await work();
    } finally {
      this.#migrating--;
    }
  }

  /**
   * @internal — the schema the migrations leave, as the migrator of this process has just made the database: every managed connection
   * uses it from now on instead of reading the migration files and comparing them with the database.
   */
  publish(projection: SchemaProjection): void {
    this.#published = projection;
    for (const { metadata } of this.#instances.values()) metadata.publish(projection);
  }

  /** @internal — the schema the managed connections work with now: the one last {@link publish}ed, else the one loaded from the migration files; empty before. */
  projection(): SchemaProjection {
    return this.#published ?? this.#instances.get('default')?.metadata.projection ?? emptyProjection;
  }

  /** Whether the current call chain runs inside a `transaction()` of this connection. */
  inTransaction(name = 'default'): boolean {
    const instance = this.#instances.get(name);

    return instance !== undefined && transactionOf(instance.driver) !== undefined;
  }

  /**
   * @internal The innermost open transaction of this connection in the current call chain, or `undefined`; throws `TransactionFinishedError` when a
   * level of it, or of a transaction of this connection around it, ended on the driver's side, even if its frame is not finished yet, or when one of them finished.
   */
  openTransactionFrame(name = 'default'): TransactionFrame | undefined {
    const instance = this.#instances.get(name);

    if (instance === undefined) return undefined;
    const frame = transactionOf(instance.driver);

    if (frame !== undefined) instance.driver.refuseEnded(frame);

    return frame;
  }

  /**
   * @internal — runs every query of a connection inside one transaction until `rollback()` undoes all of it;
   * transactions opened meanwhile become savepoints. The basis of per-test isolation (`createTestApp({ database: 'refresh' })`).
   * `rollback()` says whether the server ended the transaction before it ran (MySQL: a schema change, commit or begin written as SQL, a
   * deadlock or lock timeout, or a statement that the probe found to have ended it; Postgres and SQLite: a commit or rollback written as SQL, also when a new transaction began after it), so that what the test wrote may be committed, not undone. It says so
   * after the connections were closed too.
   */
  isolate(name = 'default'): Promise<{ rollback(): Promise<{ readonly ended: boolean }> }> {
    return this.#instance(name).driver.isolate();
  }

  /** Names of every configured connection. */
  names(): string[] {
    return [...this.#options.keys()];
  }

  /** The options of a connection as its definition resolved them. Throws for a name that is not configured. */
  options(name = 'default'): ConnectionOptions {
    const options = this.#options.get(name);

    if (!options) {
      // The name often comes from a variable such as CACHE_CONNECTION, where a URL with its password may stand by mistake.
      const message = /^[\w.-]+$/.test(name)
        ? `Database connection "${name}" is not configured. Known: ${this.names().join(', ')}. Add one with defineConnection('${name}', …) in the app's config.`
        : `A database connection is not configured. Its name is not shown, because it is no plain name and may be a URL with a password. Known: ${this.names().join(', ')}. Check the variables that name a connection, such as CACHE_CONNECTION.`;

      throw new DatabaseConnectionError(withCode('D11', message));
    }

    this.#used.add(name);

    return options;
  }

  /**
   * @internal — the connections this process uses — `default`, and every one asked for since: a query, an infrastructure connection, or a
   * package that checks its connection when it boots (the cache, sessions, the queue, notifications). Readiness asks these only,
   * so a connection the app configures and nothing uses is never opened (a SQLite file never created).
   */
  used(): string[] {
    return this.names().filter((name) => this.#used.has(name));
  }

  readonly #used = new Set<string>(['default']);

  /**
   * Listens to every query on every connection, after it ran. Returns a function that stops listening. A listener that throws, or
   * an `async` one that rejects, is reported as a process warning; the query keeps its outcome. See
   * docs/observability.md#queries-and-secret-columns.
   */
  onQuery(listener: (query: QueryEvent) => void): () => void {
    this.#listeners.add(listener);

    return () => this.#listeners.delete(listener);
  }

  /**
   * @internal — checks what can be checked without connecting: that the directory of each SQLite file exists
   * (SQLite creates the file, not its directory). Postgres is reached lazily, on the first query —
   * otherwise every CLI command would need a running database.
   */
  verify(): void {
    for (const [name, options] of this.#options) {
      if (options.driver !== 'sqlite' || options.database === ':memory:') continue;
      const directory = dirname(this.#sqlitePath(options.database));

      if (!existsSync(directory)) {
        // A server's address in the place of the file: joined to the root it is no URL any more, so nothing would mask its password.
        const where = /:\/\/|[@=]/.test(options.database)
          ? '. The path is not shown, because it looks like the address of a server and may hold a password. For a server, set DB_DRIVER to pgsql or mysql and the URL in DB_URL (the driver and url of a connection definition)'
          : `: ${directory} (${describeConnection(options)})`;

        throw new DatabaseConnectionError(
          withCode('D11', `The directory of the SQLite database for connection "${name}" does not exist${where}.`),
        );
      }
    }
  }

  /** Closes every opened connection (pools included). Later `get()` calls throw. */
  async destroy(): Promise<void> {
    this.#destroyed = true;
    const instances = [...this.#instances.values()];
    const pools = [...this.#pools.values()];

    this.#instances.clear();
    this.#infrastructure.clear();
    this.#pools.clear();
    // The driver itself too: the migrator's, the inspection's and the infrastructure's Kysely instances initialise it without the app's `db`, and then its own `destroy()` leaves the pool open.
    await Promise.all([
      ...instances.map(async ({ db, driver }) => {
        await db.destroy();
        await driver.destroy();
      }),
      ...pools.map((pool) => pool.destroy()),
    ]);
  }

  #instance(name: string): Instance {
    if (this.#destroyed)
      throw new Error(`The database connections are closed (the application shut down); cannot use "${name}".`);
    let instance: Instance | undefined = this.#instances.get(name);

    if (!instance) {
      const options = this.options(name);
      const metadata = new SchemaMetadata(options.driver, name, options.managed !== false, this.#schemaSource(name));

      if (this.#published) metadata.publish(this.#published);
      const base = this.#dialect(options, name);
      const relations = new RelationsPlugin(options.driver, metadata);
      const resolver = new SchemaResolver(metadata, base.createQueryCompiler(), relations, this.#now);
      const { dialect, driver } = withMarmeonDriver(base, {
        name,
        driver: options.driver,
        target: describeConnection(options),
        metadata,
        ...withStatements(resolver, relations),
      });
      // In this order: placeholders resolved, then the relations' JSON built and the query checked for secret columns.
      const plugins = [resolver, relations];
      const db = new Kysely<any>({ dialect, plugins, log: (event) => this.#log(name, event) });
      // The migrator's own way to the same connections (see migrator-connection.ts): it must reach a database `db` refuses (migrations pending,
      // a record of migrations of a newer Marmeon, tables and no record), and `db:show` looks at one. Their driver reports the queries itself:
      // Kysely instances patching one shared connection would log each query twice.
      const unchecked = (plugins: KyselyPlugin[]) =>
        new Kysely<any>({
          dialect: {
            ...dialect,
            createDriver: () =>
              new UncheckedDriver(driver, ({ query, durationMs, error }) =>
                this.#log(name, {
                  query,
                  queryDurationMillis: durationMs,
                  ...(error === undefined ? { level: 'query' as const } : { level: 'error' as const, error }),
                } as LogEvent),
              ),
          },
          plugins,
        });

      registerMigrator(this, name, unchecked([onlyMigratorTables(options.driver)]));
      registerInspection(this, name, unchecked([]));
      instance = {
        db,
        driver,
        metadata,
        ...(options.driver === 'sqlite' && options.database !== ':memory:' ? { file: this.#sqlitePath(options.database) } : {}),
      };
      tellsConnection(db.getExecutor());
      drivers.set(metadata, { driver, executor: db.getExecutor() });
      this.#instances.set(name, instance);
    }

    return instance;
  }

  /**
   * Where a managed connection gets its schema when no migrator handed it over: the projection of the app's migration files (cached in
   * `.marmeon/schema.json`; without an app: empty), and — for a connection other than `default`, whose database holds no record of
   * migrations — the state of `default`.
   */
  #schemaSource(name: string): SchemaSource {
    const app = this.#app;

    return {
      projection: async () => (app ? loadProjection(app.root, migrationFiles(app)) : emptyProjection),
      ...(name === 'default'
        ? {}
        : {
            follow: async () => {
              if (this.options('default').managed === false) {
                throw new MigrationStateError(
                  'unmigrated',
                  name,
                  withCode(
                    'D1',
                    `The database connection "${name}" is migrated by Marmeon, but "default" is set to \`managed: false\`, and the record of migrations is kept on "default": nothing tells which migrations ran. ` +
                      'Remove `managed: false` from "default", or set it on this connection too. Every query on this connection is refused until that is so. See docs/migrations.md#how-the-migrator-keeps-track.',
                  ),
                );
              }

              // No query once `default` has been checked: it may be the connection a transaction of this very call chain holds (SQLite has one
              // physical connection per file), and a query on it would wait for that transaction while this connection's lock is held.
              if (this.metadata('default').ready) return;
              await sql`select 1`.execute(this.get('default'));
            },
          }),
      // The metadata check rethrows what this throws: a logger that fails must not leave the connection never ready.
      ahead: (migrations) =>
        guardedLog(() =>
          this.#logger.info(
            'The database has migrations this version of the code does not know (a deploy in progress, or a newer release elsewhere); it keeps running with the schema it knows',
            {
              connection: name,
              migrations: migrations.join(', '),
            },
          ),
        ),
    };
  }

  /** Postgres and MySQL: the infrastructure's own pool of a connection, created on first use (it connects on its first query). */
  #pool(name: string, options: Extract<ConnectionOptions, { driver: 'pgsql' | 'mysql' }>): MarmeonDriver {
    if (this.#destroyed)
      throw new Error(`The database connections are closed (the application shut down); cannot use "${name}".`);
    let pool = this.#pools.get(name);

    if (!pool) {
      const dialect = this.#dialect(
        { ...options, poolMax: options.infrastructurePoolMax ?? DEFAULT_INFRASTRUCTURE_POOL_MAX },
        name,
      );

      pool = new MarmeonDriver(
        dialect.createDriver(),
        { name, driver: options.driver, target: `${describeConnection(options)} (infrastructure pool)` },
        { detached: true },
      );
      this.#pools.set(name, pool);
    }

    return pool;
  }

  #dialect(options: ConnectionOptions, name: string): Dialect {
    // Written for every driver by name: a connection built without `defineConnection` (a JavaScript caller, a cast) with another driver gets no Postgres.
    switch (options.driver) {
      case 'sqlite':
        return createSqliteDialect(this.#sqlitePath(options.database));
      case 'pgsql':
        return createPostgresDialect({
          url: options.url,
          name,
          poolMax: options.poolMax,
          onIdleError: (error) => this.#idleFailed(error),
          onLentError: (error) => this.#lentFailed(error),
        });
      case 'mysql':
        return createMysqlDialect({
          url: options.url,
          name,
          poolMax: options.poolMax,
          onIdleError: (error) => this.#idleFailed(error),
        });
      default:
        return unknownDriver(options);
    }
  }

  /** Logs a failure of an idle connection (the server ended it, the network dropped it). */
  #idleFailed(error: Error): void {
    this.#connectionFailed('An idle database connection failed; the pool replaces it', error);
  }

  /**
   * Logs a failure of a connection in use: one between two statements, or a socket that closed or broke without a message from
   * the server (or with one whose severity is translated), which also rejects a running query.
   */
  #lentFailed(error: Error): void {
    this.#connectionFailed('A database connection failed while it was in use; the pool replaces it', error);
  }

  /**
   * It runs in the driver's `error` listener, where a throw would be an uncaught exception and a rejected promise an unhandled
   * rejection, so the app's logger is guarded (as it is wherever this class logs inside a driver's or Kysely's call).
   */
  #connectionFailed(message: string, error: Error): void {
    guardedLog(() => this.#logger.warn(message, { error: this.#redactor.text(error.message) }));
  }

  /**
   * A statement that failed after its caller was told of the abort, so the log is where it is seen. Its text can quote a value of
   * a row: it is left out for a statement that is marked secret, and on a connection another tool manages, where no secret column
   * is known. Its code says what failed all the same.
   */
  #failedLate(connection: string, event: Extract<LogEvent, { level: 'error' }>): void {
    const metadata = this.#instances.get(connection)?.metadata;
    const secret = this.#migrating > 0 || !metadata?.managed || marksSecret(event.query, metadata);

    guardedLog(() => {
      const { code } = (event.error ?? {}) as { code?: unknown };

      this.#logger.warn('A statement failed after its signal was aborted, so its caller did not get the error', {
        connection,
        // Not `code`: the redactor hides a key of that name.
        errorCode: typeof code === 'string' || typeof code === 'number' ? code : undefined,
        error: secret ? undefined : this.#redactor.text(event.error instanceof Error ? event.error.message : String(event.error)),
      });
    });
  }

  /** @internal — the file of a SQLite connection as the app opens it; `undefined` for an in-memory database and for Postgres. */
  sqliteFile(name = 'default'): string | undefined {
    const options = this.options(name);

    return options.driver === 'sqlite' && options.database !== ':memory:' ? this.#sqlitePath(options.database) : undefined;
  }

  /** One function for all listeners: `#log` runs per query. */
  readonly #listenerFailed = (error: unknown): void => {
    process.emitWarning(
      `A listener of connections.onQuery() failed: ${maskedFor(this.#app, stackOf(shownInWarning(error)))}`,
      'MarmeonDiagnosticsWarning',
    );
  };

  #sqlitePath(database: string): string {
    return database === ':memory:' || isAbsolute(database) ? database : join(this.#root, database);
  }

  #log(connection: string, event: LogEvent): void {
    // SQLite refuses some statements before the adapter sees their parameters: the mark is taken back before a listener gets them.
    OWN_DECODED.delete(event.query.parameters);
    if (wasSkipped(event.query)) return;
    if (event.level === 'error' && failedAfterAbort(event.query, event.error)) this.#failedLate(connection, event);
    const query: QueryEvent = {
      connection,
      sql: event.query.sql,
      parameters: event.query.parameters,
      durationMs: event.queryDurationMillis,
      ...(event.level === 'error' ? { error: event.error } : {}),
    };

    // Parameters stay out of the log line — they may hold password hashes or tokens.
    // Kysely awaits this hook after the query ran: a logger that throws would report a finished query as failed, one that rejects an unhandled rejection.
    guardedLog(() =>
      this.#logger.debug(query.error ? 'Query failed' : 'Query', {
        connection,
        sql: query.sql,
        durationMs: Math.round(query.durationMs * 100) / 100,
      }),
    );
    // As for the logger: what a listener throws would be the query's error, in place of the database's own.
    for (const listener of this.#listeners) observe(listener, query, this.#listenerFailed);
    // Called where the query was awaited: the request's or job's context is the current one.
    if (this.#app && queries.hasSubscribers) {
      const message: DbQueryMessage = {
        ...messageBase(this.#app),
        // Kysely reports a query once it ended: it started `durationMs` before.
        startedAt: performance.timeOrigin + performance.now() - query.durationMs,
        connection,
        driver: this.#options.get(connection)?.driver ?? 'unknown',
        sql: query.sql,
        parameters: query.parameters,
        secret: this.#migrating > 0 || marksSecret(event.query, this.#instances.get(connection)?.metadata),
        durationMs: query.durationMs,
        ...(query.error === undefined ? {} : { error: query.error }),
      };

      publishEnded(queries, message);
    }
  }
}

const queries = channels.tracing('db.query');

interface Instance {
  db: Connection<any>;
  driver: MarmeonDriver;
  metadata: SchemaMetadata;
  file?: string;
}

/**
 * The `secret` mark of a statement outside a migration run (see `Connections.whileMigrating()`). A managed connection marks every
 * statement while what it knows of its secret tables may be incomplete: before its schema is loaded (a statement on the infrastructure
 * pool can run before any query of the app has loaded it) and while it reloads. A statement of the read builder that asks for a
 * value by name is marked by itself: a connection another tool manages knows no secret column.
 */
function marksSecret(query: CompiledQuery, metadata: SchemaMetadata | undefined): boolean {
  if (!metadata || (metadata.managed && !metadata.fresh) || asksForSecrets(query)) return true;

  return touchesSecrets(query, metadata.secrets);
}

/**
 * Whether a statement touches a table with secret columns (its parameters may hold a password hash or a token) —
 * every table the query builder named, and for raw SQL (`sql\`…\``, in whole or in part) any secret table's name in
 * the text. When in doubt, yes.
 */
export function touchesSecrets(query: CompiledQuery, secrets: ReadonlyMap<string, ReadonlySet<string>> | undefined): boolean {
  if (!secrets || secrets.size === 0) return false;
  let raw = false;
  let touches = false;
  // SQLite reads `Users` as `users`; a name in another case counts, since the flag errs towards hiding the parameters.
  const folded = new Set([...secrets.keys()].map(fold));

  visit(query.query, (node) => {
    if (node.kind === 'RawNode') raw = true;
    else if (TableNode.is(node) && folded.has(fold(node.table.identifier.name))) touches = true;
  });
  if (touches) return true;
  if (!raw) return false;
  const sql = query.sql.toLowerCase();

  for (const table of secrets.keys()) {
    const name = table.toLowerCase();

    for (let at = sql.indexOf(name); at !== -1; at = sql.indexOf(name, at + 1)) {
      if (!/[\w$]/.test(sql[at - 1] ?? ' ') && !/[\w$]/.test(sql[at + name.length] ?? ' ')) return true;
    }
  }

  return false;
}

/** Visits every operation node below `node` (nodes are plain frozen objects with a `kind`). */
function visit(node: unknown, fn: (node: OperationNode) => void): void {
  if (ArrayBuffer.isView(node)) return; // a binary parameter — nothing to visit, possibly large
  if (Array.isArray(node)) {
    for (const item of node) visit(item, fn);
  } else if (node !== null && typeof node === 'object') {
    if (typeof (node as { kind?: unknown }).kind === 'string') fn(node as OperationNode);
    for (const value of Object.values(node)) if (value !== null && typeof value === 'object') visit(value, fn);
  }
}
