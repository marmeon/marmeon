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
 * As the outermost transaction it runs at READ COMMITTED on Postgres and MySQL (SQLite has one writer and ignores levels), so that the claim's re-read of the account is a fresh read, never the
 * snapshot an earlier read of a REPEATABLE READ (or SERIALIZABLE) transaction took. On MySQL the methods that call it refuse inside a transaction before they do anything, and this
 * function refuses as well, as the backstop. On MySQL the transaction is always the outermost one, so with `rerun: true` it runs again, up to three times in all, when InnoDB picks it as a
 * deadlock victim; only for `work` that writes nothing but the database, since a rerun repeats everything else it does. Without it (the default, so that a new caller fails closed) the deadlock error
 * reaches the caller after one attempt: `work` that calls code of the app (a handler) must not run twice. On the other drivers, inside an open transaction the work joins it as a savepoint at that transaction's level (so a claim inside a
 * repeatable-read or serializable transaction of the app reads that snapshot); only `SocialAccounts.link()` refuses there too.
 */
export async function claimTransaction<R>(
  connections: Connections,
  work: () => Promise<R>,
  options: { readonly rerun?: boolean } = {},
): Promise<R> {
  if (!onMysql(connections)) {
    return connections.inTransaction()
      ? connections.transaction(work)
      : connections.transaction(work, { isolationLevel: 'read committed' });
  }

  refuseInTransaction(connections, 'Storing something for the signed-in account');
  const run = () => connections.transaction(work, { isolationLevel: 'read committed' });

  return options.rerun === true ? retryDeadlock(run) : run();
}

/**
 * Throws, on MySQL, when a transaction is open: for a method that claims the signed-in account and must refuse before it does anything else (a password check, a throttle, a
 * challenge, a new session key). `method` names it in the message, as `SocialAccounts.link()` does.
 */
export function refuseInTransaction(connections: Connections, method: string): void {
  if (onMysql(connections) && connections.inTransaction()) {
    throw new Error(
      `${method} must run outside a database transaction on MySQL: its check of the account would read the snapshot of the transaction that is open, where a session that ended since is still valid.`,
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
