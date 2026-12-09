import type { Transaction } from 'kysely';
import { canonicalConnection } from './driver.ts';

/** Per handle: the key promise. Kept so that callers that chain on it keep their order. */
const keys = new WeakMap<object, Promise<object>>();
/** Per physical connection: the opaque key. The caller never holds the connection itself, so it cannot execute on it past the driver's seals. */
const tokens = new WeakMap<object, object>();

const REFUSED =
  'The value is no Kysely transaction: it hands out no connection, so its statements cannot be ordered with the other writes on that transaction.';

/**
 * An opaque key for the physical connection a transaction runs on: the same object for the transaction, for every handle derived from it
 * (`withSchema()`, `withPlugin()`, `withoutPlugins()`, `withTables()` …) and for a savepoint transaction on that connection, another for a
 * transaction on another connection. Code that orders its statements on a transaction keys by this, not by the handle: a derived handle is a new
 * object on the same connection.
 *
 * It sends no statement. On its first call for a handle it waits for a statement that runs on the handle at that moment. A value that is no transaction is refused
 * before anything is asked of it: a plain connection would take a connection from the pool, and on SQLite wait for the transaction of its own
 * call chain. An ended transaction is refused with the error of Kysely, also for a handle that got its key while the transaction was open: the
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
  try {
    void Promise.resolve(handle.getExecutor().provideConnection(async (held) => held)).catch(() => {});
  } catch (error) {
    return { error };
  }

  return undefined;
}

function find(handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>): Promise<object> {
  if (typeof handle !== 'object' || handle === null || handle.isTransaction !== true || typeof handle.getExecutor !== 'function')
    return Promise.reject(new TypeError(REFUSED));

  // Kysely throws at once on an ended transaction: the `then` turns that into a rejection.
  return Promise.resolve()
    .then(() => {
      const executor = handle.getExecutor();

      if (typeof executor?.provideConnection !== 'function') throw new TypeError(REFUSED);

      return executor.provideConnection(async (held) => held);
    })
    .then((held) => {
      if (typeof held !== 'object' || held === null) throw new TypeError(REFUSED);
      const connection = canonicalConnection(held);
      let token = tokens.get(connection);

      if (token === undefined) {
        token = Object.freeze({});
        tokens.set(connection, token);
      }

      return token;
    });
}
