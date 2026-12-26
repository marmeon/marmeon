import { AsyncLocalStorage } from 'node:async_hooks';
import { TransactionError, TransactionFinishedError } from '@marmeon/core';
import {
  anyTransactionOf,
  endLevelHold,
  holdInLevels,
  leftTransactionOf,
  openLevelHold,
  refuseSavepointOutside,
  transactionOf,
  withCode,
  type LevelHold,
  type TransactionFrame,
} from '@marmeon/core/internal';
import {
  CompiledQuery,
  isAbortedTransactionError,
  isCommittedTransactionError,
  type DatabaseConnection,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely';
import { forgetConnectionKey } from './connection-key-state.ts';
import { markEndedIsolation } from './deadlock.ts';
import { EXCLUSIVE, exclusively, type Exclusive } from './exclusive-turns.ts';
import { changesSchema, isRawSchemaChange, type SchemaMetadata } from './metadata.ts';
import { noteMysqlDuplicate } from './mysql-duplicates.ts';
import { transactionControls } from './mysql-transaction-control.ts';
import { PREFIX, SECRET, UNWRITTEN } from './placeholders.ts';
import { sqliteTransactionOpen } from './sqlite.ts';
import {
  claimCallbackMark,
  controlledCommit,
  insideCallback,
  unitRolledBack,
  type CallbackMark,
} from './transaction-callback.ts';
import type { Driver as SqlDriver } from './schema/blueprint.ts';

/** A connection could not be opened — with the connection's name and where it points, never its password. */
export class DatabaseConnectionError extends Error {
  override name = 'DatabaseConnectionError';
}

/**
 * The error for a connection that could not be opened (D11), with the connection's name and target. A key or certificate file that
 * cannot be read says its path (`sslkey` of the URL): the path stays out of the message.
 */
export function connectionError(context: Pick<DriverContext, 'name' | 'target'>, error: unknown): DatabaseConnectionError {
  const reason =
    // pg-pool's wait for a free connection shares the connect timeout; opening a connection says "due to connection timeout".
    error instanceof Error && error.message === 'timeout exceeded when trying to connect'
      ? 'no free connection within the connect timeout; raise DB_POOL_MAX or shorten transactions'
      : isMysqlRefusal(error)
        ? `${error.code}: ${error.message}`
        : (error as { code?: unknown } | null)?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'
          ? // The driver's own message tells to switch on an option that a URL cannot set.
            "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED: the server needs the password over an encrypted connection, and Marmeon asks a server for its public key instead only on a loopback host: set ssl-mode=VERIFY_CA with ssl-ca, or VERIFY_IDENTITY, in DB_URL, or in the url of the connection's definition (REQUIRED encrypts too, but sends the password to whoever answers). A connection given by DB_HOST or by parts needs such a URL for that."
          : error instanceof Error && typeof (error as { path?: unknown }).path === 'string'
            ? `${(error as { code?: string }).code ?? 'error'}: a certificate or key file named in the URL (sslcert, sslkey, sslrootcert) could not be read`
            : error instanceof Error
              ? error.message || (error as { code?: string }).code || error.name
              : String(error);

  return new DatabaseConnectionError(
    withCode('D11', `Could not connect to the database connection "${context.name}" (${context.target}): ${reason}`),
    { cause: error },
  );
}

/** The `mysql2` errors of a connection that reached the server and was turned away: its message names the account and the database, never the password. */
function isMysqlRefusal(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error &&
    ((error as { code?: unknown }).code === 'ER_ACCESS_DENIED_ERROR' || (error as { code?: unknown }).code === 'ER_BAD_DB_ERROR')
  );
}

export interface DriverContext {
  /** The connection's name, e.g. `default`. */
  readonly name: string;
  /** The SQL dialect. Postgres aborts a transaction whose statement failed ({@link MarmeonDriver}). */
  readonly driver: SqlDriver;
  /** Where it points, for error messages: `sqlite storage/database.sqlite`, `pgsql postgres://marmeon:***@localhost/app`, `mysql mysql://marmeon:***@localhost:3306/app`. */
  readonly target: string;
  /** Refreshed on each connection handed out, while stale (see {@link SchemaMetadata}). */
  readonly metadata?: SchemaMetadata;
  /** Queries compiled before the metadata was fresh: resolved on the connection that runs them, after it loaded the metadata. */
  readonly deferred?: DeferredQueries;
  /** {@link SerialHooks.skip} for every connection of the driver. */
  readonly skip?: SerialHooks['skip'];
  /** What the rows of a query get once it ran — the relations' nested values converted (`RelationsPlugin.convert`). */
  readonly results?: { convert(query: CompiledQuery, result: QueryResult<unknown>): void };
}

/** What the connection's plugins left unresolved while compiling (see `SchemaResolver`). */
export interface DeferredQueries {
  /** The query written again, at once, when the schema its text was written from has been replaced; asked before {@link deferred}. */
  anew?(query: CompiledQuery): CompiledQuery | undefined;
  deferred(query: CompiledQuery): boolean;
  resolve(query: CompiledQuery): CompiledQuery;
}

/**
 * Wraps a dialect's driver with what every Marmeon connection needs: nested transactions become savepoints (so a test can
 * wrap everything in one, {@link MarmeonDriver.isolate}); inside `connections.transaction(callback)` every query of the
 * connection gets the transaction's connection, and work after it finished is refused ({@link TransactionFinishedError});
 * SQLite's one-connection lock lives here, so a query inside a transaction never waits for the transaction that holds it;
 * the queries of a shared connection take turns (`pg` must not get a query while another runs); a failure names the
 * connection; schema metadata is loaded on the connection being handed out, never through the pool a transaction may hold.
 */
export function withMarmeonDriver(dialect: Dialect, context: DriverContext): { dialect: Dialect; driver: MarmeonDriver } {
  const adapter = dialect.createAdapter();
  const driver = new MarmeonDriver(dialect.createDriver(), context, {
    single: adapter.supportsMultipleConnections === false,
    transactionOpen: sqliteTransactionOpen(dialect),
  });

  return {
    driver,
    dialect: {
      // Kysely would lock single-connection dialects (SQLite) around every connection it hands out — before asking the
      // driver, so a query inside a transaction would wait for the transaction itself. The driver locks instead.
      createAdapter: () => multipleConnections(adapter),
      createQueryCompiler: () => dialect.createQueryCompiler(),
      createIntrospector: (db) => dialect.createIntrospector(db),
      createDriver: () => driver,
    },
  };
}

export class MarmeonDriver implements Driver {
  readonly #driver: Driver;
  readonly #context: DriverContext;
  /** Open transaction levels per connection: 1 = a real transaction, 2+ = savepoints inside it. Counts every change of a connection's level ({@link LevelMap.changes}). */
  readonly #depth = new LevelMap();
  /** The isolation level each connection's outermost transaction level (the app's, above an isolation's base) was begun with; see {@link MarmeonDriver.beganIsolation}. */
  readonly #began = new WeakMap<DatabaseConnection, TransactionSettings['isolationLevel']>();
  /** The levels that a begin on a handle of no lease opened without an owner (a frame's chain, a second begin on the connection itself): an end on such a handle takes the top one. */
  readonly #unowned = new WeakMap<DatabaseConnection, Set<number>>();
  /**
   * Postgres: the levels (of {@link #depth}) in which a statement failed on the server. Postgres aborts such a level, whatever the
   * code does with the error, so it cannot commit: see {@link MarmeonDriver.commitTransaction}.
   */
  readonly #tainted = new WeakMap<DatabaseConnection, Set<number>>();
  /** The levels whose nested level failed to roll back: what that level did may still be part of them, so they cannot commit. A rollback of a level above it does not heal it; one of its own or of a level below it does. */
  readonly #unrolled = new WeakMap<DatabaseConnection, Set<number>>();
  /**
   * Connections whose outermost transaction Postgres ended by answering the commit with a rollback. Kysely's rollback that follows
   * finds nothing left to undo and sends nothing; the entry goes with the next begin or release.
   */
  readonly #ended = new WeakSet<DatabaseConnection>();
  /** The depth of the connection when an ambient transaction began on it: what is open again once that transaction has ended. */
  readonly #bases = new WeakMap<TransactionFrame, number>();
  #init: Promise<void> | undefined;
  /** While isolated: the one connection every query uses, inside a transaction that is rolled back later. */
  #pinned: DatabaseConnection | undefined;
  /**
   * The pinned connections of isolations that have rolled back. Work still running after the rollback (a request that outlived
   * its test) releases the object it was given — the rollback has returned the pool's client already, and the pool may have
   * handed it to someone else since, so these releases are swallowed. Each isolation pins an object of its own for that.
   */
  readonly #retired = new WeakSet<DatabaseConnection>();
  /** The dialect has one physical connection (SQLite): one user at a time, by {@link #lock}. */
  readonly #single: boolean;
  readonly #lock = new ConnectionLock();
  /** Whether the dialect's one connection is inside a transaction, as the database says (SQLite): a `begin` sent as a statement counts. */
  readonly #transactionOpen: (() => boolean) | undefined;
  /** The connection the lock is held for, while it is. */
  #lockHolder: DatabaseConnection | undefined;
  /** Each hand-out of a connection to a caller that Kysely releases: what it was given, so a release that comes after the lease was given up is told. */
  readonly #leases = new WeakMap<DatabaseConnection, Lease>();
  /** While isolated on a dialect with several connections: ambient transactions take turns on the pinned connection. */
  readonly #turns = new ConnectionLock();
  /** Whether this isolation has told of transactions taking turns (once each: a test that races requests would repeat it for every one). */
  #warnedOfTurns = false;
  /**
   * Connections bound to an ambient transaction, with how many hold them: the transaction itself and each query
   * running inside it. The last release really releases (and unlocks) it.
   */
  readonly #holders = new Map<DatabaseConnection, number>();
  /** The outermost frame that began on the connection {@link #holders} counts: where every frame shares one connection (SQLite), whose holders those are. */
  readonly #holderOf = new Map<DatabaseConnection, TransactionFrame>();

  /**
   * Who opened which level (of {@link #depth}) on a connection: the transaction frame whose own begin it was, or the lease Kysely's own
   * `db.transaction()` or the work of a write through a transaction handle ({@link #units}) runs on. The frames of the levels an end takes are marked ended, the leases told ({@link #leaseLost}). A commit never takes a level that
   * a frame or lease still running owns above its own: it refuses. A rollback ends its own level and everything above it, and those owners lose their levels.
   */
  readonly #frameLevels = new WeakMap<DatabaseConnection, Map<number, TransactionFrame | DatabaseConnection>>();
  /** The leases that run the work of a write through a transaction handle in a savepoint level of their own ({@link MarmeonDriver.openLevel}), not a transaction of Kysely's. */
  readonly #units = new WeakSet<DatabaseConnection>();
  /** Units whose level an end of the outermost transaction of the app took under isolate(), until that end has been sent: where no seal covers the window. */
  /** The units this end of a level marked pending in `#endFrames`: read by its caller right after `#leave`, before anything awaits. */
  #marks: DatabaseConnection[] = [];
  /** The frame whose transaction a unit's work belongs to, when it has one. */
  readonly #hosts = new WeakMap<DatabaseConnection, TransactionFrame>();
  readonly #pendingUnits = new WeakMap<DatabaseConnection, Set<DatabaseConnection>>();
  /** Which opening each open level of a connection is: a number that no other begin of the process gets, so a level of a later transaction at the same depth is told from this one. */
  readonly #levelIds = new WeakMap<DatabaseConnection, Map<number, number>>();
  /**
   * The connection each transaction frame's own begin was handed ({@link #ownView}) → what it is a view of, and whether Kysely released it. Not a lease:
   * the frame, not the view, owns the level its begin opens. Only that nothing goes through it after its release.
   */
  readonly #ownViews = new WeakMap<
    DatabaseConnection,
    { readonly connection: DatabaseConnection; readonly frame: TransactionFrame; released: boolean }
  >();

  /**
   * The level of a lease (Kysely's own transaction) inside a transaction, per connection: it holds the work of the frames and units
   * above it until it ends (`holdInLevels` of `@marmeon/core/internal`).
   */
  readonly #holds = new WeakMap<DatabaseConnection, Map<number, LevelHold>>();
  /** The levels the begins of one lease opened, in order: the last is the one its commit or rollback ends. */
  readonly #leaseLevels = new WeakMap<DatabaseConnection, number[]>();
  /** The mark of the `db.transaction()` callback whose begin opened each level of a lease; a level whose begin claimed no mark (a `db.startTransaction()`, a begin outside a wrapped `execute()`) has no entry. */
  readonly #leaseMarks = new WeakMap<DatabaseConnection, Map<number, CallbackMark>>();
  /** How many levels of a lease an end of another owner took: until its own rollback, the lease refuses every statement. */
  readonly #leaseLost = new WeakMap<DatabaseConnection, number>();
  /** The frames whose level ended on the driver's side (a commit, rollback, release or rollback to savepoint was queued), and how. */
  readonly #frameEnds = new WeakMap<TransactionFrame, 'committed' | 'rolled back'>();
  /** The level a frame's own begin opened (its first): the level its commit or rollback ends, never one below it. */
  readonly #levelOf = new WeakMap<TransactionFrame, number>();
  /** The frames whose level was ended by an end that was not their own: their commit is refused and their rollback has nothing left to send. */
  readonly #overtaken = new WeakSet<TransactionFrame>();
  /** How many acquisitions routed through a frame are out (its transaction and each query inside it): infrastructure work that merely shares the connection is not counted. */
  readonly #routed = new WeakMap<TransactionFrame, number>();
  /**
   * The level a nested frame's own begin is setting, from the moment its `savepoint` statement is queued until `beginTransaction` recorded it or
   * failed: a statement that queues in that window already runs inside the savepoint ({@link #besideLevel}).
   */
  readonly #opening = new WeakMap<DatabaseConnection, Map<number, TransactionFrame | DatabaseConnection>>();
  /**
   * The level whose `release savepoint` is queued and has not succeeded yet, by owner: a statement queued behind a release that then fails runs inside the
   * still open savepoint. Dropped when its release succeeds or any end at or below its level runs ({@link #besideLevel} judges it as running until then).
   */
  readonly #releasing = new WeakMap<DatabaseConnection, Map<number, TransactionFrame | DatabaseConnection>>();
  /**
   * Who ran above a level of a connection when the callback of that level settled, by level. Kysely waits for a statement under way before it
   * sends the commit, so such work can fail and end its level in between: the commit then finds nothing running (see {@link #committed}).
   */
  readonly #leftRunning = new WeakMap<DatabaseConnection, Map<number, Set<TransactionFrame | DatabaseConnection>>>();
  /**
   * The levels of a connection whose callback has settled, until their next begin. A unit that rolls back above one is noted in
   * {@link #leftRunning}: it may have been waiting its turn on the handle, not open yet, when the callback settled.
   */
  readonly #ending = new WeakMap<DatabaseConnection, Set<number>>();
  /** The frames and leases whose level ended with their own commit (a `release savepoint` that succeeded). */
  readonly #committed = new WeakSet<TransactionFrame | DatabaseConnection>();
  /** The begins, commits and rollbacks under way on a connection: its release waits for them ({@link #release}). */
  readonly #underWay = new WeakMap<DatabaseConnection, Set<Promise<void>>>();
  /** The transactions that sent a statement (by Kysely's query id, which every run of one builder shares) through their own connection: {@link #statementFrame}. */
  readonly #ownStatements = new WeakMap<object, WeakSet<TransactionFrame>>();
  /**
   * Connections that accept only the driver's end statements, and why. `end`: the outermost transaction queued its commit or rollback; lifted when that
   * end succeeds, kept after a failed commit until `rollback()` succeeds and, once the connection's release undid a transaction left open, until the connection is handed out again. A failed rollback of any kind becomes `failed`.
   * `retired`, `closed` and `failed` (an outermost rollback failed: the wrapper is dead and the raw connection gets a fresh one at its next hand-out): never
   * lifted. A frameless handle (the `trx` of Kysely's own transaction, or a `trx` used outside the callback's call chain) is sealed only while the end statement
   * runs; after the lift Kysely's own state check takes over and refuses what is still queued. The gate of a released lease stays as the backstop: no
   * statement of it reaches the transaction of the next caller of the connection. A savepoint's handle is never sealed.
   * Work started in the callback's own call chain is refused by its frame. One more exit: a `begin` at depth 0 on a connection whose commit ended in D24 (no
   * rollback yet) lifts the seal; only a direct driver call reaches it.
   */
  readonly #sealed = new WeakMap<DatabaseConnection, 'end' | 'retired' | 'closed' | 'failed'>();

  /** A pool that never joins an ambient transaction: an infrastructure connection's own pool. */
  readonly #detached: boolean;
  /**
   * Each connection of the dialect's driver as handed out here: its queries take turns ({@link serialQueries}). An
   * isolation pins a wrapper of its own that is not kept here; see `#retired`.
   */
  readonly #serial = new WeakMap<DatabaseConnection, DatabaseConnection>();
  /** A cached wrapper → the connection of the dialect's driver it wraps. */
  readonly #raw = new WeakMap<DatabaseConnection, DatabaseConnection>();

  constructor(
    driver: Driver,
    context: DriverContext,
    options: { single?: boolean; detached?: boolean; transactionOpen?: () => boolean } = {},
  ) {
    this.#driver = driver;
    this.#context = context;
    this.#single = options.single ?? false;
    this.#detached = options.detached ?? false;
    this.#transactionOpen = options.transactionOpen;
  }

  /** The connection's name, e.g. `default`. */
  get name(): string {
    return this.#context.name;
  }

  /**
   * Whether everyone shares one physical connection: SQLite, or a connection isolated for a test. Work that must not
   * join an open transaction cannot get a connection of its own here while that transaction holds it.
   */
  get sharesOneConnection(): boolean {
    return this.#single || this.#pinned !== undefined;
  }

  /**
   * @internal — for infrastructure connections: a connection of its own, never the ambient transaction's (on a
   * shared physical connection, the caller has made sure no transaction of its call chain holds it).
   */
  acquireDetached(options?: Parameters<Driver['acquireConnection']>[0]): Promise<DatabaseConnection> {
    return this.#acquire(options);
  }

  /**
   * @internal — for the migrator and `db:show`: a connection of its own, handed out without loading the schema metadata, so they can
   * reach a database whose migrations this release refuses to answer queries for (`migrate` is what ends the refusal). Never
   * the ambient transaction's.
   */
  acquireUnchecked(options?: Parameters<Driver['acquireConnection']>[0]): Promise<DatabaseConnection> {
    return this.#acquire(options, false);
  }

  init(options?: Parameters<Driver['init']>[0]): Promise<void> {
    // A query after the shutdown would open a pool that nothing closes any more.
    if (this.#closed) return Promise.reject(this.#closedError());
    // Once: Kysely inits lazily on the first query, `isolate()` may need it earlier.
    this.#init ??= this.#connecting(() => this.#driver.init(options)).catch((error: unknown) => {
      this.#init = undefined;
      throw error;
    });

    return this.#init;
  }

  async acquireConnection(options?: Parameters<Driver['acquireConnection']>[0]): Promise<DatabaseConnection> {
    if (this.#detached) return this.#acquire(options);

    // Throws when this call chain's transaction has finished: never a silent fallback to a fresh connection.
    const frame = transactionOf(this);

    if (frame) this.#refuseEnded(frame);
    if (frame)
      return frame.resource === undefined
        ? this.#ownView(await this.#begin(frame, options), frame)
        : this.#lease(await this.#join(frame, frame.resource as DatabaseConnection), frame);
    const left = leftTransactionOf(this);

    if (left && (this.#single || this.#pinned)) {
      throw new TransactionError(
        `outsideTransaction() cannot reach the database connection "${this.#context.name}" while the transaction it stepped out of is open: ` +
          `the connection has a single physical connection (${this.#pinned ? "a test's isolated connection" : 'SQLite'}), which that transaction holds — ` +
          'the work would wait for it forever. Do it after the transaction instead (catch the error, record, rethrow).',
      );
    }

    return this.#lease(await this.#acquire(options));
  }

  /**
   * The connection as a lease of its own, for a caller that Kysely releases. A stream that is read no further holds its lease; when another
   * query needs the connection, a lease that carries nothing but that one stream ends with it (one that also sent a statement, a second stream
   * or a transaction keeps the connection, and the query waits). An ended lease is dead, and the release Kysely sends when the stream is finally read, if it ever is, finds nothing to do.
   */
  #lease(connection: DatabaseConnection, frame?: TransactionFrame): DatabaseConnection {
    const lease: Lease = { connection, frame, done: false, transaction: false, ended: false, view: connection };
    // Asked in the sender's call chain and again once the statement is resolved: one that waited (for the schema metadata) past the
    // release would run in the transaction of whoever got the connection next. A lease its stream gave up refuses on its own (D33).
    const view = leaseOf(
      connection,
      () => this.#abandon(lease),
      () =>
        lease.done && !lease.ended
          ? new TransactionError(leaseReleased(this.#context.name))
          : (this.#leaseLost.get(lease.view) ?? 0) > 0
            ? new TransactionError(withCode('D24', LEVEL_TAKEN))
            : undefined,
    );

    if (!view) return connection;
    lease.view = view;
    this.#leases.set(view, lease);
    LEASED.set(view, connection);

    return view;
  }

  /**
   * The connection a frame's own begin runs on, as Kysely's `trx` keeps it: a view that refuses every statement once Kysely released it, or once
   * the end of a transaction around it took its level. A statement sent on the `trx` then (of a nested transaction still running, or left open by
   * Kysely when its `rollback to savepoint` failed) has no query id of the transaction, and on the connection itself it would pass as infrastructure
   * that merely shares the connection and run outside the transaction.
   */
  #ownView(connection: DatabaseConnection, frame: TransactionFrame): DatabaseConnection {
    const entry = { connection, frame, released: false };
    const view = leaseOf(connection, ignore, () =>
      entry.released || this.#overtaken.has(frame)
        ? (this.#endedAround(frame) ?? new TransactionFinishedError(frame))
        : undefined,
    );

    if (!view) return connection;
    this.#ownViews.set(view, entry);
    LEASED.set(view, connection);

    return view;
  }

  #abandon(lease: Lease): void {
    // A lease that carried more than its stream (a statement, a second stream, a transaction) stays with its caller: session state it set is
    // reset through it, and the connection goes back when Kysely releases it. Only the stream ends.
    if (lease.done || lease.transaction || leaseCarried(lease.view)) return;
    lease.done = true;
    lease.ended = true;
    endLease(lease.view);
    const routed = lease.frame ? this.#routed.get(lease.frame) : undefined;

    if (lease.frame && routed) this.#routed.set(lease.frame, routed - 1);
    this.#release(lease.connection).catch(ignore);
  }

  /** Shadowed today by the lease's refusing `executeQuery`; kept so a Kysely that calls these differently still fails closed. */
  #refuseEnded_(connection: DatabaseConnection): void {
    if (this.#leases.get(connection)?.ended) throw new Error(withCode('D33', leaseEnded(this.#context.name)));
  }

  /** A lease whose level another end took sends nothing more: its savepoints would run in the transaction of whoever owns the level now. */
  #refuseLost(connection: DatabaseConnection): void {
    if ((this.#leaseLost.get(connection) ?? 0) > 0) throw new TransactionError(withCode('D24', LEVEL_TAKEN));
  }

  /** The connection a lease was made of, which the driver keeps its state by. */
  #canonical(connection: DatabaseConnection): DatabaseConnection {
    return this.#leases.get(connection)?.connection ?? this.#ownViews.get(connection)?.connection ?? connection;
  }

  /** @internal — throws `TransactionFinishedError` when a level of `frame`, or of a transaction of this connection around it, ended on the driver's side, or when one of them finished. */
  refuseEnded(frame: TransactionFrame): void {
    this.#refuseEnded(frame);
  }

  /** @internal — what {@link refuseEnded} would throw for `frame`, or `undefined`. */
  endedError(frame: TransactionFrame): TransactionFinishedError | undefined {
    return this.#endedAround(frame);
  }

  /**
   * Work started in a transaction (or a savepoint around it) is refused before it takes a connection when a level of `frame`, or of a transaction
   * of this connection around it, ended on the driver's side, or when one of them finished, whether or not it owned a level: the work would
   * register at the next level and run in the transaction around the ended one, or in none.
   */
  #refuseEnded(frame: TransactionFrame): void {
    const ended = this.#endedAround(frame);

    if (ended) throw ended;
  }

  /** The refusal for the first transaction of this driver, from `frame` outwards, that finished or whose level ended; `undefined` when none did. */
  #endedAround(frame: TransactionFrame): TransactionFinishedError | undefined {
    for (let current: TransactionFrame | undefined = frame; current; current = current.parent) {
      if (current.owner !== this) continue;
      const outcome = this.#frameEnds.get(current);

      if (outcome !== undefined || !current.open)
        return new TransactionFinishedError(current, current.open ? outcome : undefined);
    }

    return undefined;
  }

  async releaseConnection(connection: DatabaseConnection, options?: Parameters<Driver['releaseConnection']>[1]): Promise<void> {
    const lease = this.#leases.get(connection);

    if (lease) {
      if (lease.done) return;
      lease.done = true;
      connection = lease.connection;
    }

    const own = this.#ownViews.get(connection);

    if (own) {
      if (own.released) return;
      own.released = true;
      connection = own.connection;
    }

    // Kysely releases in the async context it acquired in.
    const frame = anyTransactionOf(this);
    const routed = frame ? this.#routed.get(frame) : undefined;

    if (frame && routed) this.#routed.set(frame, routed - 1);

    return this.#release(connection, options);
  }

  /** @internal — releases a connection acquired by acquireDetached() or acquireUnchecked(): never routed through a frame, so no frame's count changes. */
  releaseDetached(connection: DatabaseConnection, options?: Parameters<Driver['releaseConnection']>[1]): Promise<void> {
    const own = this.#ownViews.get(connection);

    // The view of a frame's own begin dies with any release of it, as at releaseConnection().
    if (own) {
      if (own.released) return Promise.resolve();
      own.released = true;
      connection = own.connection;
    }

    return this.#release(connection, options);
  }

  async #release(connection: DatabaseConnection, options?: Parameters<Driver['releaseConnection']>[1]): Promise<void> {
    // A begin, commit or rollback nobody awaited is still under way (the callback of db.connection() failed beside a startTransaction(), say):
    // what it leaves open is read once it has settled, or the connection would go to the next caller inside that transaction.
    // Not for a test's pinned connection: it goes to nobody, and what is under way on it belongs to any of the requests that share it.
    const underWay = connection === this.#pinned || this.#retired.has(connection) ? undefined : this.#underWay.get(connection);

    while (underWay?.size && (this.#holders.get(connection) ?? 1) <= 1) await Promise.all(underWay);
    const holders = this.#holders.get(connection);

    if (holders !== undefined) {
      if (holders > 1) {
        this.#holders.set(connection, holders - 1);

        return;
      }

      this.#holders.delete(connection);
    }

    this.#holderOf.delete(connection);
    this.#ended.delete(connection);
    // The transaction is over for good: what its work still sends belongs to whoever has the connection next.
    if (connection !== this.#pinned) this.#pendingUnits.delete(connection);
    // A pinned connection (an isolated test) stays one transaction for as long as it is pinned.
    if (connection !== this.#pinned) forgetConnectionKey(connection);
    let leftOpen = false;

    try {
      // A transaction still recorded at the final release was left open (an error that made Kysely skip its rollback, a path nobody
      // thought of): undo it here, so the pool never hands it to the next request. A failed rollback leaves the discarding to the
      // dialect: pg's driver marks the client for discard; on MySQL the guarded pool's release runs COM_RESET_CONNECTION and destroys
      // the connection when that fails (mysql-lease.ts); SQLite's rollback fails only on a closed handle. The connection is released either way.
      if (this.#depth.has(connection) && connection !== this.#pinned && !this.#retired.has(connection)) {
        this.#depth.delete(connection);
        this.#tainted.delete(connection);
        this.#unrolled.delete(connection);
        this.#context.metadata?.release(connection);
        let failed = false;

        leftOpen = true;
        // Whatever of this transaction still arrives is refused: before the rollback is queued, as at any end.
        this.#endFrames(connection, 1, 'rolled back');
        this.#sealed.set(connection, 'end');
        try {
          await this.#driver.rollbackTransaction(this.#controls(connection));
        } catch {
          // Nothing to add to the error that left the transaction open; the warning below says the rollback failed.
          failed = true;
          this.#kill(connection);
        }

        this.#warnLeftOpen(failed);
      }

      // The rollback above marked the units again (`#endFrames`): the connection is released, and what their work sends now belongs to whoever has it next.
      if (connection !== this.#pinned) this.#pendingUnits.delete(connection);
      if (connection !== this.#pinned && !this.#retired.has(connection))
        await this.#driver.releaseConnection(connection, options);
    } finally {
      if (this.#single) this.#unlock();
    }

    // Whoever committed (or thought they did) did not commit: the transaction is undone, and the caller learns it.
    if (leftOpen) throw new TransactionError(withCode('D24', releasedOpen(this.#context.name)));
  }

  /**
   * Takes the lock of a single-connection dialect. While another lease holds it, a stream of that connection that holds a lease of its own and
   * nothing else ends at its next chunk, so the lease is given up for this query. It waits instead while a transaction is open on the
   * connection (above the base an isolation opened, or as the database reports it): then only the transaction's own queries end its streams. Whether a transaction is open is asked when a stream
   * would end, not when the demand is made: the transaction may begin or end after this query started to wait. The demand follows the lock
   * from holder to holder.
   */
  async #obtainLock(): Promise<void> {
    let withdraw: (() => void) | undefined;

    try {
      while (this.#lock.busy) {
        withdraw?.();
        withdraw = undefined;
        const holder = this.#lockHolder;

        if (holder)
          withdraw = demandConnection(
            holder,
            () =>
              (this.#depth.get(holder) ?? 0) <= (holder === this.#pinned ? 1 : 0) &&
              (holder === this.#pinned || !this.#transactionOpen?.()),
          );
        await Promise.race([this.#lock.free(), this.#nextHolder()]);
      }

      await this.#lock.obtain();
    } finally {
      withdraw?.();
    }
  }

  #holderWaiters: Array<() => void> = [];

  #nextHolder(): Promise<void> {
    return new Promise((resolve) => this.#holderWaiters.push(resolve));
  }

  #setHolder(connection: DatabaseConnection): void {
    this.#lockHolder = connection;
    for (const wake of this.#holderWaiters.splice(0)) wake();
  }

  #unlock(): void {
    this.#lockHolder = undefined;
    this.#lock.release();
  }

  #warnLeftOpen(failed: boolean): void {
    process.emitWarning(
      `A transaction on "${this.#context.name}" was still open when its connection was released; Marmeon rolled it back` +
        (failed ? ' — the rollback failed; the driver discards or resets the connection' : ''),
      { type: 'MarmeonDatabaseWarning', code: 'MARMEON_TRANSACTION_LEFT_OPEN' },
    );
  }

  /**
   * @internal — called once an ambient transaction has ended (its commit or rollback ran, or failed). On a connection that is still inside
   * a transaction around it (a savepoint, or a test's isolated connection), only the levels that were open when it began may be open now.
   * More means a transaction inside it was never closed (Kysely skips the rollback of a transaction whose callback threw its own marker
   * error): its commit or rollback was taken for the one of an inner level, and this transaction's own savepoint is still open. That is
   * rolled back here, with everything above it, and a transaction that reported success throws D24 instead. The outermost transaction of
   * a connection is held to the same when a statement of its own still holds the connection, and otherwise at the release of the connection.
   * A frame whose begin never took a level (it was refused), or whose level an end of another frame took, has nothing to undo: it returns at once.
   */
  async closed(frame: TransactionFrame, completed: boolean): Promise<void> {
    if (!this.#levelOf.has(frame) || this.#overtaken.has(frame)) return;
    const base = this.#bases.get(frame);
    const connection = frame.resource as DatabaseConnection | undefined;

    if (base === undefined || connection === undefined) return;
    if (base === 0) {
      // The outermost transaction of a connection is held to this when a statement of its own still holds the connection: the final release,
      // which the guard in releaseConnection() watches, has not come. Once it has, the connection may belong to someone else already. Where
      // frames share one connection (SQLite), only the frame whose holders these are may undo what is open on it.
      if (
        this.#holderOf.get(connection) !== frame ||
        !this.#holders.has(connection) ||
        !this.#depth.has(connection) ||
        connection === this.#pinned
      )
        return;
      this.#depth.delete(connection);
      this.#tainted.delete(connection);
      this.#unrolled.delete(connection);
      this.#context.metadata?.release(connection);
      let failed = false;

      this.#endFrames(connection, 1, 'rolled back', frame);
      this.#sealed.set(connection, 'end');
      try {
        await this.#driver.rollbackTransaction(this.#controls(connection));
        this.#lift(connection);
      } catch {
        // As at the release: the error of the caller (or D24) is what is told; the dialect's driver discards or resets the connection.
        failed = true;
        this.#kill(connection);
      }

      if (failed) this.#warnLeftOpen(true);
      if (completed) throw new TransactionError(withCode('D24', UNCLOSED_LEVEL));

      return;
    }

    const open = this.#depth.get(connection);

    if (open === undefined || open <= base) return;
    this.#depth.set(connection, base);
    this.#healed(connection, base + 1);
    this.#endFrames(connection, base + 1, 'rolled back', frame);
    try {
      await connection.executeQuery(control(`rollback to savepoint ${savepoint(base)}`));
    } catch (error) {
      // What the abandoned level did may still be in the level below: that one must not commit.
      let levels = this.#unrolled.get(connection);

      if (!levels) this.#unrolled.set(connection, (levels = new Set()));
      levels.add(base);
      throw error;
    }

    await connection.executeQuery(control(`release savepoint ${savepoint(base)}`));
    this.#undone(connection);
    if (completed) throw new TransactionError(withCode('D24', UNCLOSED_LEVEL));
  }

  /**
   * @internal — runs an outermost ambient transaction. While isolated on a dialect with several connections (a test on
   * Postgres), concurrent transactions would share the pinned connection and interleave their savepoints — they take
   * turns instead. (On SQLite the connection lock already makes them.)
   */
  async exclusive<R>(transaction: () => Promise<R>): Promise<R> {
    if (!transactionOf(this) && leftTransactionOf(this) && (this.#single || this.#pinned)) {
      throw new TransactionError(
        `A transaction on "${this.#context.name}" cannot start inside outsideTransaction() while the transaction it stepped out of is open: ` +
          `the connection has a single physical connection (${this.#pinned ? "a test's isolated connection" : 'SQLite'}), which that transaction holds — ` +
          'this one would wait for it forever. Do it after the transaction instead (afterCommit() runs outside of it).',
      );
    }

    if (!this.#pinned || this.#single || transactionOf(this)) return transaction();
    if (this.#turns.busy && !this.#warnedOfTurns) {
      this.#warnedOfTurns = true;
      process.emitWarning(
        "Two requests' transactions took turns: under database: 'refresh' concurrent requests run one after another, so a missing lock still passes. " +
          "Test a lock with database: 'isolated' — docs/database-testing.md#testing-a-lock",
        { type: 'MarmeonDatabaseWarning', code: 'MARMEON_SERIAL_TRANSACTIONS' },
      );
    }

    await this.#turns.obtain();
    try {
      return await transaction();
    } finally {
      this.#turns.release();
    }
  }

  /** A connection of its own (locked on SQLite; the pinned one while isolated), with fresh schema metadata. */
  async #acquire(options?: Parameters<Driver['acquireConnection']>[0], checked = true): Promise<DatabaseConnection> {
    // After the shutdown the dialect's own error (no client, a closed file) would point at the configuration.
    if (this.#closed) throw this.#closedError();
    if (this.#single) await this.#obtainLock();
    let connection: DatabaseConnection;

    try {
      // A request that waited for the lock while the application shut down gets the shutdown's message, not the closed file's.
      if (this.#closed) throw this.#closedError();
      connection = this.#pinned ?? this.#serialOf(await this.#connecting(() => this.#driver.acquireConnection(options)));
      if (connection !== this.#pinned) this.#sealed.delete(connection);
      this.#setHolder(connection);
    } catch (error) {
      if (this.#single) this.#unlock();
      throw error;
    }

    if (!checked) return connection;
    try {
      // The pinned connection of an isolation is inside its transaction.
      await this.#context.metadata?.refresh(unlogged(connection), connection, connection === this.#pinned);
    } catch (error) {
      await this.#release(connection);
      throw error;
    }

    return connection;
  }

  /**
   * The connection a new ambient transaction begins on: inside another transaction of this connection, that one's
   * (the transaction becomes a savepoint); otherwise a connection of its own, held until the transaction releases it.
   */
  async #begin(frame: TransactionFrame, options?: Parameters<Driver['acquireConnection']>[0]): Promise<DatabaseConnection> {
    let outer = frame.parent;

    while (outer && outer.owner !== this) outer = outer.parent;
    if (outer) {
      frame.resource = outer.resource;
      this.#bases.set(frame, this.#depth.get(outer.resource as DatabaseConnection) ?? 0);

      return this.#join(frame, outer.resource as DatabaseConnection);
    }

    const connection = await this.#acquire(options);

    frame.resource = connection;
    this.#bases.set(frame, this.#depth.get(connection) ?? 0);
    this.#routed.set(frame, (this.#routed.get(frame) ?? 0) + 1);
    // Isolated on a dialect with several connections, everyone shares the pinned one without a lock: nothing to count.
    if (this.#single || connection !== this.#pinned) {
      this.#holders.set(connection, 1);
      this.#holderOf.set(connection, frame);
    }

    return connection;
  }

  /** The transaction's connection, for a query (or a savepoint) inside it. */
  async #join(frame: TransactionFrame, connection: DatabaseConnection): Promise<DatabaseConnection> {
    // Taken before the wait: the refresh can resume after the transaction released the connection, and this query's own release would be a second one.
    const holders = this.#holders.get(connection);

    if (holders !== undefined) this.#holders.set(connection, holders + 1);
    this.#routed.set(frame, (this.#routed.get(frame) ?? 0) + 1);
    try {
      await this.#context.metadata?.refresh(this.#loadView(unlogged(connection), frame), connection, true);
      // The wait can outlast the transaction (or a savepoint around it): work that began before the end and arrives after it is refused here.
      this.#refuseEnded(frame);
    } catch (error) {
      // Kysely never releases after a failed acquire.
      this.#routed.set(frame, (this.#routed.get(frame) ?? 1) - 1);
      if (holders !== undefined) await this.#release(connection);
      throw error;
    }

    return connection;
  }

  /**
   * Runs every following query on one connection, inside a transaction — until `rollback()` undoes
   * all of it. Transactions the code opens meanwhile become savepoints. The basis of per-test
   * isolation. Concurrent transactions (two requests at once) share the one connection.
   */
  async isolate(): Promise<{ rollback(): Promise<{ readonly ended: boolean }> }> {
    if (this.#pinned) throw new Error(`The database connection "${this.#context.name}" is already isolated.`);
    await this.init();
    const acquired = await this.#connecting(() => this.#driver.acquireConnection());
    // Not the cached one: this isolation's own object tells its late releases from those of whoever gets the client next.
    const connection = this.#serialOf(acquired, false);

    try {
      await this.#driver.beginTransaction(this.#beginControls(connection), {});
    } catch (error) {
      await this.#driver.releaseConnection(acquired);
      throw error;
    }

    this.#depth.set(connection, 1);
    this.#markLevel(connection, 1);
    this.#tainted.delete(connection);
    this.#unrolled.delete(connection);
    if (this.#checksOwnTransaction()) {
      try {
        await connection.executeQuery(control(`savepoint ${ISOLATION_SAVEPOINT}`));
      } catch (error) {
        // Not isolated yet: the connection goes back without the transaction it began.
        this.#depth.delete(connection);
        await this.#driver.rollbackTransaction(this.#controls(connection)).catch(() => undefined);
        await this.#driver.releaseConnection(acquired);
        throw error;
      }
    }

    this.#pinned = connection;
    this.#warnedOfTurns = false;

    return {
      rollback: async () => {
        if (this.#pinned !== connection) return { ended: this.#endedPinned.has(connection) };
        this.#pinned = undefined;
        this.#retired.add(connection);
        this.#depth.delete(connection);
        this.#tainted.delete(connection);
        this.#unrolled.delete(connection);
        this.#context.metadata?.release(connection);
        // The retired wrapper is discarded, never unsealed: what outlived the test is refused instead of running on a client the pool may have handed on.
        this.#sealed.set(connection, 'retired');
        // `ended`: the server ended the transaction before this rollback (MySQL: a schema change, commit or begin written as SQL, a deadlock
        // or lock timeout, or a statement that the probe found to have ended it; Postgres and SQLite: a commit or rollback written as SQL, which
        // `rollback to savepoint` of the isolation's own savepoint finds even when a new transaction began), so what the test wrote may be committed.
        let ended = false;
        let own = false;

        try {
          if (this.#checksOwnTransaction()) own = ended = await this.#ownEnded(connection);
          await this.#rollbackAfterCheck(
            this.#controls(connection, () => void (ended = true)),
            own,
          );
        } finally {
          await this.#driver.releaseConnection(acquired);
        }

        return { ended };
      },
    };
  }

  /**
   * The isolation level the outermost transaction of `held` asked for with its `begin`, or `undefined` when it asked for none or none is
   * open. A savepoint keeps the level of its outermost transaction. The server runs the level except under `isolate()` (the app's
   * outermost transaction is a savepoint there) and on SQLite (`begin immediate` ignores it). On an isolated connection, which concurrent
   * call chains share, only the handle (or the frame `frame` of the call chain) of the transaction that owns the app's outermost level is
   * answered: another chain's transaction begun without a level must not read it.
   */
  beganIsolation(held: DatabaseConnection, frame?: TransactionFrame): TransactionSettings['isolationLevel'] {
    const connection = this.#canonical(held);

    if (connection !== this.#pinned) return (this.#depth.get(connection) ?? 0) >= 1 ? this.#began.get(connection) : undefined;
    if ((this.#depth.get(connection) ?? 0) < 2) return undefined;
    const entry = this.#frameLevels.get(connection)?.get(2);

    if (entry === undefined) return undefined;
    const lease = this.#leases.get(entry as DatabaseConnection);
    const owner = lease
      ? this.#leaseLevels.get(entry as DatabaseConnection)?.includes(2)
        ? lease.frame
        : undefined
      : (entry as TransactionFrame);
    const own = lease && held === entry && this.#leaseLevels.get(held)?.includes(2);
    const from = frame ?? this.#leases.get(held)?.frame ?? this.#ownViews.get(held)?.frame;

    if (own) return this.#began.get(connection);
    // A frame's own level counts while it is still the frame's and the frame has not ended; a lease's by its level stack (`own`, above).
    const live = owner !== undefined && (lease !== undefined || (this.#levelOf.get(owner) === 2 && !this.#frameEnds.has(owner)));

    for (let current: TransactionFrame | undefined = from; live && current; current = current.parent)
      if (current === owner) return this.#began.get(connection);

    return undefined;
  }

  beginTransaction(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    return this.#tracked(connection, this.#begun(connection, settings));
  }

  /** Records `work`, a begin or an end on `connection`, until it has settled. */
  #tracked(held: DatabaseConnection, work: Promise<void>): Promise<void> {
    const connection = this.#canonical(held);
    let underWay = this.#underWay.get(connection);

    if (!underWay) this.#underWay.set(connection, (underWay = new Set()));
    const settled: Promise<void> = work.then(ignore, ignore).then(() => void underWay.delete(settled));

    underWay.add(settled);

    return work;
  }

  async #begun(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    // Kysely's own transaction on a lease: the lease is the transaction's from now on, and stays so until it is released.
    const lease = this.#leases.get(connection);

    // Shadowed today by the lease's refusing `executeQuery`; kept so a Kysely that calls this differently still fails closed.
    if (lease?.ended) throw new Error(withCode('D33', leaseEnded(this.#context.name)));
    if (lease) {
      lease.transaction = true;
      // Marked here too: whether the dialect's driver begins through the lease's executeQuery (SQLite does) is its own business.
      carryLease(connection);
    }

    const executor = connection;

    connection = this.#canonical(connection);
    const caller = anyTransactionOf(this);
    const chain = caller?.resource === connection ? caller : undefined;

    // Before anything is sent: a frame that began before the transaction around it ended must not open a level (or a real transaction) after it.
    if (chain) this.#refuseEnded(chain);
    const depth = this.#depth.get(connection) ?? 0;

    // A level of a transaction of the app opened beside a running unit, from outside its work, would interleave its savepoint with the unit's: its statements
    // would land in each other's levels. The frame's own begin, a lease that a frame handed out and a unit are subject to it (a begin whose savepoint is sent after
    // a unit opened is refused by the change counter below). Nothing is sent, nothing recorded.
    // A frame is subject to it only when its transaction can hold the unit: it owns a level below it. The outermost frame of another request (isolate() lets
    // them share the connection) holds none, and takes no part in the unit's transaction. Refusing it would fail tests of code that is right in production,
    // where each request has its own connection; the same goes for a `db.transaction()` that no frame handed out. They are documented (docs/database-testing.md#how-the-database-is-reset).
    const opener = chain?.open && !this.#levelOf.has(chain) ? chain : (lease?.frame ?? this.#hosts.get(executor));
    const running = depth > 0 && (opener !== undefined || this.#units.has(executor)) ? this.#runningUnit(connection) : undefined;

    if (
      running !== undefined &&
      (opener !== undefined ? this.#holdsLevelBelow(opener, connection, running.level) : this.#units.has(executor))
    ) {
      const inside = LEVEL_OWNER.getStore();

      if (inside?.driver !== this || inside.connection !== connection || inside.view !== running.view)
        throw new TransactionError(BESIDE_UNIT);
    }

    // Kysely's own transaction, started beside a nested transaction() that still runs: its savepoint would be set inside that one's, and the
    // nested one's rollback would take back a commit already reported. Nothing is sent, nothing recorded. Judged by the call chain; where that
    // holds no transaction of this connection (a handle kept and used in outsideTransaction() or elsewhere), by the frame the chain stepped out
    // of, not the one the handle was taken in: with neither, the begin is inside no frame and refused beside any nested one that runs.
    if (lease && (chain || lease.frame) && depth > 0)
      this.#refuseBesideTransaction(connection, BESIDE_NESTED, chain ?? leftTransactionOf(this) ?? null);

    // The same begin beside a running `db.transaction()` or open `db.startTransaction()` of the app's transaction, from outside its callback. A unit is
    // judged by `openLevel`, with its handle, before it begins.
    const ownBegin = !lease && chain?.open === true && !this.#levelOf.has(chain);

    if (lease && !this.#units.has(executor) && (chain || lease.frame) && depth > 0)
      this.#refuseBesideOwnTransaction(connection, BESIDE_DB_TRANSACTION, chain ?? lease.frame);
    else if (ownBegin && depth > 0) this.#refuseBesideOwnTransaction(connection, BESIDE_DB_TRANSACTION, chain);

    // Claimed before the first `await`: the wrapped `execute()` has not called the callback yet, so the innermost mark is this begin's own.
    // A frame's own begin claims the mark of its own `execute()` and records nothing: a lease begun by no wrapped `execute()` inside the frame
    // (a transaction of a Kysely copy that is not wrapped) must not find that mark unclaimed and take it for its callback.
    const mark = (lease && !this.#units.has(executor)) || ownBegin ? claimCallbackMark() : undefined;

    // A lease that begins again is a transaction of its own once more.
    if (lease) this.#leaseLost.delete(executor);
    const changes = this.#depth.changes(connection);

    // A transaction Postgres ended with its rollback answer is over, and a new one on the connection starts clean.
    if (depth === 0 && this.#ended.delete(connection)) this.#lift(connection);
    // Isolation level and access mode belong to the outermost transaction; a savepoint has neither.
    // SQLite upgrades a deferred transaction to a write lock at its first write — and fails at once with SQLITE_BUSY when another
    // connection (the worker, the scheduler) wrote in between. `begin immediate` takes the lock first and waits under the busy timeout.
    if (depth === 0 && this.#single && settings.accessMode !== 'read only')
      await executor.executeQuery(CompiledQuery.raw('begin immediate'));
    else if (depth === 0) await this.#driver.beginTransaction(this.#beginControls(executor), settings);
    else {
      const unit = this.#units.has(executor);
      const own = unit ? executor : !lease && chain?.open && !this.#levelOf.has(chain) ? chain : undefined;
      const pending = own
        ? (this.#opening.get(connection) ?? new Map<number, TransactionFrame | DatabaseConnection>())
        : undefined;

      if (own && pending) {
        // Another begin has its savepoint queued at this level: the later one would overwrite the earlier entry, and each would judge the other's statements.
        // Fail closed, whoever owns it: never overwrite a pending owner. Two frames are refused earlier, so only a pair that has a unit in it reaches this.
        const other = pending.get(depth + 1);

        if (other !== undefined)
          throw new TransactionError(this.#units.has(other as DatabaseConnection) ? BESIDE_UNIT : BESIDE_TRANSACTION);
        pending.set(depth + 1, own);
        this.#opening.set(connection, pending);
      }

      try {
        const begin = CompiledQuery.raw(`savepoint ${savepoint(depth)}`);

        if (unit) UNIT_BEGINS.set(begin, executor);
        await executor.executeQuery(begin);
        // The savepoint completed after the levels of the connection changed (any begin or end since it was read, even one that left the same depth):
        // nothing is recorded, and nothing is sent to undo it. The end that made it late was queued behind it, and every end discards the savepoints
        // set after its level; a `release` or `rollback to` by name could hit a savepoint of the same name that whoever owns the level since has set.
        if (chain) this.#refuseEnded(chain);
        if (this.#depth.changes(connection) !== changes) throw new TransactionError(CONCURRENT_LEVEL);
      } finally {
        if (own && pending?.get(depth + 1) === own) pending.delete(depth + 1);
      }
    }

    // Overwritten at every outermost begin, also with `undefined`: a pooled connection never carries a level into its next transaction.
    if (depth === (connection === this.#pinned ? 1 : 0)) {
      if (settings.isolationLevel === undefined) this.#began.delete(connection);
      else this.#began.set(connection, settings.isolationLevel);
    }

    this.#depth.set(connection, depth + 1);
    this.#markLevel(connection, depth + 1);
    this.#leftRunning.get(connection)?.delete(depth + 1);
    this.#ending.get(connection)?.delete(depth + 1);
    if (mark) {
      const opened = this.#levelIds.get(connection)!.get(depth + 1);

      mark.settled = () => {
        if (this.#levelIds.get(connection)?.get(depth + 1) !== opened) return;
        let ending = this.#ending.get(connection);

        if (!ending) this.#ending.set(connection, (ending = new Set()));
        ending.add(depth + 1);
        this.#recordRunning(connection, depth + 1);
      };
    }

    // A lease owns each level its begins open; a frame owns its first one only.
    const owner = lease ? executor : chain?.open && !this.#levelOf.has(chain) ? chain : undefined;

    if (owner) {
      let levels = this.#frameLevels.get(connection);

      if (!levels) this.#frameLevels.set(connection, (levels = new Map()));
      // Overwriting what an owner of an earlier run left on this level.
      levels.set(depth + 1, owner);
      // The lease of a db.connection() handle runs one transaction after the other: the commit of an earlier one says nothing about this one.
      this.#committed.delete(owner);
      this.#unowned.get(connection)?.delete(depth + 1);
      if (lease) {
        this.#leaseLevels.set(executor, [...(this.#leaseLevels.get(executor) ?? []), depth + 1]);

        let marks = this.#leaseMarks.get(executor);

        if (!marks) this.#leaseMarks.set(executor, (marks = new Map()));
        if (mark) marks.set(depth + 1, mark);
        else marks.delete(depth + 1);

        if (depth > 0 && !this.#units.has(executor)) {
          let holds = this.#holds.get(connection);

          if (!holds) this.#holds.set(connection, (holds = new Map()));
          // Overwriting a leftover of an earlier run at this depth: it was ended already, or its frame settled it.
          holds.set(depth + 1, openLevelHold());
        }
      } else {
        this.#levelOf.set(owner as TransactionFrame, depth + 1);

        // Only a frame inside a frame of this driver is held: under isolate() the app's outermost level is a savepoint, and the frame above
        // it has no frame around it (in production it has a connection of its own).
        let around = (owner as TransactionFrame).parent;

        while (around && around.owner !== this) around = around.parent;
        if (depth > 0 && around) {
          const holds = this.#holdsBelow(connection, depth + 1);

          if (holds.length > 0) holdInLevels(owner as TransactionFrame, holds);
        }
      }
    } else {
      let marks = this.#unowned.get(connection);

      if (!marks) this.#unowned.set(connection, (marks = new Set()));
      marks.add(depth + 1);
    }

    this.#tainted.get(connection)?.delete(depth + 1);
  }

  /**
   * The holds of the levels of a lease below `level` (innermost first) that no frame or unit separates from it. The rows of the levels
   * above a lease's level go with its rollback, whoever wrote them, so their work waits for it; a frame or unit level below holds
   * the work by its own means.
   */
  #holdsBelow(connection: DatabaseConnection, level: number): LevelHold[] {
    const found: LevelHold[] = [];
    const levels = this.#frameLevels.get(connection);

    for (let below = level - 1; below >= 1; below--) {
      if (this.#unowned.get(connection)?.has(below)) continue;
      const entry = levels?.get(below) as DatabaseConnection | undefined;

      if (
        entry === undefined ||
        !this.#leases.has(entry) ||
        !this.#leaseLevels.get(entry)?.includes(below) ||
        this.#units.has(entry)
      )
        break;
      const hold = this.#holds.get(connection)?.get(below);

      if (hold) found.push(hold);
    }

    return found;
  }

  /** The level of `connection` that was just opened is a new one: see {@link #levelIds}. */
  #markLevel(connection: DatabaseConnection, level: number): void {
    let ids = this.#levelIds.get(connection);

    if (!ids) this.#levelIds.set(connection, (ids = new Map()));
    ids.set(level, ++levelInstances);
  }

  /** The unit that runs in the highest open level of `connection` that a unit owns, if any: its lease and level. */
  #runningUnit(connection: DatabaseConnection): { view: DatabaseConnection; level: number } | undefined {
    const levels = this.#frameLevels.get(connection);

    for (let level = this.#depth.get(connection) ?? 0; level >= 1; level--) {
      const entry = levels?.get(level) as DatabaseConnection | undefined;

      if (entry !== undefined && this.#units.has(entry) && this.#leaseLevels.get(entry)?.includes(level))
        return { view: entry, level };
    }

    return undefined;
  }

  /** Whether `frame`, or a frame around it, owns a level of `connection` below `level`: the transaction it belongs to can hold what runs in `level`. */
  #holdsLevelBelow(frame: TransactionFrame, connection: DatabaseConnection, level: number): boolean {
    const levels = this.#frameLevels.get(connection);

    for (let below = 1; below < level; below++) {
      const entry = levels?.get(below);

      if (entry === undefined) continue;
      const lease = this.#leases.get(entry as DatabaseConnection);
      const owner = lease
        ? this.#leaseLevels.get(entry as DatabaseConnection)?.includes(below)
          ? lease.frame
          : undefined
        : (entry as TransactionFrame);

      for (let current: TransactionFrame | undefined = frame; owner && current; current = current.parent)
        if (current === owner) return true;
    }

    return false;
  }

  /**
   * @internal — opens a savepoint level for work on the transaction `held` belongs to, owned by a lease of its own: an end of the transaction
   * around it (or of a level below) never commits part of the work, it finds the level running and refuses (D24). Every check runs before the
   * first `await`, so the transaction cannot end between the caller's own state check and this one. It sends nothing for a transaction that
   * ended or is ending, and never a real `begin`.
   */
  async openLevel(held: DatabaseConnection): Promise<TransactionLevel> {
    this.#refuseLost(held);
    const connection = this.#canonical(held);

    if ((this.#depth.get(connection) ?? 0) === 0 || (this.#leases.has(held) && (this.#leaseLevels.get(held)?.length ?? 0) === 0))
      throw new TransactionError(LEVEL_AFTER_END);
    // The transaction of the app the unit's work belongs to: the frame of a lease (a `db.transaction()` handle), the ambient frame when the handle is
    // its connection, or the frame a handle of its own begin (`#ownViews`) names, also from a call chain outside it: `refuseSavepointOutside` refuses that below.
    const lease = this.#leases.get(held);
    const ambient = anyTransactionOf(this);
    // A lease inside a nested frame of its transaction (a `connections.transaction()` begun in the `db.transaction()`) belongs to that frame.
    const host = lease
      ? ambient?.resource === connection && isWithin(ambient, lease.frame)
        ? ambient
        : lease.frame
      : ambient?.resource === connection
        ? ambient
        : this.#ownViews.get(held)?.frame;

    this.#refuseBesideTransaction(connection);
    this.#refuseBesideOwnTransaction(connection, BESIDE_DB_TRANSACTION, host, held);

    // Before the level is sent or recorded: a refused level must not stay open as a unit.
    refuseSavepointOutside(host);
    const view = this.#lease(connection);

    if (view === connection)
      throw new Error('The connection of this transaction cannot be leased, so no level can be opened for work on it.');
    this.#units.add(view);
    if (host) this.#hosts.set(view, host);
    await this.beginTransaction(view, {});

    return {
      host,
      holds: this.#holdsBelow(connection, this.#leaseLevels.get(view)!.at(-1)!),
      run: async <R>(work: () => Promise<R>): Promise<R> => {
        let result: R;

        try {
          result = await LEVEL_OWNER.run({ driver: this, connection, view }, work);
        } catch (error) {
          await this.#endUnit(view, 'rollback').catch(ignore);
          throw error;
        }

        try {
          await this.#endUnit(view, 'commit');
        } catch (error) {
          await this.#endUnit(view, 'rollback').catch(ignore);
          throw error;
        }

        return result;
      },
    };
  }

  /** The highest level of `connection` that a `db.transaction()` or `db.startTransaction()` of Kysely's still runs (no unit), with its lease. */
  #runningOwnTransaction(connection: DatabaseConnection): { view: DatabaseConnection; level: number } | undefined {
    const levels = this.#frameLevels.get(connection);

    for (let level = this.#depth.get(connection) ?? 0; level >= 1; level--) {
      const entry = levels?.get(level) as DatabaseConnection | undefined;
      const lease = entry === undefined ? undefined : this.#leases.get(entry);

      if (entry !== undefined && lease && !this.#units.has(entry) && !lease.done && this.#leaseLevels.get(entry)?.includes(level))
        return { view: entry, level };
    }

    return undefined;
  }

  /** The outermost frame of this driver on `connection` that `frame` is, or sits inside. */
  #outermostFrame(frame: TransactionFrame | undefined, connection: DatabaseConnection): TransactionFrame | undefined {
    let outermost: TransactionFrame | undefined;

    for (let current = frame; current; current = current.parent)
      if (current.owner === this && current.resource === connection) outermost = current;

    return outermost;
  }

  /**
   * A level must not be opened beside a `db.transaction()` that still runs (or a `db.startTransaction()` that is still open) in the same transaction
   * of the app: its rollback would take back what the level reported committed. Passes: work through the running transaction's own handle (`handle`,
   * given where a handle is at hand); work inside the callback of that `db.transaction()` (its call chain carries the mark its begin recorded); work of
   * a unit above it; a running transaction or a caller that no frame of this driver on the connection holds (`opener` is the frame the caller runs in):
   * under isolate() a test's own frameless `db.transaction()` shares the pinned connection with the requests, and refusing across them would fail code
   * that is right in production, where each request has its own connection (docs/database-testing.md#how-the-database-is-reset). A running transaction with no
   * recorded mark (a `db.startTransaction()`, or a `TransactionBuilder` of another Kysely copy) is passed only through its own handle: fail closed.
   */
  #refuseBesideOwnTransaction(
    connection: DatabaseConnection,
    message: string,
    opener: TransactionFrame | undefined,
    handle?: DatabaseConnection,
  ): void {
    const running = this.#runningOwnTransaction(connection);

    if (running === undefined || (handle !== undefined && handle === running.view)) return;
    // Work of a unit that sits above the running transaction: the unit was judged when it opened, and what the work starts belongs to it.
    const unit = LEVEL_OWNER.getStore();

    if (
      unit?.driver === this &&
      unit.connection === connection &&
      (this.#leaseLevels.get(unit.view) ?? []).some((level) => level > running.level)
    )
      return;
    // A transaction or a caller that no frame of this driver holds is a test's own work under isolate().
    if (this.#outermostFrame(this.#leases.get(running.view)?.frame, connection) === undefined) return;
    if (this.#outermostFrame(opener, connection) === undefined) return;
    const mark = this.#leaseMarks.get(running.view)?.get(running.level);

    if (mark !== undefined && insideCallback(mark)) return;
    throw new TransactionError(message);
  }

  /**
   * Work must not start beside a nested transaction() that is still running on the connection and that the caller is not inside: the work would be
   * written in that transaction's savepoint and go with its rollback, while its promise had resolved. The outermost transaction is exempt: it owns the
   * transaction the work writes in anyway. `from` is the frame the caller runs in; `null` for none.
   */
  #refuseBesideTransaction(
    connection: DatabaseConnection,
    message = BESIDE_TRANSACTION,
    from: TransactionFrame | null | undefined = anyTransactionOf(this),
  ): void {
    const frame = this.#runningNested(connection, false);

    if (!frame) return;
    for (let current = from ?? undefined; current; current = current.parent) if (current === frame) return;
    throw new TransactionError(message);
  }

  /**
   * The nested transaction() whose level is the highest on the connection that a frame owns (levels of leases or of nobody are skipped), or `undefined`
   * when that frame has ended, is not recorded at that level, or has no frame of this connection around it. `pending` also counts a level whose `savepoint`
   * is queued but not yet recorded ({@link #opening}), or whose release is queued or failed, until its release succeeded or its own rollback ran ({@link #releasing}).
   */
  #runningNested(connection: DatabaseConnection, pending: boolean): TransactionFrame | undefined {
    const levels = this.#frameLevels.get(connection);
    const opening = pending ? this.#opening.get(connection) : undefined;
    const closing = pending ? this.#releasing.get(connection) : undefined;
    let top = Math.max(this.#depth.get(connection) ?? 0, ...(opening?.keys() ?? []), ...(closing?.keys() ?? []));
    const ownerOf = (level: number) => opening?.get(level) ?? closing?.get(level) ?? levels?.get(level);

    // Levels of a lease (a `db.transaction()`) or of nobody do not hide the frame below them: its rollback takes them along as well.
    // A lease has no call-chain identity here: `#refuseBesideOwnTransaction` judges it by the mark of its callback, so this frame check skips its levels.
    while (top > 0 && (ownerOf(top) === undefined || this.#leases.has(ownerOf(top) as DatabaseConnection))) top--;
    const owner = ownerOf(top);

    if (owner === undefined) return undefined;
    const frame = owner as TransactionFrame;
    const level = this.#levelOf.get(frame);

    // A level still being opened has no recorded level yet.
    const inFlight = opening?.get(top) === frame || closing?.get(top) === frame;

    if (!inFlight && level !== top) return undefined;
    if (!inFlight && this.#frameEnds.has(frame)) return undefined;
    for (let parent = frame.parent; parent; parent = parent.parent)
      if (parent.owner === this && parent.resource === connection) return frame;

    return undefined;
  }

  /**
   * Whether a statement of a transaction's call chain queues beside a running level it is not part of: a nested transaction() it is not inside, or a unit
   * ({@link openLevel}: a write that runs in a savepoint of its own) that it is not the work of. It runs inside that level's savepoint (the connection's queue
   * fixes where), and the level's rollback takes it back after it reported success. Asked when the statement queues, not when it is admitted, and counts a
   * level from its queued `savepoint` until its release succeeded or its own rollback ran. Only statements of a transaction's own call chain are judged; the driver's ends are not (they have their own checks),
   * and the begin of a unit is not judged by the unit it opens. A statement queued while a nested `savepoint` is queued and then fails, or whose begin is refused with CONCURRENT_LEVEL, is refused
   * although it would have run in the outer level: both sides raced a level that was not awaited.
   */
  #besideLevel(connection: DatabaseConnection, query: CompiledQuery): Error | undefined {
    if (ENDS.has(query)) return undefined;
    const from = this.#statementFrame(connection, query);

    if (!from) return undefined;
    const unit = this.#queuedUnit(connection);

    if (unit && unit.view !== UNIT_BEGINS.get(query) && this.#holdsLevelBelow(from, connection, unit.level)) {
      const inside = LEVEL_OWNER.getStore();

      if (inside?.driver !== this || inside.connection !== connection || inside.view !== unit.view)
        return new TransactionError(BESIDE_STATEMENT);
    }

    const running = this.#runningNested(connection, true);

    if (!running) return undefined;
    for (let current: TransactionFrame | undefined = from; current; current = current.parent)
      if (current === running) return undefined;

    return new TransactionError(BESIDE_STATEMENT);
  }

  /**
   * A statement sent through a transaction handle of Kysely's own (a lease that holds a level), beside a unit that runs above the lease's level and that the
   * statement is not the work of: judged by the handle, since a `db.transaction()` opened outside `connections.transaction()` has no frame. A statement through
   * the unit's own lease, an end of the driver, and a handle that holds no level (a plain query) pass.
   */
  #besideHandle(connection: DatabaseConnection, query: CompiledQuery, view: DatabaseConnection): Error | undefined {
    if (ENDS.has(query)) return undefined;
    const levels = this.#leaseLevels.get(view);

    if (!levels?.length || !this.#leases.has(view)) return undefined;
    const unit = this.#queuedUnit(connection);

    if (!unit || unit.view === view || unit.view === UNIT_BEGINS.get(query) || !levels.some((level) => level < unit.level))
      return undefined;
    const inside = LEVEL_OWNER.getStore();

    return inside?.driver !== this || inside.connection !== connection || inside.view !== unit.view
      ? new TransactionError(BESIDE_STATEMENT)
      : undefined;
  }

  /**
   * The unit whose level is the highest: one whose `savepoint` is queued but not yet recorded ({@link #opening}), or whose release is queued or failed, until its
   * release succeeded or its own rollback ran ({@link #releasing}), else {@link #runningUnit}.
   */
  #queuedUnit(connection: DatabaseConnection): { view: DatabaseConnection; level: number } | undefined {
    let pending: { view: DatabaseConnection; level: number } | undefined;

    for (const [level, entry] of [...(this.#opening.get(connection) ?? []), ...(this.#releasing.get(connection) ?? [])])
      if (this.#units.has(entry as DatabaseConnection) && (!pending || level > pending.level))
        pending = { view: entry as DatabaseConnection, level };

    return pending ?? this.#runningUnit(connection);
  }

  /**
   * Ends the level of a lease {@link openLevel} made. A level that is gone (the transaction ended, or another end took it) is never ended
   * again: a commit throws D24, a rollback only forgets the loss. This keeps the end away from the branch of `rollbackTransaction` that
   * belongs to the outermost transaction's own rollback.
   */
  async #endUnit(view: DatabaseConnection, kind: 'commit' | 'rollback'): Promise<void> {
    const connection = this.#canonical(view);
    // No level is open any more (a test's isolation rolled back): its end has nothing to take, and `#endLevel` has no depth to judge by.
    const gone = this.#depth.get(connection) === undefined || this.#endLevel(connection, view).gone;

    if (!gone && kind === 'rollback') this.#noteRolledBack(connection, view);

    if (!gone) return kind === 'commit' ? this.commitTransaction(view) : this.rollbackTransaction(view);
    if (kind === 'commit') throw new TransactionError(withCode('D24', LEVEL_TAKEN));
    this.#forgetLost(view);
  }

  /** Tells the ends under way of the levels below the unit of `view` that it rolls back. */
  #noteRolledBack(connection: DatabaseConnection, view: DatabaseConnection): void {
    const level = this.#leaseLevels.get(view)!.at(-1)!;

    unitRolledBack(connection, level);
    for (const below of this.#ending.get(connection) ?? []) if (below < level) this.#noteLeft(connection, below, view);
  }

  /** Adds `owner` to what was running at the end of `level` ({@link #leftRunning}). */
  #noteLeft(connection: DatabaseConnection, level: number, owner: TransactionFrame | DatabaseConnection): void {
    let levels = this.#leftRunning.get(connection);
    let running = levels?.get(level);

    if (!levels) this.#leftRunning.set(connection, (levels = new Map()));
    if (!running) levels.set(level, (running = new Set()));
    running.add(owner);
  }

  /** A lease's own rollback, for a level that was ended for it already: it no longer counts as lost. */
  #forgetLost(executor: DatabaseConnection): void {
    const lost = this.#leaseLost.get(executor) ?? 0;

    if (lost > 1) this.#leaseLost.set(executor, lost - 1);
    else if (lost === 1) this.#leaseLost.delete(executor);
  }

  /**
   * On Postgres a level in which a statement failed is aborted, whether or not the code caught the error: a `commit` would answer
   * with a rollback and `release savepoint` would fail or, worse, leave the transaction around it running in a state nobody
   * decided on. Such a level sends nothing and throws instead (D24); Kysely then rolls exactly this level back.
   * A statement that failed after the callback returned is met at the `release` of a savepoint (D24, Kysely rolls that level back) or
   * at the commit of the outermost transaction, which Postgres answers with a rollback: both throw D24. The outermost transaction's depth is
   * cleared here, a savepoint's is left for Kysely's rollback.
   * A commit ends the level of its own owner (its frame, or the lease of Kysely's own transaction). With a frame or lease still running above that
   * level, or one that ran when the level's callback settled and has ended since without committing, or a unit that ran or waited its turn when the
   * end began and has rolled back since, it sends nothing and throws D24 (Kysely rolls back); when another end took its level already it sends nothing either: D24, or
   * `TransactionFinishedError` for a frame. With only levels above it that nobody runs any more (a Kysely transaction left open), it ends the top
   * one; `closed()` or the release then rolls back and throws D24.
   */
  commitTransaction(connection: DatabaseConnection): Promise<void> {
    return this.#tracked(connection, this.#commit(connection));
  }

  async #commit(connection: DatabaseConnection): Promise<void> {
    const executor = connection;

    connection = this.#canonical(connection);
    const { frame, owner, own, gone } = this.#endLevel(connection, executor);

    if (gone) {
      if (frame && this.#overtaken.has(frame)) this.#refuseEnded(frame);
      throw new TransactionError(withCode('D24', LEVEL_TAKEN));
    }

    const level = this.#depth.get(connection);

    const running = level !== undefined && own !== undefined ? this.#runningAbove(connection, own, level, owner) : undefined;

    if (running !== undefined) {
      const unit = this.#units.has(running as DatabaseConnection);

      // The rollback that follows undoes what the work wrote: the work must not report success when it is done between this refusal and that rollback.
      if (unit) this.#leaseLost.set(running as DatabaseConnection, (this.#leaseLost.get(running as DatabaseConnection) ?? 0) + 1);
      throw new TransactionError(withCode('D24', unit ? OPEN_UNIT : OPEN_NESTED));
    }

    // Running when the callback settled, ended since and not by its own commit: what it was to write is missing from this transaction.
    for (const left of level !== undefined ? (this.#leftRunning.get(connection)?.get(level) ?? []) : [])
      if (!this.#committed.has(left))
        throw new TransactionError(withCode('D24', this.#units.has(left as DatabaseConnection) ? OPEN_UNIT : OPEN_NESTED));

    // The same for the commit() of a db.startTransaction(), which has no callback: what was running when it was called.
    const commit = this.#units.has(executor) ? undefined : controlledCommit();

    if (level !== undefined && commit?.lost.some((unit) => unit.connection === connection && unit.level > level))
      throw new TransactionError(withCode('D24', OPEN_UNIT));

    // Before the abort of Postgres: a failed `rollback to` aborts the level there too, and the failure to roll back is the cause.
    if (level !== undefined && this.#unrolled.get(connection)?.has(level))
      throw new TransactionError(withCode('D24', UNROLLED_LEVEL));
    if (level !== undefined && this.#tainted.get(connection)?.has(level))
      throw new TransactionError(withCode('D24', ABORTED_TRANSACTION));
    const unownedLevel = level !== undefined && (this.#unowned.get(connection)?.has(level) ?? false);
    const depth = this.#leave(connection, 'committed', level, owner);

    if (depth === 0) {
      try {
        await this.#driver.commitTransaction(this.#controls(executor));
        this.#lift(connection);
      } catch (error) {
        // Postgres answered the commit with a rollback: the transaction is over. Kysely's own error never leaves here: it makes Kysely skip the
        // rollback of any transaction whose callback it escapes from, which would leave the transaction of the other connection open. D24 is an ordinary
        // failure, and the rollback it brings is answered without sending anything.
        if (isAbortedTransactionError(error)) {
          this.#ended.add(connection);
          // What Postgres did was a rollback: late work is told so. The seal stays until Kysely's rollback, which sends nothing, lifts it.
          this.#endFrames(connection, 1, 'rolled back', owner);
          throw new TransactionError(withCode('D24', LATE_FAILURE), { cause: error });
        }

        // The commit itself failed (a deferred constraint, a serialization failure): Kysely rolls back next, with the original error kept.
        this.#depth.set(connection, 1);
        this.#reopened(executor, 1);
        throw error;
      } finally {
        this.#context.metadata?.release(connection);
      }

      return;
    }

    // A failing `release` taints the level below, which it did not abort before: only a level that was tainted already stays so.
    const outerTainted = this.#tainted.get(connection)?.has(depth) ?? false;
    const marks = this.#marks;
    // The hold of a lease's own level: its work goes on when the release succeeded.
    const hold =
      this.#leases.has(executor) && !this.#units.has(executor) ? this.#holds.get(connection)?.get(depth + 1) : undefined;

    if (owner !== undefined && level !== undefined) {
      let closing = this.#releasing.get(connection);

      if (!closing) this.#releasing.set(connection, (closing = new Map()));
      closing.set(level, owner);
    }

    try {
      await executor.executeQuery(control(`release savepoint ${savepoint(depth)}`));
      if (owner !== undefined) this.#committed.add(owner);
      if (hold) {
        if (this.#holds.get(connection)?.get(depth + 1) === hold) this.#holds.get(connection)!.delete(depth + 1);
        endLevelHold(hold, 'committed');
      }

      if (owner !== undefined && level !== undefined && this.#releasing.get(connection)?.get(level) === owner)
        this.#releasing.get(connection)!.delete(level);
    } catch (error) {
      // Kysely rolls this level back next.
      if (this.#depth.get(connection) === depth) {
        this.#depth.set(connection, depth + 1);
        this.#reopened(executor, depth + 1);
        if (unownedLevel) this.#unowned.get(connection)?.add(depth + 1);
      }

      if (!outerTainted) this.#tainted.get(connection)?.delete(depth);
      // 25P02: a statement started inside this level failed after the check above, and the `release` met the aborted transaction.
      if (isServerError(error) && (error as { code?: string }).code === '25P02')
        throw new TransactionError(withCode('D24', LATE_FAILURE), { cause: error });
      throw error;
    } finally {
      this.#unmark(connection, marks);
    }
  }

  rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    return this.#tracked(connection, this.#rollback(connection));
  }

  async #rollback(connection: DatabaseConnection): Promise<void> {
    const executor = connection;

    connection = this.#canonical(connection);
    if (this.#ended.delete(connection)) {
      // The end that succeeded by sending nothing: the aborted commit was a rollback.
      this.#endFrames(connection, 1, 'rolled back', this.#leases.has(executor) ? executor : undefined);
      this.#lift(connection);

      return;
    }

    const { owner, own, gone } = this.#endLevel(connection, executor);

    // Its level was ended for it already.
    if (gone) {
      this.#forgetLost(executor);

      return;
    }

    const depth = this.#leave(connection, 'rolled back', own, owner);
    const marks = this.#marks;

    this.#unrollHealed(connection, depth + 1);

    if (depth === 0) {
      this.#tainted.delete(connection);
      this.#unrolled.delete(connection);
      try {
        await this.#driver.rollbackTransaction(this.#controls(executor));
        this.#lift(connection);
      } catch (error) {
        this.#kill(connection);
        throw error;
      } finally {
        this.#context.metadata?.release(connection);
      }
    } else {
      try {
        await executor.executeQuery(control(`rollback to savepoint ${savepoint(depth)}`));
      } catch (error) {
        // The level is ended already, and what it did may still be in the level below: that one must not commit.
        let levels = this.#unrolled.get(connection);

        if (!levels) this.#unrolled.set(connection, (levels = new Set()));
        levels.add(depth);
        throw error;
      } finally {
        this.#unmark(connection, marks);
      }

      this.#healed(connection, depth + 1);
      this.#undone(connection);
    }
  }

  async savepoint(...args: Parameters<NonNullable<Driver['savepoint']>>): Promise<void> {
    if (String(args[1]).toLowerCase() === ISOLATION_SAVEPOINT)
      throw new TransactionError(
        `The savepoint name "${ISOLATION_SAVEPOINT}" is the one the test isolation keeps for itself; choose another name.`,
      );
    this.#refuseEnded_(args[0]);
    this.#refuseLost(args[0]);
    this.#refuseSavepointBeside(args[0]);
    args[0] = this.#canonical(args[0]);

    return this.#driver.savepoint!(...args);
  }

  async rollbackToSavepoint(...args: Parameters<NonNullable<Driver['rollbackToSavepoint']>>): Promise<void> {
    this.#refuseEnded_(args[0]);
    this.#refuseLost(args[0]);
    this.#refuseSavepointBeside(args[0]);
    args[0] = this.#canonical(args[0]);
    await this.#driver.rollbackToSavepoint!(...args);
    this.#undone(args[0]);
  }

  releaseSavepoint(...args: Parameters<NonNullable<Driver['releaseSavepoint']>>): Promise<void> {
    this.#refuseEnded_(args[0]);
    this.#refuseLost(args[0]);
    this.#refuseSavepointBeside(args[0]);
    args[0] = this.#canonical(args[0]);

    return this.#driver.releaseSavepoint!(...args);
  }

  /**
   * A savepoint of Kysely's `ControlledTransaction` is one the driver does not track: set, released or rolled back to beside a running unit or a
   * running nested transaction() that the call is not part of, it would land in that level or take its statements along. It gets the rules of a
   * level the driver opens (see `beginTransaction` and {@link openLevel}), before anything is sent: refused beside a unit, from outside its work,
   * when the handle's transaction holds the unit (the outermost transaction of another request, which isolate() lets share the connection, holds
   * none); refused beside a nested transaction() that the call chain is not inside. Savepoints written as SQL are not seen.
   */
  #refuseSavepointBeside(executor: DatabaseConnection): void {
    const connection = this.#canonical(executor);
    const running = this.#runningUnit(connection);

    if (running !== undefined) {
      const lease = this.#leases.get(executor);
      const holds =
        lease === undefined ||
        (this.#leaseLevels.get(executor) ?? []).some((level) => level < running.level) ||
        (lease.frame !== undefined && this.#holdsLevelBelow(lease.frame, connection, running.level));
      const inside = LEVEL_OWNER.getStore();

      if (holds && (inside?.driver !== this || inside.connection !== connection || inside.view !== running.view))
        throw new TransactionError(SAVEPOINT_BESIDE);
    }

    this.#refuseBesideTransaction(connection, SAVEPOINT_BESIDE);
    const lease = this.#leases.get(executor);

    this.#refuseBesideOwnTransaction(
      connection,
      SAVEPOINT_BESIDE,
      lease ? lease.frame : this.#ownViews.get(executor)?.frame,
      executor,
    );
  }

  /**
   * Closes the driver's pool, once, and only when it was initialised: a driver that never was has no pool to close, and from now on
   * `init()` refuses, so a late first query cannot open one. Kysely calls it when its own `destroy()` runs, and `Connections.destroy()`
   * calls it for every connection, since the migrator's, the inspection's and the infrastructure's Kysely instances and `isolate()`
   * initialise the driver without the app's `db`.
   */
  destroy(options?: Parameters<Driver['destroy']>[0]): Promise<void> {
    this.#closed = true;
    this.#closing ??= this.#close(options).catch((error: unknown) => {
      this.#closing = undefined;
      throw error;
    });

    return this.#closing;
  }

  #closed = false;
  /** Isolated connections that were closed after the server had ended their transaction, or when the close could not tell: their `rollback()` still reports ended. */
  readonly #endedPinned = new WeakSet<DatabaseConnection>();

  #closedError(): Error {
    return new Error(`The database connections are closed (the application shut down); cannot use "${this.#context.name}".`);
  }

  #closing: Promise<void> | undefined;

  async #close(options?: Parameters<Driver['destroy']>[0]): Promise<void> {
    if (this.#init === undefined) return;
    await this.#init.catch(() => undefined);
    // Closed while isolated (a test that closes its connections itself): its transaction is undone now, before the connection
    // goes — the isolation's rollback() finds nothing left to do instead of failing on a closed database.
    const pinned = this.#pinned;

    if (pinned) {
      this.#pinned = undefined;
      this.#depth.delete(pinned);
      this.#tainted.delete(pinned);
      this.#unrolled.delete(pinned);
      this.#context.metadata?.release(pinned);
      this.#sealed.set(pinned, 'closed');
      // Marked first: a rollback() that comes while this one runs, or one the session refuses, still finds it. Cleared only after a check that
      // found the transaction open and a rollback that went through without a report.
      this.#endedPinned.add(pinned);
      let reported = false;
      let own = false;

      try {
        if (this.#checksOwnTransaction()) own = await this.#ownEnded(pinned);
        await this.#rollbackAfterCheck(
          this.#controls(pinned, () => void (reported = true)),
          own,
        );
        if (!own && !reported) this.#endedPinned.delete(pinned);
      } finally {
        await this.#driver.releaseConnection(pinned);
      }
    }

    return this.#driver.destroy(options);
  }

  /** Postgres and SQLite check by the isolation's own savepoint; MySQL drops savepoints at an implicit commit, and has its own probe. */
  #checksOwnTransaction(): boolean {
    return this.#context.driver === 'pgsql' || this.#context.driver === 'sqlite';
  }

  /**
   * Whether the isolation's transaction ended before now: `rollback to savepoint` of the savepoint `isolate()` made succeeds only in that transaction, an aborted one
   * included. Any error (no transaction, a new one without the savepoint, anything else) counts as ended: the caller empties the database.
   */
  async #ownEnded(connection: DatabaseConnection): Promise<boolean> {
    try {
      await connection.executeQuery(control(`rollback to savepoint ${ISOLATION_SAVEPOINT}`));

      return false;
    } catch {
      return true;
    }
  }

  /** The final rollback. After a check that found the transaction ended, SQLite's own state says whether one is open: none, and its rollback would only refuse. */
  async #rollbackAfterCheck(connection: DatabaseConnection, ended: boolean): Promise<void> {
    if (ended && this.#transactionOpen?.() === false) return;
    await this.#driver.rollbackTransaction(connection);
  }

  /**
   * Whose end this is, and which level it takes. A commit or rollback of Kysely's own transaction comes on its lease and ends the last level that
   * lease opened; one on the handle of a frame ends the level of the innermost frame of this driver in the call chain on this connection. `gone`: its level
   * was ended by another end already. Any other handle (the migrator's, an isolation's) takes the top level.
   */
  #endLevel(
    connection: DatabaseConnection,
    handle: DatabaseConnection,
  ): {
    frame: TransactionFrame | undefined;
    owner: TransactionFrame | DatabaseConnection | undefined;
    own: number | undefined;
    gone: boolean;
  } {
    const top = this.#depth.get(connection);

    if (this.#leases.has(handle)) {
      if ((this.#leaseLost.get(handle) ?? 0) > 0) return { frame: undefined, owner: handle, own: undefined, gone: true };
      const own = this.#leaseLevels.get(handle)?.at(-1);

      if (own === undefined)
        throw new Error('No transaction is open on this connection — a commit or rollback without its begin.');

      return { frame: undefined, owner: handle, own, gone: top !== undefined && own > top };
    }

    const caller = anyTransactionOf(this);

    if (caller?.resource === connection && this.#levelOf.has(caller)) {
      // A level begun on the connection itself inside the frame, with no owner (the migrator's transaction under isolate()): its end takes it, not the frame's.
      if (top !== undefined && this.#unowned.get(connection)?.has(top))
        return { frame: undefined, owner: undefined, own: top, gone: false };
      const own = this.#levelOf.get(caller)!;

      return { frame: caller, owner: caller, own, gone: this.#overtaken.has(caller) || (top !== undefined && own > top) };
    }

    return { frame: undefined, owner: undefined, own: top, gone: false };
  }

  /** The frame or lease other than `owner` that is still running and owns a level in `(own, top]`, if any: an end of `owner` must not take its level. */
  #runningAbove(
    connection: DatabaseConnection,
    own: number,
    top: number,
    owner: TransactionFrame | DatabaseConnection | undefined,
  ): TransactionFrame | DatabaseConnection | undefined {
    const levels = this.#frameLevels.get(connection);

    for (let level = own + 1; level <= top; level++) {
      const entry = levels?.get(level);

      if (entry === undefined || entry === owner) continue;
      if (this.#leases.has(entry as DatabaseConnection)) {
        if (
          this.#leaseLevels.get(entry as DatabaseConnection)?.includes(level) &&
          !this.#leases.get(entry as DatabaseConnection)!.done
        )
          return entry;
      } else if (this.#levelOf.get(entry as TransactionFrame) === level && !this.#frameEnds.has(entry as TransactionFrame))
        return entry;
    }

    return undefined;
  }

  /** Records who runs above `level` of `connection`, a level whose callback has just settled (see {@link #leftRunning}). */
  #recordRunning(connection: DatabaseConnection, level: number): void {
    const top = this.#depth.get(connection) ?? 0;

    for (let above = level + 1; above <= top; above++) {
      const owner = this.#frameLevels.get(connection)?.get(above);
      // A level of nobody, or what an earlier run left on this level, has no one to wait for.
      const found = owner && this.#runningAbove(connection, above - 1, above, undefined);

      if (found) this.#noteLeft(connection, level, found);
    }

    // The savepoint of a unit that is queued but not recorded yet: its write is missing when it is refused. That of a nested transaction() does not
    // count: it throws to its caller and keeps nothing, and the commit stands.
    for (const [above, owner] of this.#opening.get(connection) ?? [])
      if (above > level && this.#units.has(owner as DatabaseConnection)) this.#noteLeft(connection, level, owner);

    // A release that is queued may still fail.
    for (const [above, owner] of this.#releasing.get(connection) ?? [])
      if (above > level) this.#noteLeft(connection, level, owner);
  }

  /** A failed end left its level open for Kysely's rollback: a lease takes it back. */
  #reopened(handle: DatabaseConnection, level: number): void {
    if (this.#leases.has(handle)) this.#leaseLevels.set(handle, [...(this.#leaseLevels.get(handle) ?? []), level]);
  }

  /** Ends `level` (default: the top one) and every level above it, and returns the level that remains (0 = the real transaction ends now). */
  /** Lifts the marks of one end, and only those: another end's marks stay until its own statement has been sent. */
  #unmark(connection: DatabaseConnection, units: readonly DatabaseConnection[]): void {
    const pending = this.#pendingUnits.get(connection);

    for (const unit of units) pending?.delete(unit);
  }

  #leave(
    connection: DatabaseConnection,
    outcome: 'committed' | 'rolled back' = 'committed',
    level?: number,
    ending?: TransactionFrame | DatabaseConnection,
  ): number {
    const top = this.#depth.get(connection);

    if (top === undefined) throw new Error('No transaction is open on this connection — a commit or rollback without its begin.');
    const open = level ?? top;

    // Synchronously, before the end statement is queued: a statement sent after this can never take its turn ahead of it.
    this.#marks = [];
    this.#endFrames(connection, open, outcome, ending);
    const depth = open - 1;

    if (depth === 0) {
      this.#sealed.set(connection, 'end');
      this.#releasing.delete(connection);
    }

    if (depth === (connection === this.#pinned ? 1 : 0)) this.#began.delete(connection);
    if (depth === 0) this.#depth.delete(connection);
    else this.#depth.set(connection, depth);

    return depth;
  }

  /** The outermost end succeeded: the connection takes statements again. */
  #lift(connection: DatabaseConnection): void {
    if (this.#sealed.get(connection) === 'end') this.#sealed.delete(connection);
  }

  /**
   * An outermost rollback failed: this wrapper never takes a statement again, and the raw connection gets a fresh wrapper at its next hand-out, so a handle
   * Kysely left active cannot reach a connection that is handed to someone else.
   */
  #kill(connection: DatabaseConnection): void {
    if (connection === this.#pinned) return;
    this.#sealed.set(connection, 'failed');
    const raw = this.#raw.get(connection);

    if (raw && this.#serial.get(raw) === connection) this.#serial.delete(raw);
  }

  /**
   * The levels from `open` up on `connection` are over. Their frames are marked ended (work of theirs that arrives from now on is refused), and a
   * frame or lease other than `ending` loses its level: a frame is overtaken, a lease refuses its statements until its own rollback.
   */
  #endFrames(
    connection: DatabaseConnection,
    open: number,
    outcome: 'committed' | 'rolled back',
    ending: TransactionFrame | DatabaseConnection | undefined = anyTransactionOf(this),
  ): void {
    for (const level of this.#unowned.get(connection) ?? []) if (level >= open) this.#unowned.get(connection)!.delete(level);
    // Every end of a level at or above `open` also ends the release that was still in flight for it.
    for (const level of this.#releasing.get(connection)?.keys() ?? [])
      if (level >= open) this.#releasing.get(connection)!.delete(level);
    for (const [level, entry] of this.#frameLevels.get(connection) ?? []) {
      if (level < open) continue;
      if (this.#leases.has(entry as DatabaseConnection)) {
        const stack = this.#leaseLevels.get(entry as DatabaseConnection) ?? [];
        const at = stack.indexOf(level);

        if (at < 0) continue;
        stack.splice(at, 1);

        // The level ended before its end statement is queued: an end that took it, or a rollback, is a rollback for the work it holds.
        // Synchronous, and it runs no app code.
        if (!this.#units.has(entry as DatabaseConnection) && (outcome === 'rolled back' || entry !== ending)) {
          const hold = this.#holds.get(connection)?.get(level);

          if (hold) {
            this.#holds.get(connection)!.delete(level);
            endLevelHold(hold, 'rolled back');
          }
        }

        if (entry !== ending) {
          this.#leaseLost.set(entry as DatabaseConnection, (this.#leaseLost.get(entry as DatabaseConnection) ?? 0) + 1);
          // The refusal covers the window in which a statement of the unit could still land in the transaction that contained it: the outermost
          // transaction of the app, and only while it goes on. When it ends itself, its seal and the state of Kysely's handle cover that window.
          const outermost = (connection === this.#pinned ? 1 : 0) + 1;

          if (this.#units.has(entry as DatabaseConnection) && open - 1 >= outermost)
            this.#leases.get(entry as DatabaseConnection)!.taken = {
              level: outermost,
              id: this.#levelIds.get(connection)?.get(outermost),
            };
          // The outermost transaction itself ends: the seal does not cover the microticks between its end and the state Kysely's handle takes, and a statement of the
          // unit in them would run without a transaction. Under isolate() the end is a `rollback to savepoint` or a `release` that lifts no seal at all, and
          // the statement would land in the test's transaction. The mark goes when the end has been sent (isolate()) or the connection is released.
          else if (this.#units.has(entry as DatabaseConnection)) {
            let pending = this.#pendingUnits.get(connection);

            if (!pending) this.#pendingUnits.set(connection, (pending = new Set()));
            pending.add(entry as DatabaseConnection);
            if (connection === this.#pinned) this.#marks.push(entry as DatabaseConnection);
          }
        }

        continue;
      }

      const frame = entry as TransactionFrame;

      // A frame still running whose level this end takes: its own end finds nothing left to do.
      if (frame !== ending && !this.#frameEnds.has(frame)) this.#overtaken.add(frame);
      this.#frameEnds.set(frame, outcome);
    }
  }

  /** The levels from `from` on are over or rolled back: a failed rollback inside them no longer matters. */
  #unrollHealed(connection: DatabaseConnection, from: number): void {
    const levels = this.#unrolled.get(connection);

    if (!levels) return;
    for (const level of levels) if (level >= from) levels.delete(level);
  }

  /** `rollback to savepoint` brought the transaction back from level `from` on: nothing in those levels is aborted any more. */
  #healed(connection: DatabaseConnection, from: number): void {
    this.#unrollHealed(connection, from);
    const levels = this.#tainted.get(connection);

    if (!levels) return;
    for (const level of levels) if (level >= from) levels.delete(level);
  }

  /** `isolated`: the wrapper of an isolation's pinned connection (never cached); it stays so after the isolation has rolled back. */
  #serialOf(connection: DatabaseConnection, cached = true): DatabaseConnection {
    const isolated = !cached;
    let serial = cached ? this.#serial.get(connection) : undefined;

    if (!serial) {
      const { metadata, deferred, results } = this.#context;
      const hooks: SerialHooks = { name: this.#context.name, ...(this.#context.skip ? { skip: this.#context.skip } : {}) };
      // A migration's transaction sees the schema as its plan has changed it so far (`SchemaMetadata.during`); everyone else the published one.
      const seen = <T>(work: () => T): T => (metadata ? metadata.as(serial!, work) : work());

      if (results) hooks.result = (query, result) => seen(() => results.convert(query, result));
      if (deferred) {
        hooks.anew = (query) => deferred.anew?.(query);
        hooks.deferred = (query) => deferred.deferred(query);
        hooks.resolve = async (query, own) => {
          // The statement's own transaction decides what the load may send: nothing once that transaction (or one around it) ended.
          const frame = this.#statementFrame(serial!, query);

          await metadata?.settle(frame ? this.#loadView(own, frame) : own, serial!, {
            limit: SCHEMA_CHANGE_WAIT_MS,
            name: this.#context.name,
            // A transaction of Kysely's own has no frame: its open level tells.
            inTransaction: frame !== undefined || (this.#depth.get(serial!) ?? 0) > 0,
          });

          return seen(() => deferred.resolve(query));
        };
      }

      // The schema of a managed connection is the migrations', not the catalog's: a statement that changes the catalog changes nothing there.
      if (metadata && !metadata.managed) hooks.ran = (query) => this.#ran(serial!, query, metadata);
      if (this.#context.driver === 'mysql') hooks.refuse = (query) => this.#refuse(serial!, query);
      if (this.#context.driver === 'mysql') {
        // Before the error goes on, so before Kysely's rollback to the savepoint around it: a deadlock on the pinned connection rolled back the isolation itself, and one that arrives after the isolation was cleared still did.
        hooks.failed = (error) => {
          if (isolated) markEndedIsolation(error);
          if (metadata) noteMysqlDuplicate(error, metadata);
        };
      }

      if (!this.#detached) {
        hooks.admit = (query) => this.#admit(serial!, query);
        hooks.queued = (query) => this.#besideLevel(serial!, query);
        hooks.queuedBy = (query, view) => this.#besideHandle(serial!, query, view);
      }

      if (this.#context.driver === 'pgsql') {
        hooks.failed = (error) => this.#failed(serial!, error);
        hooks.passed = (query) => this.#passed(serial!, query);
      }

      serial = serialQueries(connection, hooks);
      DRIVER_OF.set(serial, this);
      if (cached) {
        this.#serial.set(connection, serial);
        this.#raw.set(serial, connection);
      }
    }

    return serial;
  }

  /**
   * The connection for the driver's own `commit` and `rollback`: they pass {@link #admit} by their object mark, and on MySQL they are also marked
   * for its guard, so it tells them from the app's SQL.
   */
  #controls(connection: DatabaseConnection, onEnded?: () => void): DatabaseConnection {
    return this.#context.driver === 'mysql' ? transactionControls(endStatements(connection), onEnded) : endStatements(connection);
  }

  /** The driver's own `begin` on MySQL is marked, so its guard tells it from the app's SQL; elsewhere the connection as it is. It ends nothing. */
  #beginControls(connection: DatabaseConnection): DatabaseConnection {
    return this.#context.driver === 'mysql' ? transactionControls(connection) : connection;
  }

  /**
   * `own` for the schema load that a statement of `frame` starts: it queues nothing once `frame` (or a transaction of this connection around it)
   * finished or queued its end, because the connection is then back in the pool, or about to be, and the load would run outside the transaction
   * or in the middle of another caller's work. The check runs when a load statement queues, and once for a whole catalog read ({@link exclusively}):
   * what queued before the end runs inside the transaction, and a read is never cut off between setting its savepoint and search path and taking them back.
   */
  #loadView(own: DatabaseConnection, frame: TransactionFrame): DatabaseConnection {
    const refusal = () => this.#endedAround(frame);

    return {
      executeQuery: (query: CompiledQuery, ...rest: unknown[]) => {
        const ended = refusal();

        return ended
          ? Promise.reject(ended)
          : (own.executeQuery as (...args: unknown[]) => Promise<QueryResult<unknown>>)(query, ...rest);
      },
      streamQuery: async function* (query: CompiledQuery, ...rest: unknown[]) {
        const ended = refusal();

        if (ended) throw ended;
        yield* (own.streamQuery as (...args: unknown[]) => AsyncIterableIterator<QueryResult<unknown>>)(query, ...rest);
      },
      [EXCLUSIVE]: ((work) => {
        const ended = refusal();

        return ended ? Promise.reject(ended) : exclusively(own, work);
      }) satisfies Exclusive,
    } as unknown as DatabaseConnection;
  }

  /**
   * A statement sent after its transaction (or savepoint), or a transaction of this connection around it, finished or queued its end: refused,
   * never queued behind the end and never sent on its own. Whether a statement is its transaction's own, or infrastructure that shares the
   * connection, is decided at its first admission and kept by its query id, because it may wait for the schema past the end and the release.
   */
  #admit(connection: DatabaseConnection, query: CompiledQuery): Error | undefined {
    if (ENDS.has(query)) return undefined;
    // Work that runs in a level of its own (openLevel) after another end took that level: its statement would land in the level below and commit with it.
    // Kysely refuses them on the handle, but a statement through the connection reaches only this check. It refuses while
    // the outermost transaction of the app that contained the unit goes on (the same opening, at the same depth); after it, a statement of the unit's call
    // chain (a timer, say) belongs to whoever runs on the connection then. A test's isolation is not that transaction.
    const unit = LEVEL_OWNER.getStore();

    if (unit?.driver === this && unit.connection === connection) {
      const taken = this.#leases.get(unit.view)?.taken;

      if (
        (taken &&
          (this.#depth.get(connection) ?? 0) >= taken.level &&
          this.#levelIds.get(connection)?.get(taken.level) === taken.id) ||
        this.#pendingUnits.get(connection)?.has(unit.view)
      )
        return new TransactionError(withCode('D24', LEVEL_TAKEN));
    }

    const frame = this.#statementFrame(connection, query);

    if (frame) {
      const ended = this.#endedAround(frame);

      if (ended) return ended;
    }

    const sealed = this.#sealed.get(connection);

    if (sealed) return new TransactionError(sealedMessage(sealed, this.#context.name));

    return undefined;
  }

  /**
   * The transaction a statement belongs to, or `undefined` for work that merely shares the connection. It belongs to the transaction of its call
   * chain when it is sent on that transaction's connection while the connection is routed through it (`#begin`, `#join`, not yet released). The
   * query id remembers that, so the same statement (resolved into a new query with the same id) is still the transaction's after the release.
   * Every run of one builder, and a compiled query run twice, share the id: it holds the set of the transactions that sent it, never one owner,
   * so a run in another transaction does not make the run of a finished one infrastructure. A run that arrives after its transaction ended and
   * shares the id with a run of that transaction is refused as well, which is the safe side.
   */
  #statementFrame(connection: DatabaseConnection, query: CompiledQuery): TransactionFrame | undefined {
    const frame = anyTransactionOf(this);

    if (frame?.resource !== connection) return undefined;
    const id = (query as { queryId?: unknown }).queryId;
    const key = typeof id === 'object' && id !== null ? id : undefined;

    if (this.#routed.get(frame)) {
      if (key) {
        const frames = this.#ownStatements.get(key) ?? new WeakSet<TransactionFrame>();

        frames.add(frame);
        this.#ownStatements.set(key, frames);
      }

      return frame;
    }

    return key && this.#ownStatements.get(key)?.has(frame) ? frame : undefined;
  }

  /** MySQL commits a transaction at a schema change, silently: inside one the builder refuses it, before anything is sent. A temporary table, made or dropped, is no schema change to it. */
  #refuse(connection: DatabaseConnection, query: CompiledQuery): Error | undefined {
    if ((this.#depth.get(connection) ?? 0) === 0 || !MYSQL_COMMITS.has(query.query.kind)) return undefined;
    if (
      (query.query.kind === 'CreateTableNode' || query.query.kind === 'DropTableNode') &&
      (query.query as { temporary?: boolean }).temporary === true
    )
      return undefined;

    return new TransactionError(
      withCode(
        'D30',
        'MySQL commits a transaction at a schema change (create, alter or drop of a table, an index, a view or a schema), so this statement was not sent: it would end the transaction ' +
          'without an error and leave what follows outside of it. Make the schema change outside of transaction().',
      ),
    );
  }

  /** A statement failed on the server (pg's error with a SQLSTATE) inside a transaction: Postgres aborted the level it ran in. */
  #failed(connection: DatabaseConnection, error: unknown): void {
    const depth = this.#depth.get(connection);

    if (depth === undefined || !isServerError(error)) return;
    let levels = this.#tainted.get(connection);

    if (!levels) this.#tainted.set(connection, (levels = new Set()));
    levels.add(depth);
  }

  /** A `rollback to savepoint` Postgres accepted (written by hand, or by a repository bound with `using(trx)`) brings the level back from its abort. */
  #passed(connection: DatabaseConnection, query: CompiledQuery): void {
    const depth = this.#depth.get(connection);

    if (depth !== undefined && ROLLBACK_TO.test(query.sql)) this.#tainted.get(connection)?.delete(depth);
  }

  /**
   * Called around every statement on a connection: one that changed the schema makes the metadata stale — also after it
   * ran, since the connection loaded the metadata before it. Inside a transaction, what is loaded until it ends may be the
   * transaction's own uncommitted view: not fresh until then.
   */
  #ran(connection: DatabaseConnection, query: CompiledQuery, metadata: SchemaMetadata): void {
    // A savepoint rolled back by hand (`sql\`rollback to savepoint …\``, a repository bound with using(trx)). Postgres runs several
    // statements of SQL sent without parameters, so a `rollback` anywhere in any statement counts.
    if (metadata.holds(connection) && ROLLBACK.test(query.sql)) metadata.invalidate();
    if (!changesSchema(query.query) && !(query.query.kind === 'RawNode' && isRawSchemaChange(query.sql))) return;
    metadata.invalidate();
    if ((this.#depth.get(connection) ?? 0) > 0) metadata.hold(connection);
  }

  /**
   * A savepoint on `connection` was rolled back. Only when its transaction changed the schema may the loaded view hold what was
   * just undone — a plain rollback (a tryInsert() on a taken value) must not cost the next query a reload, which would take
   * measurably longer than the path where nothing was taken.
   */
  #undone(connection: DatabaseConnection): void {
    const { metadata } = this.#context;

    if (metadata?.holds(connection)) metadata.invalidate();
  }

  async #connecting<T>(open: () => Promise<T>): Promise<T> {
    try {
      return await open();
    } catch (error) {
      if (error instanceof DatabaseConnectionError) throw error;
      throw connectionError(this.#context, error);
    }
  }
}

/**
 * @internal — the driver of the connection the migrator and `db:show` work with: the same connections and transactions as
 * the app's, except that it does not load the schema metadata when it hands one out (see {@link MarmeonDriver.acquireUnchecked}).
 */
export class UncheckedDriver implements Driver {
  readonly #main: MarmeonDriver;
  readonly #report: ((event: { query: CompiledQuery; durationMs: number; error?: unknown }) => void) | undefined;
  /** The connection as handed to Kysely → the connection of the driver beneath. */
  readonly #real = new WeakMap<DatabaseConnection, DatabaseConnection>();

  constructor(main: MarmeonDriver, report?: (event: { query: CompiledQuery; durationMs: number; error?: unknown }) => void) {
    this.#main = main;
    this.#report = report;
  }

  init(): Promise<void> {
    return this.#main.init();
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    const real = await this.#main.acquireUnchecked();
    const plain = unlogged(real);
    const report = this.#report;
    // A view whose executeQuery reports what it ran: the shared connection itself may carry the app's Kysely log already.
    const view = new Proxy(real, {
      get(target, property) {
        if (property === 'executeQuery') {
          return async (query: CompiledQuery, ...rest: unknown[]) => {
            const started = performance.now();

            try {
              const result = await (plain.executeQuery as (...args: unknown[]) => Promise<QueryResult<unknown>>).call(
                plain,
                query,
                ...rest,
              );

              report?.({ query, durationMs: performance.now() - started });

              return result;
            } catch (error) {
              report?.({ query, durationMs: performance.now() - started, error });
              throw error;
            }
          };
        }

        const value = Reflect.get(target, property, target);

        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    this.#real.set(view, real);

    return view;
  }

  beginTransaction(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    return this.#main.beginTransaction(this.#of(connection), settings);
  }

  commitTransaction(connection: DatabaseConnection): Promise<void> {
    return this.#main.commitTransaction(this.#of(connection));
  }

  rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    return this.#main.rollbackTransaction(this.#of(connection));
  }

  releaseConnection(connection: DatabaseConnection): Promise<void> {
    return this.#main.releaseDetached(this.#of(connection));
  }

  #of(connection: DatabaseConnection): DatabaseConnection {
    return this.#real.get(connection) ?? connection;
  }

  async destroy(): Promise<void> {
    // The app's connection owns the pool and closes it.
  }
}

/** The error code of a failure the server reported: five characters of digits and capital letters. */
const SQLSTATE = /^[0-9A-Z]{5}$/;
const ROLLBACK_TO = /^\s*rollback\s+to\b/i;

/** An error the server sent (pg's `DatabaseError` has a `severity`), not a Node error such as `EPIPE` whose code looks alike. */
export function isServerError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, severity } = error as { code?: unknown; severity?: unknown };

  return typeof severity === 'string' && typeof code === 'string' && SQLSTATE.test(code);
}

/** A statement failed, and the failure was seen before the commit was sent. */
export const ABORTED_TRANSACTION =
  'A statement failed inside this transaction, and its error was caught inside it or the statement was not awaited. Postgres aborted the ' +
  'transaction (or its savepoint), so nothing in it was committed. Await every statement before the callback returns. Catch the error outside ' +
  'the nested transaction(), or use tryInsert().';

/** A level inside this transaction was left open: its rollback never ran. */
export const UNCLOSED_LEVEL =
  'A db.transaction() or db.startTransaction() opened inside this one was never closed, so Marmeon rolled this transaction back instead of committing it. ' +
  'The usual cause: Kysely does not roll back a db.transaction() whose callback throws an AbortedTransactionError or a CommittedTransactionError (a statement on a committed transaction throws it), even when the error is caught outside the callback. ' +
  'Wrap that error before it leaves the callback (new Error(message, { cause })), or open nested transactions with connections.transaction(), which does it for you.';

/** A nested transaction() or db.transaction() was still running when the one around it ended. */
export const OPEN_NESTED =
  'A transaction() or db.transaction() opened inside this one was still running when this one ended (not awaited, or left running by a Promise.all() that rejected early), ' +
  'so Marmeon rolled this transaction back instead of committing it. Await each nested transaction() and db.transaction() before you start the next one and before the callback returns.';

/**
 * Work that a write through this transaction runs in a savepoint of its own was still running when the transaction ended.
 */
export const OPEN_UNIT =
  'Work that a write through this transaction runs in a savepoint of its own (a batch or flow of queue.using(trx), transaction(), tryInsert() and the like ' +
  'of a repository bound with using(trx), or create() of a factory bound with using(trx) on MySQL) was still running when this transaction ended (not awaited, or left running by a Promise.all() that rejected early), ' +
  'so Marmeon rolled this transaction back instead of committing it. Await every such write before the callback returns or the transaction commits.';

/** A level of the app's transaction was opened beside a running unit, outside its work. */
export const BESIDE_UNIT =
  'A transaction was opened on this connection while a write through the transaction was running in a savepoint of its own (a batch or flow of queue.using(trx), ' +
  'transaction(), tryInsert() and the like of a repository bound with using(trx), or create() of a factory bound with using(trx) on MySQL), and not from inside that write (Promise.all over the two?). Its savepoint ' +
  "would interleave with the write's, so it was not started. Await the write first.";

/** Work was started beside a running nested transaction it was not started in. */
export const BESIDE_TRANSACTION =
  'A write through the transaction that runs in a savepoint of its own (a batch or flow of queue.using(trx), transaction(), tryInsert() and the like of a ' +
  'repository bound with using(trx), or create() of a factory bound with using(trx) on MySQL) was started while a nested transaction() opened elsewhere in the callback was still running on the same connection ' +
  "(Promise.all over the two?). It would be written inside that transaction's savepoint, so it was not started. Await the nested transaction first.";

/** A `db.transaction()` or `db.startTransaction()` was started beside a running nested transaction() it was not started in. */
export const BESIDE_NESTED =
  'A db.transaction() or db.startTransaction() was started while a nested transaction() opened elsewhere in the callback was still running on the same ' +
  "connection (Promise.all over the two, or a transaction that was not awaited?). Its savepoint would be set inside that transaction's savepoint and be " +
  'undone by its rollback after this one reported its commit, so it was not started. Await the nested transaction first.';

/** A nested transaction(), db.transaction(), db.startTransaction() or savepoint write was started beside a running db.transaction() or open db.startTransaction() it is no part of. */
export const BESIDE_DB_TRANSACTION =
  'A nested transaction(), db.transaction(), db.startTransaction() or savepoint write (a repository bound with using(trx), a batch or flow of queue.using(trx)) ' +
  'was started while a db.transaction() or db.startTransaction() opened elsewhere in the callback was still running on the same connection (Promise.all over ' +
  "the two, or a db.transaction() that was not awaited?). It would be written inside that transaction's savepoint and be undone by its rollback after it " +
  'reported its commit, so it was not started. Await the db.transaction() (end the db.startTransaction()) first, start it inside the callback, or, on a ' +
  "db.startTransaction(), through its own trx. A db.transaction() of another copy of Kysely than Marmeon's cannot be entered this way: start the work through its own trx.";

/** A statement was sent while a nested transaction(), or a write in a savepoint of its own, that it is not part of was still running on the connection. */
export const BESIDE_STATEMENT =
  'A statement was sent through this transaction while a nested transaction() opened elsewhere in the callback, or a write that runs in a savepoint of its own ' +
  '(a batch or flow of queue.using(trx), or transaction(), tryInsert() and the like of a repository bound with using(trx)), was still running on the same ' +
  "connection (Promise.all over the two, or a transaction that was not awaited?). It would run inside that level's savepoint and be undone by its rollback " +
  'after it had resolved, so it was not sent. Await the nested transaction or the write first.';

/** Kysely's `savepoint()`, `rollbackToSavepoint()` or `releaseSavepoint()` was called beside a running unit or nested transaction, outside it. */
export const SAVEPOINT_BESIDE =
  'savepoint(), rollbackToSavepoint() or releaseSavepoint() was called on this transaction while a level the call is not part of was running on the same ' +
  'connection: a write in a savepoint of its own (a batch or flow of queue.using(trx), transaction(), tryInsert() and the like of a repository bound ' +
  'with using(trx), or create() of a factory bound with using(trx) on MySQL), a nested transaction() or a db.transaction() opened elsewhere in the callback (Promise.all over the two?). The savepoint would set or take back statements ' +
  'of that level, so nothing was sent. Await the write, the nested transaction or the db.transaction() first.';

/** The transaction the work was to run in had ended before its savepoint was set. */
export const LEVEL_AFTER_END =
  'The transaction this work was to run in has ended (its commit or rollback was already sent), so no savepoint was set and nothing of the work was written.';

/** A transaction's level on the connection was ended by the end of another transaction before its own. */
export const LEVEL_TAKEN =
  'The transaction level of this transaction was ended by the end of another transaction on the same connection, so it did not commit. ' +
  'Await each nested transaction() and db.transaction() before you start the next one and before the callback returns.';

/** A savepoint was set while another level began or ended on the connection without a frame to explain it. */
export const CONCURRENT_LEVEL =
  "Another transaction began or ended on this connection while this one's savepoint was being set, so this transaction did not start. " +
  'Run the transactions of one connection one after the other.';

/** A rollback of a level nested in this one failed. */
const UNROLLED_LEVEL =
  'The rollback of a transaction nested in this one failed, so what that nested transaction did may still be part of this one. ' +
  'Marmeon rolled this transaction back instead of committing it.';

/** What the release of a connection with a transaction still open says: the release itself is where it was found. */
export const releasedOpen = (name: string): string =>
  `A transaction on "${name}" was still open when its connection was released, so Marmeon rolled it back. ` +
  'The usual cause: Kysely does not roll back a db.transaction() whose callback throws an AbortedTransactionError or a CommittedTransactionError (a statement on a committed transaction throws it), even when the error is caught outside the callback. ' +
  'Wrap that error before it leaves the callback (new Error(message, { cause })), or use connections.transaction(), which does it for you.';

/**
 * Kysely does not roll back a transaction whose callback throws an error that carries one of its own markers, for a commit the database
 * answered with a rollback (an AbortedTransactionError) or for a transaction that is committed (a CommittedTransactionError, which a
 * statement on a committed transaction throws). That error is carried past Kysely in a wrapper that carries no marker, and handed back to
 * the caller once the rollback has run.
 */
class ShieldedError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super('An error that Kysely would not roll back for.', { cause: original });
    this.original = original;
  }
}

/** @internal — runs a transaction callback so that an error with either marker of Kysely still makes it roll the transaction back; undo it with {@link unshielded}. */
export async function shielded<T>(callback: () => Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (error) {
    throw isAbortedTransactionError(error) || isCommittedTransactionError(error) ? new ShieldedError(error) : error;
  }
}

/** @internal — the error that {@link shielded} carried past Kysely, or the error itself. */
export function unshielded(error: unknown): unknown {
  return error instanceof ShieldedError ? error.original : error;
}

/** A statement started inside the callback and not awaited failed after the callback returned. Thrown for the outermost transaction and for a nested one. */
export const LATE_FAILURE =
  'A statement started inside this transaction failed after its callback returned, so Postgres rolled it back instead of committing it ' +
  '(a nested transaction: its savepoint, while the transaction around it goes on). Await every statement inside transaction() before the callback returns.';

/** The nodes of the builder that MySQL commits a transaction at: the ones that change the metadata, and views and schemas, which it does not reload for. */
const MYSQL_COMMITS: ReadonlySet<string> = new Set([
  'CreateTableNode',
  'AlterTableNode',
  'DropTableNode',
  'CreateIndexNode',
  'DropIndexNode',
  'CreateViewNode',
  'DropViewNode',
  'CreateSchemaNode',
  'DropSchemaNode',
]);

/** The savepoint `isolate()` makes on Postgres and SQLite: no `marmeon_savepoint_<depth>` can equal it, and nothing of the driver releases it. */
const ISOLATION_SAVEPOINT = 'marmeon_isolation';

const savepoint = (depth: number) => `marmeon_savepoint_${depth}`;

/** The statements the driver sends to end a level: they pass {@link MarmeonDriver}'s check of what is sent after the end. Private, so app SQL cannot carry the mark. */
const ENDS = new WeakSet<CompiledQuery>();

/** The `savepoint` statements of the driver's own begins of a unit's level ({@link MarmeonDriver.openLevel}): they are sent from outside the unit's work, so the unit they open (the value) does not judge them; a nested transaction() still does. The value is defence in depth: a pending unit is always the highest level, and a second begin at that level is refused before it is sent. Private, so app SQL cannot carry the mark. */
const UNIT_BEGINS = new WeakMap<CompiledQuery, DatabaseConnection>();

/** A `release savepoint` or `rollback to savepoint` of the driver's own. */
function control(text: string): CompiledQuery {
  const query = CompiledQuery.raw(text);

  ENDS.add(query);

  return query;
}

/** The connection with every statement sent through it marked as one of the driver's end statements (Kysely's `commit` and `rollback`). */
function endStatements(connection: DatabaseConnection): DatabaseConnection {
  return new Proxy(connection, {
    get(target, property) {
      if (property === 'executeQuery') {
        return (query: CompiledQuery, ...rest: unknown[]) => {
          ENDS.add(query);

          return (target.executeQuery as (...args: unknown[]) => Promise<QueryResult<unknown>>).call(target, query, ...rest);
        };
      }

      const value = Reflect.get(target, property, target);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const sealedMessage = (kind: 'end' | 'retired' | 'closed' | 'failed', name: string): string =>
  kind === 'failed'
    ? `The rollback of the transaction on "${name}" failed, so this statement was not sent: the handle of that transaction is dead. Start a new transaction.`
    : kind === 'end'
      ? `The commit or rollback of the transaction on "${name}" was sent, so this statement was not sent. Await every statement of the transaction before commit() or rollback(). After a failed commit(), call rollback() on the transaction.`
      : kind === 'retired'
        ? `The test's database connection "${name}" was released when the test ended, so this statement was not sent. Await everything the test starts before it ends.`
        : `The database connections were closed (the application shut down), so this statement was not sent. "${name}" accepts no more statements.`;

/** A statement that may roll a savepoint back — a false alarm (the word in a string) costs one load, and only after a schema change. */
const ROLLBACK = /rollback/i;

/** How long a query that needs the schema metadata waits for another connection's open schema change to end, on a connection another tool manages (`managed: false`); managed connections do not wait. */
const SCHEMA_CHANGE_WAIT_MS = 10_000;

/** The adapter as it is, but claiming several connections — so Kysely leaves the locking to {@link MarmeonDriver}. */
export function multipleConnections(adapter: DialectAdapter): DialectAdapter {
  return new Proxy(adapter, {
    get(target, property) {
      if (property === 'supportsMultipleConnections') return true;
      const value = Reflect.get(target, property, target);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const ignore = () => {};

/** The open levels per connection, counting how often each connection's level changed: a begin that read the depth before a savepoint compares the count after it. */
class LevelMap {
  readonly #levels = new WeakMap<DatabaseConnection, number>();
  readonly #changes = new WeakMap<DatabaseConnection, number>();

  changes(connection: DatabaseConnection): number {
    return this.#changes.get(connection) ?? 0;
  }

  get(connection: DatabaseConnection): number | undefined {
    return this.#levels.get(connection);
  }

  has(connection: DatabaseConnection): boolean {
    return this.#levels.has(connection);
  }

  set(connection: DatabaseConnection, depth: number): this {
    this.#changes.set(connection, this.changes(connection) + 1);
    this.#levels.set(connection, depth);

    return this;
  }

  delete(connection: DatabaseConnection): boolean {
    this.#changes.set(connection, this.changes(connection) + 1);

    return this.#levels.delete(connection);
  }
}

/** Whether `frame` is `outer` or lies inside it (its parent chain reaches it). */
function isWithin(frame: TransactionFrame, outer: TransactionFrame | undefined): boolean {
  for (let current: TransactionFrame | undefined = frame; outer && current; current = current.parent)
    if (current === outer) return true;

  return false;
}

/** A counter for the openings of levels: see `MarmeonDriver.#levelIds`. */
let levelInstances = 0;

/** Each connection a driver wrapped for its callers → that driver. */
const DRIVER_OF = new WeakMap<DatabaseConnection, MarmeonDriver>();

/** The work that runs in a level opened by {@link MarmeonDriver.openLevel}, in its call chain. */
const LEVEL_OWNER = new AsyncLocalStorage<{ driver: MarmeonDriver; connection: DatabaseConnection; view: DatabaseConnection }>();

/** A level opened for work on a transaction handle. @internal */
export interface TransactionLevel {
  /** The transaction of the app the level's work belongs to, when it has one: what the work registers waits for the level (`runInSavepoint` of `@marmeon/core/internal`). */
  readonly host: TransactionFrame | undefined;
  /** The levels of a `db.transaction()` of the app below the level that hold the work of its write until they end. */
  readonly holds: readonly LevelHold[];
  /** Runs `work` in the level, then releases it, or rolls back to it when `work` throws or the level cannot be released. */
  run<R>(work: () => Promise<R>): Promise<R>;
}

/**
 * Opens a level of the driver that owns `held` for work on its transaction, or returns `undefined` at once when no Marmeon driver does
 * (another driver's connection, or an unchecked view).
 * @internal
 */
export function openTransactionLevel(held: DatabaseConnection): Promise<TransactionLevel> | undefined {
  return DRIVER_OF.get(canonicalConnection(held))?.openLevel(held);
}

/**
 * The isolation level the outermost transaction of `held` asked for (not the server's view: see {@link MarmeonDriver.beganIsolation}), or
 * `undefined` when it asked for none, none is open, or no Marmeon driver owns the connection.
 * @internal
 */
export function beganIsolation(held: DatabaseConnection, frame?: TransactionFrame): TransactionSettings['isolationLevel'] {
  return DRIVER_OF.get(canonicalConnection(held))?.beganIsolation(held, frame);
}

/** Each lease the driver handed out → the connection it keeps its state by. */
const LEASED = new WeakMap<DatabaseConnection, DatabaseConnection>();

/** The connection the driver keeps its state by (and the schema metadata knows a transaction's connection by): a lease handed out for it, or the connection itself. */
export function canonicalConnection(connection: DatabaseConnection): DatabaseConnection {
  return LEASED.get(connection) ?? connection;
}

/** A connection as it was handed to one caller: see {@link MarmeonDriver}'s `#lease`. */
interface Lease {
  readonly connection: DatabaseConnection;
  readonly frame: TransactionFrame | undefined;
  /** It was released, by Kysely or by the driver when its stream ended. */
  done: boolean;
  /** Kysely began a transaction on it: it is not given up before that transaction ends. */
  transaction: boolean;
  /** Given up because its stream ended: nothing goes through it any more. */
  ended: boolean;
  /** What was handed to the caller. */
  view: DatabaseConnection;
  /**
   * A unit's lease: an end that was not its own took its level while the outermost transaction of the app went on (`level`, opened as `id`). Unlike `#leaseLost`,
   * the lease's own rollback does not clear it. The work of the unit (see LEVEL_OWNER) is refused while that transaction goes on.
   */
  taken?: { readonly level: number; readonly id: number | undefined };
}

/** What a connection does around its queries, beside taking turns ({@link serialQueries}). */
export interface SerialHooks {
  /** A query to run in place of this one, made at once (called for every query, before {@link deferred}). */
  anew?(query: CompiledQuery): CompiledQuery | undefined;
  /** Whether a query must be resolved before it runs (cheap: called for every query). */
  deferred?(query: CompiledQuery): boolean;
  /** Resolves it — `own` is the connection without Kysely's query log, for the metadata's own queries. */
  resolve?(query: CompiledQuery, own: DatabaseConnection): Promise<CompiledQuery>;
  /** Before and after a statement ran (or failed) on the connection. */
  ran?(query: CompiledQuery): void;
  /** A statement ran without an error. */
  passed?(query: CompiledQuery): void;
  /** A statement failed (before the error goes on to the caller). */
  failed?(error: unknown): void;
  /** Why a statement must not be sent, checked on its turn, before it runs or streams: the error it fails with instead. */
  refuse?(query: CompiledQuery): Error | undefined;
  /**
   * Whether a statement was given up while it waited, asked on its turn: it is not sent and fails with `reason`, which can be any
   * value. It never ran, so `ran`, `passed` and `failed` do not see it: a reason that looks like an error of the server does not
   * abort a transaction. On MySQL a statement is still prepared on the server after this: an abort in that time comes too late.
   */
  skip?(query: CompiledQuery): { reason: unknown } | undefined;
  /**
   * Why a statement must not be sent, asked when it is sent through the connection (not its unlogged view), in the sender's call chain, before it is
   * resolved and again right before it queues; unlike `refuse`, which is asked on its turn. A stream asks it on its turn as well: the transaction
   * it was admitted to can end while it waits for the turn.
   */
  admit?(query: CompiledQuery): Error | undefined;
  /**
   * Why a statement must not take its place in the queue, asked in the sender's call chain right before it does (after `admit` and after the schema
   * resolve): what runs before it in the queue is then fixed.
   */
  queued?(query: CompiledQuery): Error | undefined;
  /**
   * Like `queued`, for a statement sent through a lease (a transaction handle of Kysely's own): `view` is the lease it was sent through. Asked right before it
   * takes its place in the queue, together with `queued`.
   */
  queuedBy?(query: CompiledQuery, view: DatabaseConnection): Error | undefined;
  /** The connection's name, for the message when a query holds placeholders nobody resolves. */
  name?: string;
  /** The rows of a query that ran (or of each chunk of a stream), with the query as it ran. */
  result?(query: CompiledQuery, result: QueryResult<unknown>): void;
}

/**
 * The connection without Kysely's query log around it — for the metadata's own catalog queries, which therefore never appear
 * in `onQuery()`, the log or devtools.
 */
const UNLOGGED = Symbol('unlogged');
const LEASE = Symbol('lease');
const DEMAND = Symbol('demand');
const DEAD = Symbol('dead');
const CARRY = Symbol('carry');
const CARRIED = Symbol('carried');

function unlogged(connection: DatabaseConnection): DatabaseConnection {
  return (connection as unknown as Record<symbol, DatabaseConnection | undefined>)[UNLOGGED] ?? connection;
}

/**
 * The connection, but its queries take turns — in the order they were sent, a failed one passing the turn on. `pg` warns about a
 * query sent while another is under way ("client.query() when the client is already executing a query") and pg 9 refuses it. A
 * stream holds the turn until it ends or another query waits for it: then it ends at its next chunk and its next read fails (D33). Everything else is the connection itself, bound to it (private fields, the driver's symbols).
 * What is set on the wrapper stays on it: Kysely puts its query log around `executeQuery` that way — around the turn, so the
 * connection's own method is never replaced underneath it. A query the `admit` hook refuses is rejected in the sender's call chain, before it is queued.
 */
export function serialQueries(connection: DatabaseConnection, hooks: SerialHooks = {}): DatabaseConnection {
  type Execute = (query: CompiledQuery, ...rest: unknown[]) => Promise<QueryResult<unknown>>;
  type Stream = (query: CompiledQuery, ...rest: unknown[]) => AsyncIterableIterator<QueryResult<unknown>>;
  const execute = connection.executeQuery.bind(connection) as Execute;
  const stream = connection.streamQuery.bind(connection) as Stream;
  const { ran, failed, passed, refuse, skip, admit, queued, queuedBy } = hooks;
  const checked: Execute = refuse
    ? (query, ...rest) => {
        const refusal = refuse(query);

        return refusal ? Promise.reject(refusal) : execute(query, ...rest);
      }
    : execute;
  const counted: Execute =
    ran || failed || passed
      ? async (query, ...rest) => {
          ran?.(query);
          try {
            const result = await checked(query, ...rest);

            passed?.(query);

            return result;
          } catch (error) {
            failed?.(error);
            throw error;
          } finally {
            ran?.(query);
          }
        }
      : checked;
  const run: Execute = skip
    ? (query, ...rest) => {
        const unsent = skip(query);

        return unsent ? Promise.reject(unsent.reason) : counted(query, ...rest);
      }
    : counted;
  let tail: Promise<unknown> | undefined;
  // Streams that hold the turn, queries that wait for it, and users of the connection outside the turns (`DEMAND`): any of the last two
  // ends the first at their next chunk.
  const open = new Set<{ end(): void; plain(): boolean }>();
  let pending = 0;
  const demands = new Set<() => boolean>();
  // `byDemand`: a user outside the turns waits. It takes only a stream whose lease carries nothing but that stream; a query that
  // takes its turn ends any stream of the connection.
  const endStreams = (byDemand = false) => {
    for (const stream of [...open]) if (!byDemand || stream.plain()) stream.end();
  };
  const turn = <T>(run: () => Promise<T>): Promise<T> => {
    pending++;
    const start = () => {
      pending--;

      return run();
    };
    const result = tail ? tail.then(start, start) : start();
    const settled = result.then(ignore, ignore);

    tail = settled;
    void settled.then(() => {
      if (tail === settled) tail = undefined;
    });
    endStreams();

    return result;
  };
  const turned: Execute = (query, ...rest) => turn(() => run(query, ...rest));

  /**
   * The stream, as an iterator of its own: a generator that nobody reads cannot give up its turn. It ends at the chunk it is fetching,
   * once another query waits; `ended` then tells the lease it runs in, and its next read fails. `admitted` is asked again on its turn, beside
   * `refuse`: the end of its transaction can fall between the sender's last admission and the turn, and the stream would then run after it.
   */
  function turnedStream(
    ended: (() => void) | undefined,
    plain: () => boolean,
    admitted: ((query: CompiledQuery) => Error | undefined) | undefined,
    queuing: ((query: CompiledQuery) => Error | undefined) | undefined,
    query: CompiledQuery,
    ...rest: unknown[]
  ): AsyncIterableIterator<QueryResult<unknown>> {
    let phase: 'new' | 'open' | 'ended' | 'closed' = 'new';
    let inner: AsyncIterator<QueryResult<unknown>> | undefined;
    let finish: (() => void) | undefined;
    let chain: Promise<unknown> = Promise.resolve();
    const handle = {
      plain,
      end() {
        if (phase !== 'open') return;
        phase = 'ended';
        chain = chain.then(() => close(true));
        ended?.();
      },
    };
    const close = async (quietly: boolean): Promise<void> => {
      const release = finish;

      if (!release) return;
      finish = undefined;
      open.delete(handle);
      try {
        await inner?.return?.();
      } catch (error) {
        if (!quietly) throw error;
      } finally {
        release();
      }
    };
    const take = async () => {
      const queuedRefusal = queuing?.(query);

      if (queuedRefusal) throw queuedRefusal;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));

      await new Promise<void>(
        (started) =>
          void turn(() => {
            started();

            return held;
          }),
      );
      finish = release;
      phase = 'open';
      open.add(handle);
      if (pending > 0 || (plain() && [...demands].some((applies) => applies()))) handle.end();
    };
    const step = async (): Promise<IteratorResult<QueryResult<unknown>>> => {
      if (phase === 'ended') throw new Error(withCode('D33', streamEnded(hooks.name ?? 'default')));
      if (phase === 'closed') return { done: true, value: undefined };
      let skipped = false;

      try {
        if (!inner) {
          await take();
          const unsent = skip?.(query);

          if (unsent) {
            skipped = true;
            throw unsent.reason;
          }

          const refusal = admitted?.(query) ?? refuse?.(query);

          if (refusal) throw refusal;
          inner = stream(query, ...rest)[Symbol.asyncIterator]();
        }

        const next = await inner.next();

        if (next.done) {
          phase = 'closed';
          await close(false);
        }

        return next;
      } catch (error) {
        if (!skipped) failed?.(error);
        phase = 'closed';
        await close(true);
        throw error;
      }
    };
    const iterator: AsyncIterableIterator<QueryResult<unknown>> = {
      next() {
        const result = chain.then(step);

        chain = result.then(ignore, ignore);

        return result;
      },
      return(value?: unknown) {
        const result = chain.then(async (): Promise<IteratorResult<QueryResult<unknown>>> => {
          const wasEnded = phase === 'ended';

          phase = 'closed';
          await close(wasEnded);

          return { done: true, value };
        });

        chain = result.then(ignore, ignore);

        return result;
      },
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };

    return iterator;
  }

  // A statement sent after its transaction ended is refused in the sender's call chain, before it is queued behind the end.
  const admitted: Execute =
    admit || queued
      ? (query, ...rest) => {
          const refusal = admit?.(query) ?? queued?.(query);

          return refusal ? Promise.reject(refusal) : turned(query, ...rest);
        }
      : turned;
  const admittedStream = (
    ended: (() => void) | undefined,
    plain: () => boolean,
    gate: () => Error | undefined,
    queuing: ((query: CompiledQuery) => Error | undefined) | undefined,
  ): Stream =>
    async function* (query, ...rest) {
      const refusal = admit?.(query);

      if (refusal) throw refusal;
      // Asked again here: the lease may have been given up while the query waited to be resolved.
      const given = gate();

      if (given) throw given;
      yield* turnedStream(ended, plain, admit, queuing, query, ...rest);
    };
  // What a group of statements sends through ({@link exclusively}): the group holds the turn, so its statements take none of their own.
  const groupView = {
    executeQuery: run,
    streamQuery: () => {
      throw new Error('A group of statements that holds the turn of its connection cannot stream.');
    },
  } as unknown as DatabaseConnection;
  const unloggedView = {
    executeQuery: turned,
    streamQuery: (query: CompiledQuery, ...rest: unknown[]) =>
      turnedStream(undefined, () => true, undefined, undefined, query, ...rest),
    [EXCLUSIVE]: ((work) => turn(() => work(groupView))) satisfies Exclusive,
  } as unknown as DatabaseConnection;
  // Resolved before it takes its turn: loading the metadata takes turns on this connection too. A query with nothing to
  // resolve is queued at once, so queries keep the order they were sent in.
  const resolving = (query: CompiledQuery): CompiledQuery | Promise<CompiledQuery> => {
    let current: CompiledQuery;

    try {
      current = hooks.anew?.(query) ?? query;
    } catch (error) {
      return Promise.reject(error);
    }

    if (hooks.deferred?.(current)) return hooks.resolve!(current, unloggedView);
    // Built on a Kysely without Marmeon's plugins (or compiled by one): nothing resolved its placeholders.
    if (current.sql.includes(PREFIX)) return Promise.reject(new Error(unresolved(hooks.name ?? 'default', current.sql)));

    return current;
  };
  // Kysely's query log wraps the connection's executeQuery and streamQuery after this proxy exists, and the wrapper is resolved again
  // (see `set` below), so one result passes the hook twice. A conversion that is not idempotent (JSON text → value) must run once.
  const converted = new WeakSet<object>();
  const after = hooks.result
    ? (query: CompiledQuery, result: QueryResult<unknown>) => {
        if (converted.has(result)) return;
        converted.add(result);
        hooks.result!(query, result);
      }
    : undefined;
  const finished = (inner: Execute): Execute =>
    after ? (query, ...rest) => inner(query, ...rest).then((result) => (after(query, result), result)) : inner;
  const resolvedExecute = (logged: Execute): Execute => {
    const inner = finished(logged);

    return (query, ...rest) => {
      const refusal = admit?.(query);

      if (refusal) return Promise.reject(refusal);
      const sent = resolving(query);

      return sent instanceof Promise ? sent.then((resolved) => inner(resolved, ...rest)) : inner(sent, ...rest);
    };
  };
  const resolvedStream = (inner: Stream): Stream =>
    async function* (query, ...rest) {
      const refusal = admit?.(query);

      if (refusal) throw refusal;
      const resolved = await resolving(query);

      for await (const chunk of inner(resolved, ...rest)) {
        after?.(resolved, chunk);
        yield chunk;
      }
    };
  // A lease of its own over the same turns: what Kysely sets on it (the query log) stays on it, and a stream of it tells its lease when it ends. `refusal` returns an error that the lease throws for every statement and stream while it returns one.
  const lease = (ended?: () => void, refusal?: () => Error | undefined): DatabaseConnection => {
    const own = new Map<PropertyKey, unknown>();
    let dead = false;
    // Whether anything but one stream went through the lease: a statement, a second stream, a transaction. Marked in the sender's call chain.
    let carried = false;
    let streamsSent = 0;
    const name = hooks.name ?? 'default';
    const given = () => (dead ? new Error(withCode('D33', leaseEnded(name))) : refusal?.());
    // The lease itself, as the driver knows it: set once the proxy below exists.
    let view!: DatabaseConnection;
    const queuedHere = (query: CompiledQuery) => queued?.(query) ?? queuedBy?.(query, view);
    const gatedExecute: Execute = (query, ...rest) => {
      const refusal = given() ?? queuedBy?.(query, view);

      return refusal ? Promise.reject(refusal) : admitted(query, ...rest);
    };
    const executeQuery = resolvedExecute(gatedExecute);
    // The stream starts here, once however many layers wrap it: a second one on the lease carries more than a stream.
    const starting = () => {
      if (++streamsSent > 1) carried = true;

      return given();
    };
    const streamQuery = resolvedStream(admittedStream(ended, () => !carried, starting, queuedHere));

    view = new Proxy(connection, {
      get(target, property) {
        if (property === UNLOGGED) return unloggedView;
        if (property === LEASE) return lease;
        if (property === EXCLUSIVE)
          return ((work) => {
            carried = true;
            // The group is asked for as a statement of the lease is: its own statements pass none of these checks.
            const group = CompiledQuery.raw('');
            const refusal = given() ?? admit?.(group) ?? queuedHere(group);

            return refusal ? Promise.reject(refusal) : exclusively(unloggedView, work);
          }) satisfies Exclusive;
        if (property === DEMAND) return demanded;
        if (property === DEAD) return () => void (dead = true);
        if (property === CARRY) return () => void (carried = true);
        if (property === CARRIED) return () => carried;
        if (property === 'executeQuery') {
          const send = (own.has(property) ? own.get(property) : executeQuery) as Execute;

          // Before anything of the lease's own (Kysely's query log captured the functions at hand-out): once given up, the connection is another caller's.
          return (query: CompiledQuery, ...rest: unknown[]) => {
            carried = true;
            const refusal = given();

            return refusal ? Promise.reject(refusal) : send(query, ...rest);
          };
        }

        if (property === 'streamQuery') {
          const send = (own.has(property) ? own.get(property) : streamQuery) as Stream;

          return (query: CompiledQuery, ...rest: unknown[]) => {
            const refusal = given();

            if (!refusal) return send(query, ...rest);
            const refused: AsyncIterableIterator<QueryResult<unknown>> = {
              next: () => Promise.reject(refusal),
              return: () => Promise.resolve({ done: true, value: undefined }),
              [Symbol.asyncIterator]: () => refused,
            };

            return refused;
          };
        }

        if (own.has(property)) return own.get(property);
        const value = Reflect.get(target, property, target);

        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(_target, property, value) {
        // Kysely puts its query log around executeQuery and streamQuery this way: resolve outside it, so it logs what ran.
        if (property === 'executeQuery' && typeof value === 'function') own.set(property, resolvedExecute(value as Execute));
        else if (property === 'streamQuery' && typeof value === 'function') own.set(property, resolvedStream(value as Stream));
        else own.set(property, value);

        return true;
      },
    });

    return view;
  };
  const demanded = (applies: () => boolean): (() => void) => {
    demands.add(applies);
    if (applies()) endStreams(true);

    return () => void demands.delete(applies);
  };

  return lease();
}

/**
 * The same connection as a lease of its own: its queries take the same turns, and `ended` is called when a stream of it is ended because
 * another query waits for the connection. Only for a connection {@link serialQueries} made. `refusal` returns an error that the lease throws for every
 * statement and stream while it returns one.
 */
export function leaseOf(
  connection: DatabaseConnection,
  ended: () => void,
  refusal?: () => Error | undefined,
): DatabaseConnection | undefined {
  const lease = (
    connection as unknown as Record<
      symbol,
      ((ended: () => void, refusal?: () => Error | undefined) => DatabaseConnection) | undefined
    >
  )[LEASE];

  return lease?.(ended, refusal);
}

/** Something besides its stream goes through the lease (a transaction began on it): a user who waits for the connection no longer ends its stream. */
export function carryLease(lease: DatabaseConnection): void {
  (lease as unknown as Record<symbol, (() => void) | undefined>)[CARRY]?.();
}

/** Whether anything but one stream went through the lease. */
function leaseCarried(lease: DatabaseConnection): boolean {
  return (lease as unknown as Record<symbol, (() => boolean) | undefined>)[CARRIED]?.() ?? false;
}

/** The lease no longer sends a statement: what it was given is another caller's. */
export function endLease(lease: DatabaseConnection): void {
  (lease as unknown as Record<symbol, (() => void) | undefined>)[DEAD]?.();
}

/**
 * Tells the connection that someone outside its turns waits for it (the lock of a single-connection dialect), so a stream that holds it ends at
 * its next chunk — as long as `applies()` says so when a stream would end. The function returned withdraws the demand.
 */
export function demandConnection(connection: DatabaseConnection, applies: () => boolean = () => true): () => void {
  const demand = (connection as unknown as Record<symbol, ((applies: () => boolean) => () => void) | undefined>)[DEMAND];

  return demand ? demand(applies) : ignore;
}

function streamEnded(name: string): string {
  return (
    `This stream was ended: another query needed the database connection "${name}" that it held, so it was closed after the chunk it ` +
    'was fetching. A stream keeps its connection until you read it to the end or close it. On SQLite, a query that waits for the connection ends a stream that holds its connection of its own and nothing else; a query of the same ' +
    "transaction, or any query on a test's isolated connection on MySQL, ends any stream of it. Read the stream to the end or close it before you send other queries on that " +
    'connection (a commit or rollback of the transaction is one), or send them to another connection. See docs/queries.md#queries-take-turns.'
  );
}

function leaseEnded(name: string): string {
  return (
    `This connection of "${name}" was given up when the stream that held it ended, because another query needed it, so nothing more is ` +
    'sent through it. Read the stream to the end or close it before you send other queries on that connection, or send them to another ' +
    'connection. See docs/queries.md#queries-take-turns.'
  );
}

/** What a statement sent on a released connection is refused with: by the driver's views, and by the MySQL lease beneath them. */
export function leaseReleased(name: string): string {
  return (
    `This statement was sent on a connection of "${name}" after it was released (its transaction committed or rolled back, or its ` +
    'query finished), so it was not sent: the connection may belong to another caller by now. Await every statement before the ' +
    'transaction or callback ends. See docs/transactions.md#await-everything.'
  );
}

function unresolved(name: string, text: string): string {
  if (text.includes(UNWRITTEN)) {
    return (
      `This statement has no text yet: the app's connection writes it for the statement it was given, so this one was not sent on the ` +
      `database connection "${name}". Send that statement itself, not a copy of it, through connections.get() or Database.`
    );
  }

  if (text.includes(SECRET)) {
    return (
      `This query reads a column with secret(), which only the app's connection checks — it was not sent: it runs on the database ` +
      `connection "${name}" without Marmeon's plugins (infrastructure(), withoutPlugins()), which check no column. Name the column ` +
      'there as it is, or build the query on connections.get() or Database. See docs/migrations.md#secret-columns.'
    );
  }

  return (
    "This query loads, counts or filters by relations, leaves out soft-deleted rows or touches a row's timestamps (with(), withCount(), " +
    "whereHas(), withRelation(), withTrashed(), a repository's query(), update() or delete()), which " +
    `only the app's connection resolves — it was not sent: it runs on the database connection "${name}" without Marmeon's plugins ` +
    '(infrastructure(), withoutPlugins()). Build it on connections.get() or Database. See docs/queries.md#relations.'
  );
}

/** One user of a single-connection dialect at a time (Kysely's `ConnectionMutex`). */
class ConnectionLock {
  #held: Promise<void> | undefined;
  #release: (() => void) | undefined;

  /** Whether someone holds the lock, so that the next {@link obtain} waits. */
  get busy(): boolean {
    return this.#held !== undefined;
  }

  async obtain(): Promise<void> {
    while (this.#held) await this.#held;
    this.#held = new Promise((resolve) => (this.#release = resolve));
  }

  /** Resolves once nobody holds the lock. */
  free(): Promise<void> {
    return this.#held ?? Promise.resolve();
  }

  release(): void {
    const release = this.#release;

    this.#held = undefined;
    this.#release = undefined;
    release?.();
  }
}
