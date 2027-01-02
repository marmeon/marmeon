import { inTransaction } from '@marmeon/core';
import type { Connections } from '@marmeon/database';
import { retryDeadlock } from '@marmeon/database/internal';

/** Whether the stores on `connections` run on MySQL, whose statements differ from the other drivers' where this package says so. */
export function onMysql(connections: Connections): boolean {
  return connections.options().driver === 'mysql';
}

/**
 * Runs `work` in a transaction on MySQL, a store's own where it can be: at READ COMMITTED (InnoDB then locks only the rows a locking read
 * matched, where REPEATABLE READ locks the gaps of an index range as well, and a plain read sees what is committed now, not what the
 * transaction's first read saw), and again after a deadlock. Inside a transaction of the app the work joins it as a savepoint: the level is the
 * app's to choose, and a retry would run on a transaction that is gone, so a read that decides after a lock is a locking read there.
 */
export function mysqlTransaction<R>(connections: Connections, work: () => Promise<R>): Promise<R> {
  if (connections.inTransaction()) return connections.transaction(work);

  return retryDeadlock(() => connections.transaction(work, { isolationLevel: 'read committed' }));
}

/**
 * The transaction in which a package stores something for the signed-in account: `work` claims the account first (`CLAIM_ACCOUNT`), then writes.
 * It is the outermost transaction on every driver, at READ COMMITTED on Postgres and MySQL (SQLite has one writer and ignores levels), so that the claim's re-read of the account is a fresh read.
 * The callers refuse inside a transaction before they do anything, and this function refuses as well, as the backstop.
 * `rerun` concerns MySQL only: with `rerun: true` the transaction runs again, up to three times in all, when InnoDB picks it as a
 * deadlock victim; only for `work` that writes nothing but the database, since a rerun repeats everything else it does. Without it (the default, so that a new caller fails closed) the deadlock error
 * reaches the caller after one attempt: `work` that calls code of the app (a handler) must not run twice.
 */
export async function claimTransaction<R>(
  connections: Connections,
  work: () => Promise<R>,
  options: { readonly rerun?: boolean } = {},
): Promise<R> {
  refuseInTransaction('Storing something for the signed-in account');
  const run = () => connections.transaction(work, { isolationLevel: 'read committed' });

  return options.rerun === true && onMysql(connections) ? retryDeadlock(run) : run();
}

const SESSION_REASON =
  'its check that the session still stands holds only in a transaction of its own, and what it stored could stay although the session had ended';

/**
 * Throws when a transaction of the call chain is open, on every driver and on any connection (the accounts may live on another one than the stores). A claim holds until
 * the commit of its own transaction only: in an open one it can read an older snapshot, and the check after the commit that most callers make (not `EmailChange.request()`) would run before
 * the outer commit, so a session that ends in between would keep what was stored. For a method whose check holds only in a
 * transaction of its own or after its commit, and that must refuse before it does anything else (a password check, a throttle, a challenge, a new session key). `method` names it in the
 * message; `reason` replaces the session's for a check that is about something else.
 */
export function refuseInTransaction(method: string, reason = SESSION_REASON): void {
  if (inTransaction()) {
    throw new Error(
      `${method} must run outside a database transaction: ${reason}. Call it before the transaction begins or after it has ended; see docs/authentication.md#inside-a-transaction-of-your-own.`,
    );
  }
}

/**
 * A transaction for work that decides with locking reads, without a retry (its work has effects of its own). On MySQL it runs at READ COMMITTED when it is the outermost one; inside a
 * transaction of the app it joins it as a savepoint. On the other drivers it is `Connections.transaction()`.
 */
export function readCommittedTransaction<R>(connections: Connections, work: () => Promise<R>): Promise<R> {
  if (onMysql(connections) && !connections.inTransaction())
    return connections.transaction(work, { isolationLevel: 'read committed' });

  return connections.transaction(work);
}

/** MySQL compares a number with text as numbers (`'05'` equals `5`): a value that names a row by text is refused unless it is text. The other drivers compare by type. */
export function textKey(connections: Connections, value: unknown, what: string): void {
  if (onMysql(connections) && typeof value !== 'string')
    throw new TypeError(
      `${what} must be a string, not ${value === null ? 'null' : typeof value}: MySQL compares a number with text as a number, and would match other rows.`,
    );
}
