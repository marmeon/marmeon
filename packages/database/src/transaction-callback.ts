import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ConnectionBuilder,
  ControlledTransaction,
  ControlledTransactionBuilder,
  TransactionBuilder,
  type QueryExecutor,
} from 'kysely';
import { guardHandle, tellsConnection } from './handle-guard.ts';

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
  /** It is the mark of a `db.startTransaction()`. */
  controlled: boolean;
  /** Its `execute()` settled: no lease of it runs any more. */
  finished: boolean;
  /** Set by the driver when the begin of this mark opened a level: called when the callback has settled, before Kysely ends the level. */
  settled?: () => void;
}

// One store per process, so two evaluations of this module (Vitest, a bundle with two copies) share it.
const STORE_KEY = Symbol.for('marmeon.database.transactionCallbacks');
const WRAPPED_KEY = Symbol.for('marmeon.database.transactionCallbacks.wrapped');
const globals = globalThis as { [STORE_KEY]?: AsyncLocalStorage<CallbackMark> };
const store = (globals[STORE_KEY] ??= new AsyncLocalStorage<CallbackMark>());

/**
 * One `commit()` of a `db.startTransaction()` under way. It has no callback that settles: a unit that rolls back from the call of `execute()`
 * until the commit reaches the driver is noted here, also one that was only waiting its turn on the handle when `execute()` was called.
 *
 * @internal
 */
export interface ControlledCommit {
  readonly lost: Array<{ readonly connection: object; readonly level: number }>;
}

// One per process, as the store above: two copies of the module count and see the same commits.
const COMMITS_KEY = Symbol.for('marmeon.database.controlledCommits');
const shared = globalThis as {
  [COMMITS_KEY]?: { current: AsyncLocalStorage<ControlledCommit>; underWay: Set<ControlledCommit> };
};
const commits = (shared[COMMITS_KEY] ??= { current: new AsyncLocalStorage(), underWay: new Set() });

/** The `commit()` of a `db.startTransaction()` the current call chain runs, if it runs one. @internal */
export function controlledCommit(): ControlledCommit | undefined {
  return commits.current.getStore();
}

/** Notes a unit of `level` that rolled back: every commit under way is told. @internal */
export function unitRolledBack(connection: object, level: number): void {
  for (const commit of commits.underWay) commit.lost.push({ connection, level });
}

/** The nearest mark at or above `mark` that has not finished; every unfinished mark on the way is re-pointed past the finished ones. */
function unfinished(mark: CallbackMark | undefined): CallbackMark | undefined {
  while (mark?.finished) mark = mark.parent;
  for (let current = mark; current; current = current.parent)
    while (current.parent?.finished) current.parent = current.parent.parent;

  return mark;
}

/**
 * Runs a callback that Kysely gave `handle`, and ends what holds the queue of that handle once it has settled, however it did. Kysely waits for
 * an open stream or `startTransaction()` of the handle before it ends its transaction or gives its connection back (see {@link guardHandle}).
 */
async function whileHeld(
  handle: { getExecutor(): QueryExecutor },
  callback: () => unknown,
  mark?: CallbackMark,
): Promise<unknown> {
  const { promise, resolve } = Promise.withResolvers<void>();

  guardHandle(handle, promise, () => store.getStore()?.controlled === true);
  try {
    return await callback();
  } finally {
    // In this order: what runs above the level is recorded before the handle lets Kysely go on to its end.
    mark?.settled?.();
    resolve();
  }
}

/**
 * Wraps `execute` of `prototype` once; `claimed` is the state of the mark the wrapper runs it under. A callback (the first argument, when it is a
 * function) claims the mark before it runs: Kysely begins before it calls the callback, so a begin inside the callback is never the begin of this
 * `execute()`, and a lease an unwrapped Kysely copy begins there must not take the mark for its own.
 */
function wrap(prototype: { execute: (...args: any[]) => Promise<unknown> }, claimed: boolean, controlled = false): void {
  if ((prototype.execute as { [WRAPPED_KEY]?: true })[WRAPPED_KEY]) return;
  const original = prototype.execute;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const mark: CallbackMark = { parent: unfinished(store.getStore()), claimed, controlled, finished: false };
    const callback = args[0];

    if (typeof callback === 'function')
      args[0] = function (this: unknown, ...inner: unknown[]) {
        mark.claimed = true;

        return whileHeld(inner[0] as { getExecutor(): QueryExecutor }, () => callback.apply(this, inner), mark);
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

/**
 * Wraps `ConnectionBuilder.execute` once, for the handle of its callback only. No mark: a `db.connection()` callback is no transaction, and
 * work in it must count as inside one no more than the work around it.
 */
function wrapConnection(): void {
  const prototype = ConnectionBuilder.prototype as unknown as { execute: (...args: any[]) => Promise<unknown> };

  if ((prototype.execute as { [WRAPPED_KEY]?: true })[WRAPPED_KEY]) return;
  const original = prototype.execute;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const callback = args[0];

    if (typeof callback === 'function')
      args[0] = (handle: { getExecutor(): QueryExecutor }) => {
        // A transaction begun on it is made of its executor.
        tellsConnection(handle.getExecutor());

        return whileHeld(handle, () => callback(handle));
      };

    return original.apply(this, args);
  };

  Object.defineProperty(wrapped, WRAPPED_KEY, { value: true });
  prototype.execute = wrapped;
}

/**
 * Wraps `ControlledTransaction.commit` once; every derived handle and savepoint handle is of that class. The command's `execute()` runs as one
 * {@link ControlledCommit}, from before Kysely sets the state of the transaction: from then on it refuses what a unit sends on the handle.
 * A transaction that no Marmeon driver owns reads none of it.
 */
function wrapControlledCommit(): void {
  const prototype = ControlledTransaction.prototype as unknown as { commit: () => { execute: () => Promise<void> } };

  if ((prototype.commit as { [WRAPPED_KEY]?: true })[WRAPPED_KEY]) return;
  const original = prototype.commit;
  const wrapped = function (this: unknown) {
    const command = original.call(this);
    const execute = command.execute.bind(command);

    command.execute = async () => {
      const commit: ControlledCommit = { lost: [] };

      commits.underWay.add(commit);
      try {
        await commits.current.run(commit, execute);
      } finally {
        commits.underWay.delete(commit);
      }
    };

    return command;
  };

  Object.defineProperty(wrapped, WRAPPED_KEY, { value: true });
  prototype.commit = wrapped;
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
wrap(ControlledTransactionBuilder.prototype as never, true, true);
wrapConnection();
wrapControlledCommit();

/**
 * Runs `work` as the callback of a `db.transaction()` would run: in a call chain with a mark of its own. For tests that drive the driver without
 * Kysely and begin a lease inside another lease's callback.
 *
 * @internal
 */
export function runAsCallback<T>(work: () => T): T {
  return store.run({ parent: unfinished(store.getStore()), claimed: false, controlled: false, finished: false }, work);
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
