import { AsyncLocalStorage } from 'node:async_hooks';
import { ControlledTransactionBuilder, TransactionBuilder } from 'kysely';

/**
 * The mark of one `execute()`: the call chain of a `db.transaction()` callback, whose `parent` is the mark of the callback it was started in, if any.
 * A `db.startTransaction()` makes a claimed one, so nothing can take it.
 *
 * @internal
 */
export interface CallbackMark {
  /** The nearest mark of the callbacks around it that has not finished: a finished one is skipped, so no chain outlives its transactions. */
  parent: CallbackMark | undefined;
  claimed: boolean;
  /** Its `execute()` settled: no lease of it runs any more. */
  finished: boolean;
}

// One store per process, so two evaluations of this module (Vitest, a bundle with two copies) share it.
const STORE_KEY = Symbol.for('marmeon.database.transactionCallbacks');
const WRAPPED_KEY = Symbol.for('marmeon.database.transactionCallbacks.wrapped');
const globals = globalThis as { [STORE_KEY]?: AsyncLocalStorage<CallbackMark> };
const store = (globals[STORE_KEY] ??= new AsyncLocalStorage<CallbackMark>());

/** The nearest mark at or above `mark` that has not finished; every unfinished mark on the way is re-pointed past the finished ones. */
function unfinished(mark: CallbackMark | undefined): CallbackMark | undefined {
  while (mark?.finished) mark = mark.parent;
  for (let current = mark; current; current = current.parent)
    while (current.parent?.finished) current.parent = current.parent.parent;

  return mark;
}

/**
 * Wraps `execute` of `prototype` once; `claimed` is the state of the mark the wrapper runs it under. A callback (the first argument, when it is a
 * function) claims the mark before it runs: Kysely begins before it calls the callback, so a begin inside the callback is never the begin of this
 * `execute()`, and a lease an unwrapped Kysely copy begins there must not take the mark for its own.
 */
function wrap(prototype: { execute: (...args: any[]) => Promise<unknown> }, claimed: boolean): void {
  if ((prototype.execute as { [WRAPPED_KEY]?: true })[WRAPPED_KEY]) return;
  const original = prototype.execute;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const mark: CallbackMark = { parent: unfinished(store.getStore()), claimed, finished: false };
    const callback = args[0];

    if (typeof callback === 'function')
      args[0] = function (this: unknown, ...inner: unknown[]) {
        mark.claimed = true;

        return callback.apply(this, inner);
      };

    return store
      .run(mark, () => original.apply(this, args))
      .finally(() => {
        mark.finished = true;
      });
  };

  Object.defineProperty(wrapped, WRAPPED_KEY, { value: true });
  prototype.execute = wrapped;
}

/*
 * Kysely runs the callback of `db.transaction().execute(callback)` in the caller's call chain, so the driver cannot tell
 * work inside that callback from work beside it. The whole `execute()` therefore runs inside `store.run()` with a fresh
 * mark: the callback and everything it starts carry it, and `run()` restores the caller's store when it returns, so the
 * mark never reaches the caller's chain. `enterWith()` inside the driver's `beginTransaction` would not do: on a
 * `db.connection()` handle Kysely begins synchronously from the caller, and the mark would then leak into the caller's own
 * chain, where work beside the transaction would read as work inside it (a fail-open). Keep this when shortening.
 */
wrap(TransactionBuilder.prototype as never, false);
// A `db.startTransaction()` has no callback, so its begin must never claim the mark of a Kysely transaction around it that no Marmeon lease
// began (another Kysely instance): it would record that transaction's callback as its own and let work beside it pass as "inside".
wrap(ControlledTransactionBuilder.prototype as never, true);

/**
 * Runs `work` as the callback of a `db.transaction()` would run: in a call chain with a mark of its own. For tests that drive the driver without
 * Kysely and begin a lease inside another lease's callback.
 *
 * @internal
 */
export function runAsCallback<T>(work: () => T): T {
  return store.run({ parent: unfinished(store.getStore()), claimed: false, finished: false }, work);
}

/**
 * The mark of the innermost running `db.transaction()` callback chain, when no begin has claimed it yet; `undefined` otherwise.
 *
 * @internal
 */
export function claimCallbackMark(): CallbackMark | undefined {
  const mark = store.getStore();

  if (mark === undefined || mark.claimed || mark.finished) return undefined;

  mark.claimed = true;

  return mark;
}

/**
 * Whether the current call chain runs inside the `db.transaction()` callback that `mark` belongs to, or inside one nested in it.
 *
 * @internal
 */
export function insideCallback(mark: CallbackMark): boolean {
  for (let current = store.getStore(); current !== undefined; current = current.parent) {
    if (current === mark) return true;
  }

  return false;
}

/**
 * The innermost mark of the current call chain, claimed or not.
 *
 * @internal
 */
export function currentCallbackMark(): CallbackMark | undefined {
  return store.getStore();
}
