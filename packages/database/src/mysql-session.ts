import { withCode } from '@marmeon/core/internal';
import type { MysqlPool, MysqlPoolConnection } from 'kysely';
import { DatabaseConnectionError } from './driver.ts';
import { LeasedConnection, type LeaseContext, type SetUp } from './mysql-lease.ts';

/** How long a connection may take to open, or to be waited for, when nothing says otherwise. */
export const CONNECT_TIMEOUT_MS = 10_000;

/** What a caller is told when no connection came within the connect timeout: the pool was full, or opening and setting one up took too long. */
export const NO_FREE_CONNECTION =
  'no free connection within the connect timeout (the pool is full, or opening a connection took too long); raise poolMax or shorten transactions';

export interface GuardedPoolOptions {
  /** The connection's name, for the message of a refusal (default `default`). */
  name?: string;
  /** How long a caller waits for a connection, a new one opened and set up included (default {@link CONNECT_TIMEOUT_MS}; 0: no limit). */
  connectTimeoutMs?: number;
  /** An idle pooled connection failed. Without a listener `mysql2` emits an unhandled 'error' event the second time, which ends the process. */
  onIdleError?: (error: Error) => void;
  /** The most connections the pool beneath opens (its `connectionLimit`): callers beyond it wait here, in the order they came. */
  poolMax: number;
  /** How a `bigint` parameter is sent: as a typed 64-bit integer, unsigned when `unsigned` is set (`mysql2`'s `TypedParameter.LONGLONG`). */
  integer: (value: bigint, unsigned: boolean) => unknown;
}

/**
 * Wraps a `mysql2` pool so that every connection it hands out was checked first: on its first use the session is set up (UTF-8, the
 * binary collation, `SQL_MODE` (mysql-lease.ts), UTC) and read back, and a server that is not MySQL 8.4 or newer, or a session that did not take the
 * setting, is refused with D28 and destroyed. A statement with parameters is prepared on the server and executed with the values, so a
 * value is never part of the text MySQL parses, whatever the session's mode or character set; a statement without parameters goes over
 * the text protocol. The parameters are checked against the types SQLite accepts first. A connection goes back to the pool reset
 * (`COM_RESET_CONNECTION`), set up again and read in full. Inside a lease an answer that reports `NO_BACKSLASH_ESCAPES` or another client
 * character set than `utf8mb4` makes every later statement of the lease fail with D28, nothing sent: Kysely writes names and JSON paths
 * into the text; see `docs/database.md#mysql`. A transaction that MySQL ended (an implicit commit, a deadlock, a lock wait timeout) refuses every
 * later statement and its commit with D24, nothing sent, until it is rolled back; after an answer that says nothing of the transaction (rows of a
 * statement that is not a plain read, an error) the next statement asks first. See `docs/transactions.md#on-mysql`.
 *
 * Statements are not queued here: the pool is reached only through `Connections`, whose connections run one statement at a time
 * (`serialQueries`), and `mysql2` queues the reset of the way back behind the last statement.
 */
export function guardedPool(pool: MysqlPool, options: GuardedPoolOptions): MysqlPool {
  const name = options.name ?? 'default';
  const timeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const context: LeaseContext = { name, timeoutMs: timeout, integer: options.integer, onIdleError: options.onIdleError };
  /** What the pool has set up: a guarded connection is never set up again, however often the pool hands it out. */
  const connections = new WeakMap<object, LeasedConnection>();
  /**
   * The callers wait for a connection here and not in `mysql2`'s queue, where a caller that timed out would stay and take a connection
   * nobody uses. A lease holds one of `poolMax` slots from the call of `getConnection` until the connection is back or gone; a slot goes to
   * the first caller that still waits, so `mysql2` always has a free connection or room for a new one when it is asked.
   */
  let leases = 0;
  const waiters: Array<{ grant: () => void; fail: (error: Error) => void }> = [];
  /** Set by `end()`: the callers that wait are refused, and so is every later one. */
  let closed = false;
  const closedError = () => new DatabaseConnectionError(withCode('D11', `The MySQL connection "${name}" is closed.`));

  return {
    getConnection(callback) {
      let settled = false;
      let current: MysqlPoolConnection | undefined;
      let queued: { grant: () => void; fail: (error: Error) => void } | undefined;

      if (closed) return callback(closedError(), undefined as never);
      let held = false;
      /** Gives this caller's slot to the first one that waits; once. */
      const giveSlot = () => {
        if (!held) return;
        held = false;
        leases -= 1;
        waiters.shift()?.grant();
      };
      const timer =
        timeout > 0
          ? setTimeout(() => {
              settled = true;
              if (queued) waiters.splice(waiters.indexOf(queued), 1);
              // The slot is free from now on, also while `pool.getConnection` has not answered: a late connection is released at once, below, and
              // `mysql2`'s own limit still bounds the connections that exist.
              current?.destroy(); // set up for too long
              giveSlot();
              callback(new Error(NO_FREE_CONNECTION), undefined as never);
            }, timeout)
          : undefined;
      const connect = () => {
        queued = undefined;
        held = true;
        leases += 1;
        pool.getConnection((error, raw) => {
          if (settled) {
            // Too late: nobody waits for it any more, and its slot was given back when the caller timed out. A connection set up before is
            // not lent this time, so its replaced release would do nothing.
            if (!error) {
              const known = connections.get(raw);

              if (known) known.giveBackUnlent();
              else raw.release();
            }

            return;
          }

          if (error) {
            clearTimeout(timer);
            settled = true;
            giveSlot();

            return callback(error, undefined as never);
          }

          current = raw;
          const known = connections.get(raw);

          void (known ? Promise.resolve<SetUp>({ ok: true, connection: known }) : LeasedConnection.open(raw, context)).then(
            (set) => {
              if (set.ok) connections.set(raw, set.connection);
              if (settled) return;
              clearTimeout(timer);
              settled = true;
              if (!set.ok) {
                giveSlot();

                return callback(set.error, undefined as never);
              }

              set.connection.lend(giveSlot);
              callback(null, raw);
            },
          );
        });
      };

      if (leases < options.poolMax) connect();
      else {
        waiters.push(
          (queued = {
            grant: connect,
            fail: (error) => {
              clearTimeout(timer);
              settled = true;
              queued = undefined;
              callback(error, undefined as never);
            },
          }),
        );
      }
    },
    end: (callback) => {
      closed = true;
      // The callers that wait here are not in the pool beneath: nobody else would answer them.
      const error = closedError();

      for (const waiter of waiters.splice(0)) waiter.fail(error);
      pool.end(callback);
    },
  };
}
