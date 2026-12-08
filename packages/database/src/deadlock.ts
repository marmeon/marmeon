/** How many times in all an operation that InnoDB picked as a deadlock victim runs (a claim, a statement, a transaction) before the error is thrown. */
export const DEADLOCK_ATTEMPTS = 3;

/** Whether `error` is InnoDB's deadlock error (errno 1213, SQLSTATE 40001): the transaction, or the single statement, was rolled back, and nothing of it applied. */
export function isDeadlock(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };

  return errno === 1213 && sqlState === '40001';
}

/**
 * Whether `error` is MySQL's refusal to wait for a row lock: `nowait` found the row held (errno 3572), or the wait for it ran out
 * (errno 1205, `innodb_lock_wait_timeout`). Both carry SQLSTATE HY000, which is checked too. With 3572, and with 1205 unless `innodb_rollback_on_timeout` is on, only the
 * statement failed, not the transaction; the caller that owns the transaction rolls it back and tries again later.
 */
export function isLockUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errno, sqlState } = error as { errno?: unknown; sqlState?: unknown };

  return (errno === 3572 || errno === 1205) && sqlState === 'HY000';
}

/** The deadlock errors that ended the isolation transaction of a test (see {@link markEndedIsolation}). */
const ENDED_ISOLATION = new WeakSet<object>();

/** @internal Marks `error`, a deadlock a statement of an isolated connection failed with: InnoDB rolled back the transaction that isolation is, so nothing may run again on it. */
export function markEndedIsolation(error: unknown): void {
  if (isDeadlock(error)) ENDED_ISOLATION.add(error as object);
}

/** Whether `error` is a deadlock whose work may run again: one that did not end the isolation transaction of a test, which a retry would meet as a refusal (D24) instead of the deadlock. */
export function isRetryableDeadlock(error: unknown): boolean {
  return isDeadlock(error) && !ENDED_ISOLATION.has(error as object);
}

/**
 * Runs `run` again, at most {@link DEADLOCK_ATTEMPTS} times in all, while InnoDB picks it as a deadlock victim; any other error, and the
 * last deadlock, is thrown. Only for work that owns its transaction (or is one statement outside any): InnoDB rolls the whole transaction
 * back for a victim, so inside a transaction of the app a retry of the one statement would run on a transaction that no longer exists.
 * A deadlock on an isolated connection (a refresh test) is thrown at once: it ended the test's isolation.
 */
export async function retryDeadlock<R>(run: () => Promise<R>): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isRetryableDeadlock(error) || attempt >= DEADLOCK_ATTEMPTS) throw error;
    }
  }
}
