import { runInSavepoint } from '@marmeon/core/internal';
import type { Transaction } from 'kysely';
import { executorOf, REFUSED } from './connection-key.ts';
import { openTransactionLevel, type TransactionLevel } from './driver.ts';
import { provideUnlessFinished } from './handle-guard.ts';

const NONE = Symbol('no level');

/**
 * Runs `work` in a savepoint level of the transaction `handle` belongs to. The `MarmeonDriver` of that transaction's connection owns and
 * records the level, so a commit of the transaction (or of a level below the work) never commits part of the work: it finds the level
 * running, sends nothing, throws `TransactionError` D24 and rolls back, and the work rejects. A rollback of the transaction throws no D24;
 * what the work sends after it is refused. When `work` returns, the level is released; when it throws, only its own statements are rolled back.
 *
 * A transaction opened beside the work, from outside it, is refused with a `TransactionError` before it sends anything, and so is a work started
 * beside a nested `transaction()` it was not started in, or beside a running `db.transaction()` or `db.startTransaction()` it is not part of. What the work itself starts belongs to it.
 *
 * The statements of `work` go through the caller's own handle. A handle that no Marmeon driver owns runs `otherwise` instead: Marmeon cannot see
 * or refuse its commit. A transaction that has ended is refused before anything is sent (the `trx` of `connections.transaction()` with
 * `TransactionFinishedError`, a handle of your own with the error of Kysely), and one that ended on the
 * driver's side before the savepoint was set with `TransactionError`; in both, neither `work` nor `otherwise` runs. A value that is no
 * transaction is refused with a `TypeError` before anything is asked of it. `work` must not wait for the transaction around it to end.
 *
 * Inside `connections.transaction()`, after-commit and after-rollback work registered inside `work` waits for the level: it is dropped, or
 * run, when the level rolls back. Inside a `db.transaction()` or `startTransaction()` of your own, the work waits for that one too: its rollback drops after-commit work and defers after-rollback work until the outermost transaction has ended (`docs/transactions.md#after-a-rollback`). A handle
 * that no Marmeon driver owns holds nothing back (`otherwise` runs as it is). A level for a transaction of `connections.transaction()` that is started from a
 * call chain outside that transaction's callback is refused with a `TransactionError` before it sends anything.
 * @internal
 */
export function withinTransactionLevel<R>(
  handle: Pick<Transaction<any>, 'isTransaction' | 'getExecutor'>,
  work: () => Promise<R>,
  otherwise: () => Promise<R>,
): Promise<R> {
  // The connection is asked for in the tick of the call, so the level waits in the queue of the handle ahead of a commit() called right after.
  // The executor of the promise turns a synchronous throw into a rejection.
  return new Promise<TransactionLevel | typeof NONE>((resolve) =>
    resolve(
      provideUnlessFinished(executorOf(handle), async (held) => {
        if (typeof held !== 'object' || held === null) throw new TypeError(REFUSED);

        // Synchronously, right after the state check of Kysely: the transaction cannot end and hand its connection on before the level is asked for.
        return openTransactionLevel(held) ?? NONE;
      }),
    ),
  ).then((level) => (level === NONE ? otherwise() : runInSavepoint(level.host, () => level.run(work), level.holds)));
}
