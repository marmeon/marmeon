import type { Connections } from '@marmeon/database';

/** Whether the stores on `connections` run on MySQL, whose statements differ from the other drivers' where this package says so. */
export function onMysql(connections: Connections): boolean {
  return connections.options().driver === 'mysql';
}

/** How many times in all an operation that InnoDB picked as a deadlock victim runs before the error is thrown. */
const DEADLOCK_ATTEMPTS = 3;

// `isDeadlock` is repeated in the queue and cache packages.
/** Whether `error` is InnoDB's deadlock error (errno 1213, SQLSTATE 40001): the transaction, or the single statement, was rolled back, and nothing of it applied. */
export function isDeadlock(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };
  return errno === 1213 && sqlState === '40001';
}

/**
 * Runs `run` again, at most three times in all, while InnoDB picks it as a deadlock victim; any other error, and the last deadlock, is thrown.
 * Only for work that owns its transaction: InnoDB rolls the whole transaction back for a victim, so inside a transaction of the app a retry of
 * one statement would run on a transaction that no longer exists.
 */
async function retryDeadlock<R>(run: () => Promise<R>): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isDeadlock(error) || attempt >= DEADLOCK_ATTEMPTS) throw error;
    }
  }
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
 * On MySQL it is the outermost transaction and runs at READ COMMITTED, so that the claim's re-read of the account is a fresh read, never the
 * snapshot an earlier read of a REPEATABLE READ transaction took. The methods that call it refuse inside a transaction before they do anything; this check is the backstop. On the other drivers it is `Connections.transaction()`.
 */
export async function claimTransaction<R>(connections: Connections, work: () => Promise<R>): Promise<R> {
  if (!onMysql(connections)) return connections.transaction(work);
  refuseInTransaction(connections, 'Storing something for the signed-in account');
  return connections.transaction(work, { isolationLevel: 'read committed' });
}

/**
 * Throws, on MySQL, when a transaction is open: for a method that claims the signed-in account and must refuse before it does anything else (a password check, a throttle, a
 * challenge, a new session key). `method` names it in the message, as `SocialAccounts.link()` does.
 */
export function refuseInTransaction(connections: Connections, method: string): void {
  if (onMysql(connections) && connections.inTransaction()) {
    throw new Error(`${method} must run outside a database transaction on MySQL: its check of the account would read the snapshot of the transaction that is open, where a session that ended since is still valid.`);
  }
}

/**
 * A transaction for work that decides with locking reads, without a retry (its work has effects of its own). On MySQL it runs at READ COMMITTED when it is the outermost one; inside a
 * transaction of the app it joins it as a savepoint. On the other drivers it is `Connections.transaction()`.
 */
export function readCommittedTransaction<R>(connections: Connections, work: () => Promise<R>): Promise<R> {
  if (onMysql(connections) && !connections.inTransaction()) return connections.transaction(work, { isolationLevel: 'read committed' });
  return connections.transaction(work);
}

/** MySQL compares a number with text as numbers (`'05'` equals `5`): a value that names a row by text is refused unless it is text. The other drivers compare by type. */
export function textKey(connections: Connections, value: unknown, what: string): void {
  if (onMysql(connections) && typeof value !== 'string') throw new TypeError(`${what} must be a string, not ${value === null ? 'null' : typeof value}: MySQL compares a number with text as a number, and would match other rows.`);
}
