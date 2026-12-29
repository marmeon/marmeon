import type { DatabaseConnection, IsolationLevel, Kysely, QueryExecutor, Transaction } from 'kysely';
import { transactionOf } from '@marmeon/core/internal';
import type { Connections } from './connections.ts';
import { drivers, tokens } from './connection-key-state.ts';
import { beganIsolation, canonicalConnection } from './driver.ts';
import { heldConnection, provideUnlessFinished, refusalOf } from './handle-guard.ts';

/** Per handle: the key promise. Kept so that callers that chain on it keep their order. */
const keys = new WeakMap<object, Promise<object>>();

export const REFUSED =
  'The value is no Kysely transaction: it hands out no connection, so its statements cannot be ordered with the other writes on that transaction.';

/**
 * An opaque key for the physical connection a transaction runs on: the same object for the transaction, for every handle derived from it
 * (`withSchema()`, `withPlugin()`, `withoutPlugins()`, `withTables()` …) and for a savepoint transaction on that connection, another for a
 * transaction on another connection and for the next transaction the pool gives the same connection. Code that orders its statements on a transaction keys by this, not by the handle: a derived handle is a new
 * object on the same connection.
 *
 * It sends no statement. On its first call for a handle it waits for a statement that runs on the handle at that moment. A value that is no transaction is refused
 * before anything is asked of it: a plain connection would take a connection from the pool, and on SQLite wait for the transaction of its own
 * call chain. An ended transaction is refused (the `trx` of `connections.transaction()` with `TransactionFinishedError`, a handle of your own
 * with the error of Kysely), also for a handle that got its key while the transaction was open: the
 * handle is asked again each time, since a pooled connection is by then another transaction's. The promise of an accepted handle is kept, and
 * is the same for every call while the transaction is open. A rejected promise is dropped once it has settled.
 * @internal
 */
export function transactionConnectionKey(handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>): Promise<object> {
  const kept = typeof handle === 'object' && handle !== null ? keys.get(handle) : undefined;

  if (kept !== undefined) {
    const ended = endedWith(handle);

    if (ended === undefined) return kept;
    keys.delete(handle);

    return Promise.reject(ended.error);
  }

  const promise = find(handle);

  if (typeof handle === 'object' && handle !== null) {
    keys.set(handle, promise);
    promise.catch(() => {
      if (keys.get(handle) === promise) keys.delete(handle);
    });
  }

  return promise;
}

/**
 * Whether Kysely refuses the handle at once: it throws, before anything else, on a transaction that is committed or rolled back. Kysely offers
 * no state to read for that, so the executor is asked for a connection and the answer is not waited for. It sends no statement.
 */
function endedWith(handle: Pick<Transaction<any>, 'getExecutor'>): { readonly error: unknown } | undefined {
  const executor = handle.getExecutor();

  try {
    void Promise.resolve(executor.provideConnection(async (held) => held)).catch(() => {});
  } catch (error) {
    return { error: refusalOf(executor) ?? error };
  }

  return undefined;
}

function find(handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>): Promise<object> {
  // Kysely throws at once on an ended transaction: the `then` turns that into a rejection.
  return Promise.resolve()
    .then(() => provideUnlessFinished(executorOf(handle), async (held) => held))
    .then((held) => {
      if (typeof held !== 'object' || held === null) throw new TypeError(REFUSED);

      return tokenOf(held);
    });
}

/**
 * The executor of a Kysely transaction, after the checks that keep a value that is no transaction from taking a connection: a non-null
 * object, `isTransaction === true`, a `getExecutor` and a `provideConnection`. Throws a `TypeError` otherwise.
 * @internal
 */
export function executorOf(
  handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>,
): Pick<QueryExecutor, 'provideConnection'> {
  if (typeof handle !== 'object' || handle === null || handle.isTransaction !== true || typeof handle.getExecutor !== 'function')
    throw new TypeError(REFUSED);
  const executor = handle.getExecutor();

  if (typeof executor?.provideConnection !== 'function') throw new TypeError(REFUSED);

  return executor;
}

/** The key of the physical connection `held` is (or wraps), made on first use. */
function tokenOf(held: DatabaseConnection): object {
  const connection = canonicalConnection(held);
  let token = tokens.get(connection);

  if (token === undefined) {
    token = Object.freeze({});
    tokens.set(connection, token);
  }

  return token;
}

const NO_CONNECTION = 'The transaction of this call chain has no connection yet, so the queue cannot order its writes on it.';

/**
 * The key of the physical connection of the innermost open `connections.transaction()` of the connection `name` in the current call chain, or
 * `undefined` outside one. A transaction whose level has ended on the driver's side counts as finished, also before its callback has returned.
 * It is the key {@link transactionConnectionKey} gives for the `trx` of that transaction, for every handle derived from it and for a savepoint
 * transaction on that connection (a nested `transaction()` runs on the connection of the outer one), so code that writes through the
 * transaction of the call chain orders itself with code that writes through a `trx`. A new transaction that the pool gives the same connection
 * gets a new key: the driver forgets the old one at the final release.
 *
 * It sends no statement and waits for none. It throws `TransactionFinishedError` when the transaction of the call chain has finished or is
 * ending, and a `TypeError` for a transaction that holds no connection, so that a write never runs unordered inside a transaction.
 * @internal
 */
export function ambientConnectionKey(connections: Pick<Connections, 'openTransactionFrame'>, name: string): object | undefined {
  const frame = connections.openTransactionFrame(name);

  if (frame === undefined) return undefined;
  const { resource } = frame;

  if (typeof resource !== 'object' || resource === null) throw new TypeError(NO_CONNECTION);

  // The frame's resource is the connection the driver acquired for the transaction.
  return tokenOf(resource as DatabaseConnection);
}

/**
 * The isolation level the outermost transaction of `handle` asked for with its `begin`, or `undefined` when it asked for none or no
 * Marmeon driver owns its connection. A savepoint keeps the level of its outermost transaction. It is the level asked for, not the
 * server's view: the server runs it except under `isolate()` (a test's transaction, where the app's outermost one is a savepoint) and on
 * SQLite (`begin immediate` ignores it); without one the level is the session's, which is not known. It sends no statement. An ended
 * transaction is refused (the `trx` of `connections.transaction()` with `TransactionFinishedError`, a handle of your own with the error of
 * Kysely), a value that is no transaction with a `TypeError`.
 * @internal
 */
export async function transactionIsolation(
  handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>,
): Promise<IsolationLevel | undefined> {
  const held = await provideUnlessFinished(executorOf(handle), async (connection) => connection);

  if (typeof held !== 'object' || held === null) throw new TypeError(REFUSED);

  return beganIsolation(held);
}

/**
 * The isolation level the outermost transaction of the innermost open `connections.transaction()` of the connection `name` in the current
 * call chain asked for with its `begin`, or `undefined` when it asked for none or no transaction is open. Same meaning as
 * {@link transactionIsolation}: the level asked for, never the server's view.
 * @internal
 */
export function ambientTransactionIsolation(
  connections: Pick<Connections, 'openTransactionFrame'>,
  name: string,
): IsolationLevel | undefined {
  const frame = connections.openTransactionFrame(name);
  const resource = frame?.resource;

  if (typeof resource !== 'object' || resource === null) return undefined;

  return beganIsolation(resource as DatabaseConnection, frame);
}

/**
 * SECURITY: whether a statement on `db` runs in the transaction of every one of `others`, the handles of transactions. `metadata` is that of
 * `db`. A part of another transaction would read, or decide a write, outside of it. It waits for nothing, so that the statement keeps its place
 * among those that are not awaited: what cannot be told is `false`, as is a transaction that has ended (one of `connections.transaction()` throws its own error).
 *
 * A handle that is open holds its connection, so two open ones on one connection are in one transaction of the database.
 * @internal
 */
export function runsWith(db: Kysely<any>, metadata: object, others: readonly Kysely<any>[]): boolean {
  const own = transactionConnection(db, metadata);

  return own !== undefined && others.every((other) => connectionOf(other) === own);
}

/** The connection of the transaction a statement on `db` runs in, or `undefined` when it runs in none. */
function transactionConnection(db: Kysely<any>, metadata: object): object | undefined {
  if (db.isTransaction) return connectionOf(db);
  const root = drivers.get(metadata);
  const resource = root && transactionOf(root.driver)?.resource;

  if (typeof resource !== 'object' || resource === null) return undefined;

  // The handle of a `db.connection()` stays on its connection: it is in the transaction of the call chain only where it was taken inside it.
  return db.getExecutor() === root?.executor || connectionOf(db) === resource ? resource : undefined;
}

function connectionOf(handle: Kysely<any>): object | undefined {
  const held = heldConnection(handle);

  return held && canonicalConnection(held);
}
