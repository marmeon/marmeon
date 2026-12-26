import { endsMysqlDashes } from './compiler-text.ts';
import { catalogRunnerOn } from './catalog-path.ts';
import { CompiledQuery, type DatabaseConnection, type RootOperationNode } from 'kysely';
import { deriveRelations, introspect, type Introspected, type Relation } from './introspection.ts';
import { assertNotMigrated, checkMigrationState, MigrationStateError } from './migration-state.ts';
import { emptyProjection, factsOf, type SchemaProjection } from './schema/projection.ts';
import type { Driver } from './schema/blueprint.ts';

/** How a column's values must be converted when they arrive inside nested JSON (relations). */
export type ColumnKind = 'boolean' | 'integer' | 'json' | 'timestamp' | 'uuid' | { decimal: number } | 'other';

/** What the metadata holds about the schema, as one value: swapped as a whole when it is loaded or published. */
interface Facts {
  readonly kinds: ReadonlyMap<string, ReadonlyMap<string, ColumnKind>>;
  readonly types: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly secrets: ReadonlyMap<string, ReadonlySet<string>>;
  readonly nullable: ReadonlyMap<string, ReadonlySet<string>>;
  readonly columns: ReadonlyMap<string, readonly string[]>;
  readonly primaryKeys: ReadonlyMap<string, readonly string[]>;
  readonly uniques: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly autoIncrement: ReadonlyMap<string, ReadonlySet<string>>;
  readonly relations: ReadonlyMap<string, ReadonlyMap<string, Relation>>;
  readonly problems: readonly string[];
  readonly softDeletes: ReadonlySet<string>;
  readonly timestamps: ReadonlySet<string>;
}

const NO_FACTS: Facts = {
  kinds: new Map(),
  types: new Map(),
  secrets: new Map(),
  nullable: new Map(),
  columns: new Map(),
  primaryKeys: new Map(),
  uniques: new Map(),
  autoIncrement: new Map(),
  relations: new Map(),
  problems: [],
  softDeletes: new Set(),
  timestamps: new Set(),
};

/** The facts of a catalog reading or of a projection (in the form of one), derived by the same code. */
function factsFrom(found: Introspected, driver: Driver): Facts {
  const kinds = new Map<string, Map<string, ColumnKind>>();

  // A projected column has the kind of its driver-neutral type, whatever the driver: the catalog's word for it is never read.
  for (const [table, types] of found.neutralTypes ?? found.types)
    kinds.set(
      table,
      new Map([...types].map(([column, type]) => [column, found.neutralTypes ? kindOf(type, 'pgsql') : kindOf(type, driver)])),
    );
  const secrets = new Map<string, Set<string>>();

  for (const { table, column } of found.secretColumns) {
    let columns = secrets.get(table);

    if (!columns) secrets.set(table, (columns = new Set()));
    columns.add(column);
  }

  const derived = deriveRelations(found);

  return {
    kinds,
    types: found.neutralTypes ?? found.types,
    secrets,
    nullable: found.nullable,
    columns: new Map(
      [...found.columns].map(([table, columns]) => [table, columns.filter((column) => !secrets.get(table)?.has(column))]),
    ),
    primaryKeys: found.primaryKeys,
    uniques: found.uniques,
    autoIncrement: found.autoIncrement ?? new Map(),
    relations: derived.relations,
    problems: derived.problems,
    softDeletes: new Set(found.markers.filter((m) => m.marker === 'soft_deletes').map((m) => m.table)),
    timestamps: new Set(found.markers.filter((m) => m.marker === 'timestamps').map((m) => m.table)),
  };
}

const projected = new WeakMap<SchemaProjection, Map<Driver, Facts>>();

/** The facts of a projection for a driver — once per projection: the check for secret columns keeps what it derives from the maps. */
function factsOfProjection(projection: SchemaProjection, driver: Driver): Facts {
  let byDriver = projected.get(projection);

  if (!byDriver) projected.set(projection, (byDriver = new Map()));
  let facts = byDriver.get(driver);

  if (!facts) byDriver.set(driver, (facts = factsFrom(factsOf(projection, driver), driver)));

  return facts;
}

/** Where a managed connection learns what it needs besides the database: the projection of the migration files, and who else asks. */
export interface SchemaSource {
  /** The projection of the app's migration files. Without one, the schema is empty until a migrator publishes its own. */
  projection?(): Promise<SchemaProjection>;
  /** A connection other than `default` takes the migration state of `default`: this resolves when it is fine and throws when it is not. */
  follow?(): Promise<void>;
  /** The database has migrations the code does not know (a process of an older release during a deploy). */
  ahead?(migrations: readonly string[]): void;
}

/** How soon a refused connection looks at the database again. */
const RECHECK_MS = 1000;

/** How old a load on another connection may get before a caller that waits for it loads on its own ({@link SchemaMetadata.refresh}). */
const LOAD_WAIT_MS = 1000;

/** One load of the schema. Loads overlap when one takes longer than {@link LOAD_WAIT_MS}. */
interface Load {
  /** The connection it runs on, as the driver knows it. */
  readonly owner: object;
  readonly startedAt: number;
  /** Counts up with every load: an older one does not publish over a newer one. */
  readonly order: number;
  /** The change counter at its start: unchanged at its end, what it read is current. */
  readonly changes: number;
  /** It failed, outside a transaction and as the current load: the callers that waited for it fail with its error. */
  failed: boolean;
}

/**
 * What the connection knows about its schema: column kinds (for relations), secret columns, the relations the foreign keys
 * describe, and the tables the migrations marked with `timestamps()` and `softDeletes()`.
 *
 * On a `managed` connection it comes from the projection of the migrations (published by the migrator that ran in this process, or
 * computed from the migration files), and the one query the database is asked is which migrations ran: when it lacks one the
 * code has, every query is refused ({@link MigrationStateError}). On a connection another tool manages (`managed: false`) it is read
 * from the database's catalog, **on the connection being acquired** — never through the pool. A lookup through the `Kysely` instance
 * from inside a transaction would wait for the very connection the transaction holds: on SQLite (one connection) forever, on
 * Postgres it would quietly take a second one. There schema changes mark it stale; the next acquired connection loads it again.
 * Connections that ask while a load runs share it, for a limited time ({@link refresh}).
 */
export class SchemaMetadata {
  readonly #driver: Driver;
  readonly #name: string;
  readonly #managed: boolean;
  readonly #source: SchemaSource | undefined;
  /** What every connection sees: the published projection, or the catalog as last read. */
  #published: Facts = NO_FACTS;
  /** What the code of `owner` — a migration's transaction — sees instead, see {@link as}. */
  readonly #during = new Map<object, Facts>();
  #current: Facts = NO_FACTS;
  #projection: SchemaProjection | undefined;
  /** Managed: the migrator of this process handed over the projection, so there is nothing to compare with the database. */
  #handedOver = false;
  /** Bumped by {@link reload}: a load that started before it must not mark what it compared as ready. */
  #generation = 0;
  /** Managed: the migrations were compared with the database and fit. */
  #ready = false;
  /** Managed: why the last comparison refused, and when — asked again after {@link RECHECK_MS}. */
  #refused: { error: unknown; at: number } | undefined;
  #loaded = false;
  /** Postgres: the `server_encoding` of the database, once asked; `undefined` until then and when it could not be asked. */
  #encoding: string | undefined;
  #stale = true;
  /** Counts the changes that made the metadata stale, see {@link #outdate}. */
  #changes = 0;
  /** The load that callers wait for: the newest one, until it ends or an older one brings the metadata up to date. */
  #loading: (Load & { readonly done: Promise<void> }) | undefined;
  #loads = 0;
  /** The {@link Load.order} of the load whose facts are published. */
  #publishedOrder = 0;
  /** Connections whose open transaction changed the schema: what was loaded may be their own, uncommitted view. */
  readonly #changing = new Set<object>();
  /** The connection the loaded metadata was read on — its view, while it holds a schema change. */
  #loadedOn: object | undefined;
  /** Resolved once no connection holds a schema change. */
  #idle: { promise: Promise<void>; resolve: () => void } | undefined;

  /** `name` is the connection's, for the errors of its migrations; `managed: false` reads the catalog and asks for no migrations. */
  constructor(driver: Driver, name = 'default', managed = true, source?: SchemaSource) {
    this.#driver = driver;
    this.#name = name;
    this.#managed = managed;
    this.#source = source;
  }

  /** The database it describes: `sqlite` or `pgsql`. */
  get driver(): Driver {
    return this.#driver;
  }

  /**
   * Postgres: the encoding of the database (`UTF8`, `LATIN1`, …) — what names are cut in at 63 bytes. Learned with the first load, so it is
   * `undefined` before and when the server did not say; whoever measures a name then assumes the longest letters any encoding has.
   */
  get serverEncoding(): string | undefined {
    return this.#encoding;
  }

  /** Whether the schema comes from the migrations; `false`: another tool manages the database and the catalog is read. */
  get managed(): boolean {
    return this.#managed;
  }

  /** Managed: the projection this metadata works with, once it has one (handed over, or loaded from the migration files). */
  get projection(): SchemaProjection | undefined {
    return this.#projection;
  }

  /** Managed: whether the migrations were compared with the database (or handed over), so queries are answered. */
  get ready(): boolean {
    return this.#handedOver || this.#ready;
  }

  /** Table → column → kind, as declared (SQLite) or reported (Postgres). */
  get kinds(): ReadonlyMap<string, ReadonlyMap<string, ColumnKind>> {
    return this.#current.kinds;
  }

  /** Table → column → the type its kind was read from: a projected column's pgsql type, or the catalog's own word for a column. */
  get types(): ReadonlyMap<string, ReadonlyMap<string, string>> {
    return this.#current.types;
  }

  /** Table → its secret columns. */
  get secrets(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.#current.secrets;
  }

  /** Table → its columns that can hold NULL. */
  get nullable(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.#current.nullable;
  }

  /** Table → its columns without the secret ones, in their order: what a relation loads unless told otherwise. */
  get columns(): ReadonlyMap<string, readonly string[]> {
    return this.#current.columns;
  }

  /** Table → the columns of its primary key, in key order; a table without one is missing. */
  get primaryKeys(): ReadonlyMap<string, readonly string[]> {
    return this.#current.primaryKeys;
  }

  /**
   * Table → the column sets of its primary key and unique indexes. An index with a condition, on a prefix (MySQL) or from `schema.raw()` on a
   * managed connection is not among them, so it says which columns are unique and never that no other index is.
   */
  get uniques(): ReadonlyMap<string, readonly (readonly string[])[]> {
    return this.#current.uniques;
  }

  /** Table → the columns a MySQL catalog says it counts up. Empty on a managed connection, whose migrations say it. */
  get autoIncrement(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.#current.autoIncrement;
  }

  /** Table → relation name → relation, derived from the foreign keys (as `db:types` derives them). */
  get relations(): ReadonlyMap<string, ReadonlyMap<string, Relation>> {
    return this.#current.relations;
  }

  /** What could not be derived (two foreign keys to one table without `.inverse()`, …) — `db:types` stops on these. */
  get problems(): readonly string[] {
    return this.#current.problems;
  }

  /** Tables whose migration called `softDeletes()`. */
  get softDeletes(): ReadonlySet<string> {
    return this.#current.softDeletes;
  }

  /** Tables whose migration called `timestamps()`. */
  get timestamps(): ReadonlySet<string> {
    return this.#current.timestamps;
  }

  /**
   * Whether a query may be compiled with what is loaded, synchronously: loaded, not stale, no load that callers wait for, and no open
   * transaction has changed the schema (or sees one of its own, see {@link during}). Otherwise the connection resolves its
   * placeholders once it runs it.
   */
  get fresh(): boolean {
    return this.#loaded && !this.#stale && this.#loading === undefined && this.#changing.size === 0 && this.#during.size === 0;
  }

  /**
   * Managed: the schema is this projection from now on, and the migrations need no comparison with the database — the migrator of
   * this process has just made it so. A refusal is lifted.
   */
  publish(projection: SchemaProjection): void {
    if (!this.#managed) return;
    this.#handedOver = true;
    this.#projection = projection;
    this.#ready = true;
    this.#refused = undefined;
    this.#published = this.#current = factsOfProjection(projection, this.#driver);
    this.#loaded = true;
    this.#stale = false;
  }

  /**
   * Managed: until {@link after}, the code running on `owner` — the connection of a migration's transaction — sees `projection`
   * (the schema as that migration has changed it so far); every other connection keeps the published one.
   */
  during(owner: object, projection: SchemaProjection): void {
    if (this.#managed) this.#during.set(owner, factsOfProjection(projection, this.#driver));
  }

  /** The migration on `owner` no longer sees a schema of its own. */
  after(owner: object): void {
    this.#during.delete(owner);
  }

  /**
   * Runs `work` — which resolves a query or reads a result, synchronously — with the schema `owner` sees: its own while a migration
   * on it has one ({@link during}), the published one otherwise.
   */
  as<T>(owner: object, work: () => T): T {
    const own = this.#during.get(owner);

    if (own === undefined) return work();
    const before = this.#current;

    this.#current = own;
    try {
      return work();
    } finally {
      this.#current = before;
    }
  }

  invalidate(): void {
    if (this.#managed) return;
    this.#outdate();
  }

  /** What is loaded, or being loaded, no longer counts as current. */
  #outdate(): void {
    this.#stale = true;
    this.#changes++;
  }

  /**
   * Forgets what was handed over, compared or read: the next query starts as the first query of a process does — the migration files
   * are read again and compared with the database, or the catalog is.
   */
  reload(): void {
    // A load under way started from what is forgotten here: it must not mark the new state ready.
    this.#generation++;
    this.#handedOver = false;
    this.#ready = false;
    this.#refused = undefined;
    this.#outdate();
  }

  /** A transaction on `connection` changed the schema: not fresh until it ends ({@link release}). */
  hold(connection: object): void {
    if (this.#managed) return;
    this.#changing.add(connection);
    this.#outdate();
    if (!this.#idle) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));

      this.#idle = { promise, resolve };
    }
  }

  /** Whether an open transaction on `connection` changed the schema — what it rolls back may undo that change. */
  holds(connection: object): boolean {
    return this.#changing.has(connection);
  }

  /** The transaction on `connection` ended — committed or rolled back: load again. */
  release(connection: object): void {
    if (!this.#changing.delete(connection)) return;
    this.#outdate();
    if (this.#changing.size === 0) {
      this.#idle?.resolve();
      this.#idle = undefined;
    }
  }

  /**
   * Loads what is stale, on `connection` — called by the driver whenever it hands out a connection. `owner` is the connection as
   * the driver knows it (`connection` may be a view of it), `inTransaction` whether the load runs inside a transaction of it.
   * Callers share one load. A caller on another connection waits for it only until it is {@link LOAD_WAIT_MS} old: the load may be
   * queued behind a lock that this caller's transaction holds, a wait the database cannot see. The first caller to give up starts a
   * load on its own connection, and the others wait for that one the same way. A load that fails while it is still the current one
   * fails the callers that waited for it with the same error, unless it ran inside a transaction: the error may be that transaction's
   * own (it is aborted, over, or waited too long for a lock), so those callers look again: one of them
   * loads on its own connection, and the others wait for that load.
   */
  async refresh(connection: DatabaseConnection, owner: object = connection, inTransaction = false): Promise<void> {
    // A load already under way may predate the latest change: wait for it, then look again.
    while (this.#loading || this.#stale) {
      const current = this.#loading;
      // The same connection has no limit: another load would only queue behind this one.
      const left = !current || current.owner === owner ? Infinity : current.startedAt + LOAD_WAIT_MS - performance.now();

      if (current && left > 0) {
        try {
          await settledWithin(current.done, left);
        } catch (error) {
          if (current.failed) throw error;
        }
      } else await this.#start(connection, owner, inTransaction);
    }
  }

  #start(connection: DatabaseConnection, owner: object, inTransaction: boolean): Promise<void> {
    const load: Load = { owner, startedAt: performance.now(), order: ++this.#loads, changes: this.#changes, failed: false };
    const done = this.#load(connection, load).then(
      () => {
        const unchanged = load.changes === this.#changes;

        // Also for an overtaken load: a database that takes longer than the limit would otherwise never count as loaded.
        if (unchanged) this.#stale = false;
        if (unchanged || this.#loading === load) this.#loading = undefined;
      },
      (error: unknown) => {
        if (this.#loading === load) {
          load.failed = !inTransaction;
          this.#stale = true;
          this.#loading = undefined;
        }

        throw error;
      },
    );

    this.#loading = Object.assign(load, { done });

    return done;
  }

  /**
   * Makes what is loaded safe to resolve a query of `owner` with. Managed, that is `refresh` — what is published is the schema of
   * the committed database, and a migration's own view is kept apart ({@link during}); nobody waits. On a connection another tool
   * manages, while a transaction on another connection has changed the schema, nothing loaded is safe: neither that transaction's
   * uncommitted view nor the committed one it is about to replace — so this waits until it ends, at most `limit` ms, then throws.
   * The connection holding the change resolves with its own view.
   */
  async settle(
    connection: DatabaseConnection,
    owner: object,
    { limit, name, inTransaction = false }: { limit: number; name: string; inTransaction?: boolean },
  ): Promise<void> {
    if (this.#managed) return this.refresh(connection, owner, inTransaction);
    const deadline = Date.now() + limit;

    for (;;) {
      if (this.#idle && !this.#changing.has(owner)) {
        await this.#ended(this.#idle.promise, deadline, limit, name);
        continue;
      }

      await this.refresh(connection, owner, inTransaction);
      if (this.#idle && !this.#changing.has(owner)) continue;
      if (this.#changing.has(owner) && this.#loadedOn !== owner) {
        this.#outdate(); // loaded on another connection: not this transaction's view
        continue;
      }

      return;
    }
  }

  async #ended(idle: Promise<void>, deadline: number, limit: number, name: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>(
      (resolve) => (timer = setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now()))),
    );

    try {
      if ((await Promise.race([idle, late])) === 'late') {
        throw new Error(
          `A query on the database connection "${name}" waited ${limit / 1000} s for a transaction that changes the schema to end ` +
            '(a migration in this process, on another connection), and it did not. The query reads rows or depends on what the ' +
            'migrations marked (secret columns, soft deletes, timestamps), which that transaction is changing, so it was not sent. ' +
            'See docs/migrations.md#migrating-a-running-app.',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async #load(connection: DatabaseConnection, load: Load): Promise<void> {
    if (this.#driver === 'pgsql' && this.#encoding === undefined) await this.#learnEncoding(connection);
    if (this.#managed) await this.#loadMigrated(connection, load);
    else await this.#loadCatalog(connection, load);
  }

  /** Publishes what `load` read, unless a newer load has published, or what is loaded is current already: `false` then. */
  #adopt(facts: Facts, { order, changes }: Load): boolean {
    // Current with no change since this load began: another one read it, maybe as the view of a transaction that changes the schema.
    if (order < this.#publishedOrder || (this.#loaded && !this.#stale && changes === this.#changes)) return false;
    this.#publishedOrder = order;
    this.#published = this.#current = facts;
    this.#loaded = true;

    return true;
  }

  /** Asks the server for its encoding, once: it is fixed for a database. An answer that does not come leaves it unknown, which every reader treats as the most careful case. */
  async #learnEncoding(connection: DatabaseConnection): Promise<void> {
    try {
      // Qualified: a `current_setting` in a schema the search_path names before pg_catalog would answer otherwise.
      const { rows } = await connection.executeQuery<{ e: unknown }>(
        CompiledQuery.raw("select pg_catalog.current_setting('server_encoding') as e"),
      );
      const encoding = rows[0]?.e;

      if (typeof encoding === 'string') this.#encoding = encoding;
    } catch {
      // Left unknown: the load goes on, and the schema it reads next fails the way it would have.
    }
  }

  /** Throws when the catalog cannot be read: this load then publishes nothing. */
  async #loadCatalog(connection: DatabaseConnection, load: Load): Promise<void> {
    const found = await introspect(catalogRunnerOn(connection, this.#driver), this.#driver);

    // Not a database Marmeon migrates: with its record of migrations the catalog alone would hide what the migrations say.
    assertNotMigrated(found.columns, this.#name);
    if (this.#adopt(factsFrom(found, this.#driver), load)) this.#loadedOn = load.owner;
  }

  /** The schema of the migration files, once the database is known to have the migrations they stand for. */
  async #loadMigrated(connection: DatabaseConnection, load: Load): Promise<void> {
    if (this.#refused && Date.now() - this.#refused.at < RECHECK_MS) throw this.#refused.error;
    if (this.#handedOver) return;
    const generation = this.#generation;
    const projection = await (this.#source?.projection?.() ?? Promise.resolve(emptyProjection));

    // The migrator of this process may have handed over its own while the files were read, or a reload asked for them again.
    if (this.#handedOver || this.#generation !== generation) return;
    if (!this.#ready) {
      try {
        // A connection that follows `default` is as ready as it is; its own database holds no record of migrations.
        if (this.#source?.follow) await this.#source.follow();
        else {
          const { unknown } = await checkMigrationState(
            catalogRunnerOn(connection, this.#driver),
            this.#driver,
            this.#name,
            projection.migrations.map((m) => m.name),
            async (text) => (await connection.executeQuery<any>(CompiledQuery.raw(text))).rows,
          );

          // Said once: not by a load that another one was faster than.
          if (unknown.length > 0 && !this.#ready) this.#source?.ahead?.(unknown);
        }
      } catch (error) {
        // The migrator of this process handed over meanwhile, or a reload came: the refusal is out of date.
        if (this.#handedOver || this.#generation !== generation) return;
        if (error instanceof MigrationStateError) {
          // Another load made the connection ready meanwhile: this refusal is out of date too.
          if (this.#ready) return;
          this.#refused = { error, at: Date.now() };
        }

        throw error;
      }

      if (this.#handedOver || this.#generation !== generation) return;
      this.#ready = true;
      this.#refused = undefined;
    }

    if (this.#adopt(factsOfProjection(projection, this.#driver), load)) this.#projection = projection;
  }
}

/** Waits for `work`, at most `ms`; an error of `work` within that time is thrown. */
async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  if (ms === Infinity) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const INTEGERS = new Set(['integer', 'int', 'bigint', 'smallint', 'int2', 'int4', 'int8']);

const MYSQL_INTEGER = /^(?:tinyint|smallint|mediumint|int|bigint)(?:\(\d+\))?(?: unsigned)?$/;

/**
 * The kind of a column from its type: what the catalog reports for `driver` (SQLite's declared type, Postgres's type name, MySQL's
 * `column_type`), or the pgsql type of a projected column, which every driver shares.
 */
export function kindOf(type: string, driver: Driver): ColumnKind {
  if (driver === 'mysql') return mysqlKindOf(type);
  const decimal = /^(?:numeric|decimal)\(\s*\d+\s*,\s*(\d+)\s*\)$/.exec(type);

  if (decimal) return { decimal: Number(decimal[1]) };
  if (type === 'boolean' || type === 'bool') return 'boolean';
  if (type === 'json' || type === 'jsonb') return 'json';
  if (type === 'datetime' || type.startsWith('timestamp')) return 'timestamp';
  if (type === 'uuid') return 'uuid';
  if (INTEGERS.has(type)) return 'integer';

  return 'other';
}

/** MySQL's `column_type`: `tinyint(1)` is the boolean, any other width of an integer is an integer; `char(36)` is text, only a projection says uuid. */
function mysqlKindOf(type: string): ColumnKind {
  const decimal = /^decimal\(\s*\d+\s*,\s*(\d+)\s*\)(?: unsigned)?$/.exec(type);

  if (decimal) return { decimal: Number(decimal[1]) };
  if (type === 'tinyint(1)') return 'boolean';
  if (type === 'json') return 'json';
  if (/^(?:datetime|timestamp)(?:\(\d\))?$/.test(type)) return 'timestamp';
  if (MYSQL_INTEGER.test(type)) return 'integer';

  return 'other';
}

const DDL = new Set(['CreateTableNode', 'AlterTableNode', 'DropTableNode', 'CreateIndexNode', 'DropIndexNode']);

/** Whether a statement changes what a catalog reading holds: DDL (indexes too: a unique one makes a hasOne). */
export function changesSchema(node: RootOperationNode): boolean {
  return DDL.has(node.kind);
}

const STATEMENT_DDL = /(?:create|alter|drop)\b/iy;
const STATEMENT_DDL_OR_DO = /(?:create|alter|drop|do)\b/iy;
const DOLLAR_TAG = /\$(?:[A-Za-z_]\w*)?\$/y;

/**
 * Whether raw SQL (`sql\`alter table …\``) contains a statement that begins with `create`, `alter` or `drop`.
 * Only a statement's start counts, after literals and comments are dropped: a query that merely mentions one of the words
 * (a literal, a CTE named `created`) must not reload the metadata, because the reload would make it measurably slower than
 * the same query without the word. A missed change leaves the metadata as loaded until the next recognized one; a stray match
 * only reloads. An unterminated literal, quoted identifier, comment or dollar tag runs to the end of the text; nested comments
 * and `E''` escapes are not parsed. With `withDo`, a statement that begins with `do` (a block of Postgres code) counts too.
 */
export function isRawSchemaChange(sql: string, withDo = false): boolean {
  const statement = withDo ? STATEMENT_DDL_OR_DO : STATEMENT_DDL;
  const end = sql.length;
  let i = 0;
  let atStart = true;

  while (i < end) {
    const char = sql[i]!;

    if (char === "'" || char === '"') {
      i = endOfQuoted(sql, i, char);
      atStart = false;
    } else if (char === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i);

      i = newline < 0 ? end : newline + 1;
    } else if (char === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);

      i = close < 0 ? end : close + 2;
    } else if (char === '$' && !/[\w$]/.test(sql[i - 1] ?? '') && (DOLLAR_TAG.lastIndex = i) >= 0 && DOLLAR_TAG.exec(sql)) {
      const tag = sql.slice(i, DOLLAR_TAG.lastIndex);
      const close = sql.indexOf(tag, i + tag.length);

      i = close < 0 ? end : close + tag.length;
      atStart = false;
    } else if (char === ';') {
      atStart = true;
      i++;
    } else if (/\s/.test(char)) {
      i++;
    } else {
      if (atStart) {
        statement.lastIndex = i;
        if (statement.test(sql)) return true;
      }

      atStart = false;
      i++;
    }
  }

  return false;
}

/** Index after the quoted literal or identifier that opens at `start` (a doubled quote stays inside it). Linear, without recursion. */
function endOfQuoted(sql: string, start: number, quote: string): number {
  let from = start + 1;

  for (;;) {
    const close = sql.indexOf(quote, from);

    if (close < 0) return sql.length;
    if (sql[close + 1] !== quote) return close + 1;
    from = close + 2;
  }
}

/**
 * The first `count` words of a statement, lower-cased, after whitespace and comments (`/* … *\/`, `-- …` with whitespace or a control character behind
 * the dashes, `# …`). A word begins with a letter or an underscore, and digits and underscores inside it belong to it; it ends at the first other character
 * (a parenthesis, a quote), where the reading stops; a statement that begins with a digit has no word. `/*!` and `/*!50000` open a comment that MySQL runs as code. With `executableComments`
 * as `'code'` (the default) what is inside is read as code, with `'comment'` it is skipped like any comment, and with a number (the server's
 * version as `major * 10000 + minor * 100 + patch`) it is read as that server reads it: a version comment of a newer version is skipped, the others
 * run. `executable` says that one that runs came before the first word, and so did `/*+`, a hint. Without the version, which reading errs on the safe
 * side depends on the caller: one that refuses a statement it takes for a `begin` wants all of them ({@link leadingReadings}).
 */
export function leadingWords(
  sql: string,
  count: number,
  executableComments: 'code' | 'comment' | number = 'code',
): { words: string[]; executable: boolean } {
  const words: string[] = [];
  let executable = false;
  let open = 0;
  let i = 0;
  const end = sql.length;
  const toNewline = () => {
    const newline = sql.indexOf('\n', i);

    i = newline < 0 ? end : newline + 1;
  };

  while (i < end && words.length < count) {
    const char = sql[i]!;

    if (/\s/.test(char)) i++;
    else if (char === '#') toNewline();
    else if (char === '-' && sql[i + 1] === '-' && endsMysqlDashes(i + 2 >= end ? NaN : sql.charCodeAt(i + 2))) toNewline();
    else if (char === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!' && typeof executableComments === 'number') {
        // As MySQL reads it: six digits and whitespace, or else five digits, give the version the server must have; fewer digits run always, and
        // the digits are code. A comment of a newer version is skipped like any other; `/*M!` (MariaDB) is a plain comment to MySQL.
        const digits = /^\d*/.exec(sql.slice(i + 3, i + 10))![0];
        const six = digits.length === 6 && /\s/.test(sql[i + 9] ?? '');
        const length = six ? 6 : digits.length >= 5 ? 5 : 0;

        if (length > 0 && Number(digits.slice(0, length)) > executableComments) {
          // A skipped version comment may hold one level of `/* … */` (two are a syntax error to the server): its `*/` does not end the comment.
          let from = i + 3;
          let close = sql.indexOf('*/', from);

          for (
            let nested = sql.indexOf('/*', from);
            close >= 0 && nested >= 0 && nested < close;
            nested = sql.indexOf('/*', from)
          ) {
            const inner = sql.indexOf('*/', nested + 2);

            if (inner < 0) {
              close = -1;
              break;
            }

            from = inner + 2;
            close = sql.indexOf('*/', from);
          }

          i = close < 0 ? end : close + 2;
        } else {
          executable = true;
          open++;
          i += 3 + length;
        }
      } else if (sql[i + 2] === '!' && executableComments === 'code') {
        executable = true;
        open++;
        i += 3;
        while (i < end && /\d/.test(sql[i]!)) i++;
      } else {
        if (sql[i + 2] === '+' || (sql[i + 2] === '!' && typeof executableComments !== 'number')) executable = true;
        const close = sql.indexOf('*/', i + 2);

        i = close < 0 ? end : close + 2;
      }
    } else if (char === '*' && sql[i + 1] === '/' && open > 0) {
      open--;
      i += 2;
    } else if (/[A-Za-z_]/.test(char)) {
      const start = i;

      while (i < end && /\w/.test(sql[i]!)) i++;
      words.push(sql.slice(start, i).toLowerCase());
    } else break;
  }

  return { words, executable };
}

/**
 * Every reading of the first `count` words of a statement that a server may give it, for a caller that must not miss a keyword: the words of
 * {@link leadingWords} with executable comments read as code, and as comments, and for each leading executable comment (`/*!80000 begin *\/`) the words
 * that stand first inside it, followed by what comes after the comment. A statement without such a comment has the one reading.
 */
export function leadingReadings(sql: string, count: number): string[][] {
  const code = leadingWords(sql, count);
  const readings = [code.words];

  if (!code.executable) return readings;
  readings.push(leadingWords(sql, count, 'comment').words);
  const end = sql.length;
  let i = 0;

  while (i < end) {
    const char = sql[i]!;

    if (/\s/.test(char)) i++;
    else if (
      char === '#' ||
      (char === '-' && sql[i + 1] === '-' && endsMysqlDashes(i + 2 >= end ? NaN : sql.charCodeAt(i + 2)))
    ) {
      const newline = sql.indexOf('\n', i);

      i = newline < 0 ? end : newline + 1;
    } else if (char === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      const after = close < 0 ? end : close + 2;

      if (sql[i + 2] === '!') {
        let start = i + 3;

        while (start < end && /\d/.test(sql[start]!)) start++;
        readings.push(leadingWords(`${sql.slice(start, close < 0 ? end : close)} ${sql.slice(after)}`, count).words);
      }

      i = after;
    } else break;
  }

  return readings;
}
