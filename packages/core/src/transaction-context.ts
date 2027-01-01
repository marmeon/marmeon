import { shownFor } from './shown-errors.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resultMark, withoutCommit, type Err } from './result.ts';

/**
 * One open database transaction of the ambient context: entered only by an explicit `transaction(callback)`, it follows that
 * call chain and nothing else. Work started inside that runs after it finished throws {@link TransactionFinishedError} —
 * never quietly outside the transaction. The database package binds connections to it; see docs/transactions.md#introduction.
 */
export class TransactionFrame {
  /** The transaction around this one (a savepoint's transaction, or one on another connection). */
  readonly parent: TransactionFrame | undefined;
  /**
   * Who opened it — the database driver of its connection.
   * @internal
   */
  readonly owner: object;
  /** For messages: the connection's name. */
  readonly label: string;
  /**
   * The owner's handle on the transaction (the database connection), set when it begins.
   * @internal
   */
  resource: unknown;
  #state: 'open' | 'committed' | 'rolled back' = 'open';
  #pending: Pending[] = [];
  #endedAt = 0;
  /** A transaction opened inside this one on the same connection (a savepoint), while it has not finished. */
  #child: TransactionFrame | undefined;
  /**
   * The number `transaction()` was called at, before it waited for its turn; a number of its own, so a begin and an end never tie
   * (see `Pending.since`).
   * @internal
   */
  readonly startedAt: number;

  /** @internal Built by runTransaction(). */
  constructor(owner: object, label: string, parent: TransactionFrame | undefined, startedAt: number) {
    this.owner = owner;
    this.label = label;
    this.parent = parent;
    this.startedAt = startedAt;
  }

  get state(): 'open' | 'committed' | 'rolled back' {
    return this.#state;
  }

  get open(): boolean {
    return this.#state === 'open';
  }

  /** @internal */
  enterChild(child: TransactionFrame): void {
    if (this.#child && this.#child.open) {
      throw new TransactionError(
        `Two transactions were opened at the same time inside one transaction on "${this.label}" (Promise.all over transaction() calls?) — ` +
          'they would share one connection and interleave their savepoints. Run them one after the other.',
      );
    }

    this.#child = child;
  }

  /**
   * @internal — registers work that waits for this transaction's end, in the order it was registered (`order`), whatever
   * route it took here. Work handed to the transaction is for the transaction itself, so a mark for another host is cleared.
   */
  add(work: readonly Pending[]): void {
    // `finish()` emptied the list and nothing reads it again: work added now would never run, so it fails loudly instead of vanishing.
    if (!this.open) throw new TransactionFinishedError(this);
    merge(
      this.#pending,
      work.map((entry) => (entry.forHost ? { ...entry, forHost: false } : entry)),
    );
  }

  /** @internal */
  addAfterCommit(work: (() => unknown)[]): void {
    this.add(work.map((fn) => pending('commit', () => fn())));
  }

  /** @internal */
  addAfterRollback(work: (() => unknown)[]): void {
    this.add(work.map((fn) => pending('rollback', () => fn())));
  }

  /**
   * The registration number the transaction ended at: end work that counts as registered up to it (see `Pending.since`), in a
   * transaction that rolled back, was undone with it.
   */
  get endedAt(): number {
    return this.#endedAt;
  }

  /**
   * @internal — marks the transaction finished and hands over its work in registration order (the caller runs it, hands
   * it to the transaction around it, or drops it — see {@link runTransaction}).
   */
  finish(state: 'committed' | 'rolled back'): readonly Pending[] {
    // A hold the driver did not end counts as rolled back (fail closed): its work is settled while this transaction is still
    // open, so the hand-over always meets an open level.
    for (const holder of [...(heldOn.get(this) ?? [])]) settleHolder(holder, 'rolled back');

    this.#state = state;
    this.#endedAt = registered;
    const work = this.#pending;

    this.#pending = [];

    return work;
  }
}

/** How a transaction that work waited for ended: committed only when every level it was registered in and every level above committed. */
export type TransactionOutcome = 'committed' | 'rolled back';

/**
 * @internal — one piece of work that waits for the end of a transaction: after-commit work (`commit`), after-rollback work
 * (`rollback`) or work that runs either way (`end`). `order` is its global registration number: every hand-over merges by it.
 */
export interface Pending {
  readonly order: number;
  /**
   * The number from which the entry counts as registered: `order`, or the begin of the outermost level it was inside of and
   * has left. A level that ended before that number did not see the entry, whatever `order` says.
   */
  readonly since: number;
  readonly kind: 'commit' | 'rollback' | 'end';
  readonly run: (outcome: TransactionOutcome) => unknown;
  /** An `end` entry handed on from a level that rolled back: whatever the levels above do, it ran under a rollback. */
  readonly undone: boolean;
  /** Work for a host transaction ({@link addAfterCommitOf}): it goes to the level around the one it was registered in. */
  readonly forHost: boolean;
}

let registered = 0;

function pending(kind: Pending['kind'], run: Pending['run'], forHost = false): Pending {
  const order = ++registered;

  return { order, since: order, kind, run, undone: false, forHost };
}

/**
 * Adds `more` (in registration order) to `into`, keeping registration order (orders are unique). A new registration has the
 * highest number, so the usual case appends. Work handed over from another level is older than the newest entries only:
 * the position is found by binary search, and only the entries after it are merged.
 */
function merge(into: Pending[], more: readonly Pending[]): void {
  if (more.length === 0) return;
  const first = more[0]!.order;
  let low = 0;
  let high = into.length;

  while (low < high) {
    const middle = (low + high) >>> 1;

    if (into[middle]!.order < first) low = middle + 1;
    else high = middle;
  }

  const tail = into.splice(low);
  let a = 0;
  let b = 0;

  while (a < tail.length && b < more.length) into.push(tail[a]!.order < more[b]!.order ? tail[a++]! : more[b++]!);
  while (a < tail.length) into.push(tail[a++]!);
  while (b < more.length) into.push(more[b++]!);
}

const bound = new WeakMap<object, TransactionFrame>();

/** @internal — for database drivers: the handle the callback of `frame`'s transaction receives, so {@link followsTransaction} can tell it. */
export function bindTransaction(handle: object, frame: TransactionFrame): void {
  bound.set(handle, frame);
}

/**
 * @internal — whether `handle` is a transaction the current call chain's hooks ({@link afterCommit}, {@link afterRollback})
 * follow: the one `transaction()` handed out, or a savepoint of the same connection inside it. A transaction the app began
 * itself, or one of another connection, is not: its commit and rollback are not reported.
 */
export function followsTransaction(handle: object): boolean {
  const frame = bound.get(handle);

  if (!frame) return false;
  for (let current = currentTransaction(); current; current = current.parent) {
    if (current.owner !== frame.owner) return false;
    if (current === frame) return true;
  }

  return false;
}

/** A transaction cannot be used the way it was asked to (see the message). */
export class TransactionError extends Error {
  override name = 'TransactionError';
}

/** Work started inside a transaction ran after it finished — the database refuses it instead of running it outside. */
export class TransactionFinishedError extends TransactionError {
  override name = 'TransactionFinishedError';
  readonly connection: string;

  /** @internal */
  constructor(frame: TransactionFrame, state?: 'committed' | 'rolled back' | 'finished') {
    super(
      `This work was started inside transaction() on "${frame.label}" but ran after that transaction was ${state ?? frame.state} — ` +
        'await it inside the callback, or wrap it in outsideTransaction() if it should run on its own.',
    );
    this.connection = frame.label;
  }
}

interface Context {
  /** The innermost transaction of this call chain. */
  readonly frame: TransactionFrame | undefined;
  /** Transactions left by outsideTransaction() — still open around this call chain, but not its context. */
  readonly left: readonly TransactionFrame[];
  /**
   * The innermost savepoint scope of {@link runInSavepoint} opened in this context (open, or ended while its call chain
   * still runs); `parent` links to the next outer one. A transaction begun here starts with none.
   */
  readonly scope: SavepointScope | undefined;
}

/**
 * A savepoint level on the connection of `host` that is no `transaction()` of its own (see {@link runInSavepoint}). It
 * keeps work like a frame does until the level ends, in one list in registration order of two kinds: what the call chain
 * registered with `afterCommit()`/`afterRollback()`/`afterTransactionEnds()` or a nested transaction handed over (it goes
 * outward, to the scope or frame the level was opened in), and what {@link addAfterCommitOf} registered for `host` (marked
 * `forHost`; it goes to the level around it on the connection of `host`, or to `host`).
 */
class SavepointScope {
  readonly host: TransactionFrame;
  readonly parent: SavepointScope | undefined;
  /** The innermost transaction of the call chain that opened the level. */
  readonly frame: TransactionFrame;
  #state: 'open' | 'committed' | 'rolled back' = 'open';
  #pending: Pending[] = [];
  #endedAt = 0;
  /** @internal */
  readonly startedAt = ++registered;

  /** The level around this one on the connection of `host`: the innermost level on `host` the call chain is in, or `host` itself. */
  readonly around: SavepointScope | TransactionFrame;

  constructor(
    host: TransactionFrame,
    parent: SavepointScope | undefined,
    frame: TransactionFrame,
    around: SavepointScope | TransactionFrame,
  ) {
    this.host = host;
    this.parent = parent;
    this.frame = frame;
    this.around = around;
  }

  /** Where the work of the call chain goes when the level resolved: the scope around it, or else the transaction it was opened in. */
  get outward(): SavepointScope | TransactionFrame {
    return this.parent ?? this.frame;
  }

  get state(): 'open' | 'committed' | 'rolled back' {
    return this.#state;
  }

  /**
   * The registration number the level ended at: end work that counts as registered up to it (see `Pending.since`), in a level
   * that rolled back, was undone with it.
   */
  get endedAt(): number {
    return this.#endedAt;
  }

  // Once ended, a scope is transparent: its call chain (a timer) still writes into it, and the work of the call chain goes
  // outward, where it would have gone from the level around it — also after a rollback, because by then the call chain
  // belongs to that level. Work for `host` goes to `around`.
  add(work: readonly Pending[]): void {
    if (this.#state === 'open') return merge(this.#pending, work);
    const forHost = work.filter((entry) => entry.forHost);
    const ends = work.filter((entry) => entry.kind === 'end');
    const rest = work.filter((entry) => !entry.forHost && entry.kind !== 'end');

    if (forHost.length > 0) this.around.add(forHost);
    if (rest.length > 0) this.outward.add(rest);
    // Not reachable today: a transaction nested in this level reaches it only while its parent is open, and `afterTransactionEnds`
    // does not come through `add`. It stays so that a change that makes it reachable cannot lose clean-up work without a sound.
    if (handOverEnds(ends, this, false).length > 0) throw new TransactionFinishedError(this.frame);
  }

  finish(state: 'committed' | 'rolled back'): readonly Pending[] {
    this.#state = state;
    this.#endedAt = registered;
    const work = this.#pending;

    this.#pending = [];

    return work;
  }
}

/**
 * What a rollback makes of one piece of work: after-commit work is dropped, after-rollback work becomes end work marked as
 * rolled back (it runs once the outermost transaction has ended), end work is marked as rolled back.
 */
function undo(entry: Pending): Pending | undefined {
  if (entry.kind === 'commit') return undefined;
  if (entry.kind === 'rollback') return { ...entry, kind: 'end', undone: true };

  return entry.undone ? entry : { ...entry, undone: true };
}

function undoAll(entries: readonly Pending[]): Pending[] {
  return entries.flatMap((entry) => {
    const undone = undo(entry);

    return undone ? [undone] : [];
  });
}

/**
 * @internal — a savepoint level a database driver tracks that is no `transaction()` and no level of {@link runInSavepoint}:
 * Kysely's own `db.transaction()` inside a transaction. It holds the work of the levels above it until the driver ends it
 * ({@link endLevelHold}). Made by {@link openLevelHold}.
 */
export class LevelHold {
  /** @internal */
  state: 'open' | 'committed' | 'rolled back' = 'open';
  /** @internal */
  readonly holders: Holder[] = [];
  /**
   * The open holders by destination: levels with the same host, destination and `around` share one, so a hold keeps one holder per destination,
   * not one per level. A level opened in a new transaction of another connection per row still keeps one holder each until the hold ends.
   * @internal
   */
  readonly byDestination = new Map<object, Holder[]>();

  private constructor() {}

  /** @internal */
  static open(): LevelHold {
    return new LevelHold();
  }
}

/** The frames whose open holders a driver has not ended yet: the frame that finishes settles them as rolled back. */
const heldOn = new WeakMap<TransactionFrame, Set<Holder>>();

/**
 * The part of a {@link LevelHold} that one frame or unit above it holds: the work of that frame or unit, until the hold ends.
 * `outward` is where the work goes when the hold committed, `around` where the work for `host` goes.
 */
class Holder extends SavepointScope {
  // Once the hold rolled back, no call chain runs in a holder: whatever reaches it later came from inside its level, so it is
  // undone and then goes on like the work of an ended scope. Committed, a holder is transparent like any ended scope.
  override add(work: readonly Pending[]): void {
    if (this.state === 'rolled back') {
      const undone = undoAll(work);

      if (undone.length > 0) super.add(undone);

      return;
    }

    super.add(work);
  }
}

/**
 * Builds the holders of `holds` (innermost first; the last is the lowest level) for work that goes to `destination`; the
 * work of the level above them enters the returned top holder. A hold that committed holds nothing (its level is released); one
 * that rolled back already makes a holder that undoes what reaches it. `undefined` when no hold is left.
 */
function holderChain(
  holds: readonly LevelHold[],
  host: TransactionFrame,
  destination: SavepointScope | TransactionFrame,
  around: SavepointScope | TransactionFrame,
): SavepointScope | undefined {
  let top: Holder | undefined;
  let next = destination;
  let nextAround = around;

  for (let index = holds.length - 1; index >= 0; index--) {
    const hold = holds[index]!;

    if (hold.state === 'committed') continue;
    // A holder only buffers work, in registration order, and has no call chain: levels with the same target share it.
    const shared = hold.byDestination
      .get(next)
      ?.find((holder) => holder.state === 'open' && holder.host === host && holder.around === nextAround);
    const holder =
      shared ??
      (next instanceof SavepointScope
        ? new Holder(host, next, next.frame, nextAround)
        : new Holder(host, undefined, next, nextAround));

    if (shared) {
      // already registered
    } else if (hold.state === 'rolled back') {
      holder.finish('rolled back');
    } else {
      hold.holders.push(holder);
      hold.byDestination.set(next, [...(hold.byDestination.get(next) ?? []), holder]);

      let set = heldOn.get(host);

      if (!set) heldOn.set(host, (set = new Set()));
      set.add(holder);
    }

    top = holder;
    next = holder;
    nextAround = holder;
  }

  return top;
}

/** Hands the work of a holder on when its hold ended, or drops and defers it when it rolled back. */
function settleHolder(holder: Holder, outcome: TransactionOutcome): void {
  if (holder.state !== 'open') return;
  heldOn.get(holder.host)?.delete(holder);
  const work = holder.finish(outcome);
  let left: Pending[];

  if (outcome === 'committed') {
    left = inOrder(
      handOver(
        work.filter((entry) => entry.forHost),
        holder.around,
        false,
        'around',
      ),
      handOver(
        work.filter((entry) => !entry.forHost),
        holder.outward,
        false,
      ),
    );
  } else {
    left = handOver(undoAll(work), holder.outward, true);
  }

  // Not reachable: the frame the holder is registered with is open while it settles its holders, and every walk meets it. Still
  // fail closed without throwing (the driver calls this in the middle of its bookkeeping): after-commit work is dropped, the rest runs.
  if (left.length > 0) void runOutside(undoAll(left), 'rolled back');
}

/**
 * Hands work of a level that ended to `target`, or when that is not open, to the nearest open level or transaction around
 * it (a transaction continues in the level it began in, else the transaction around it). Work that counts as registered in a
 * level or transaction that rolled back on the way is undone (see `undo`); so is all of it when `rolledBack`. Leaving a level
 * it was inside of moves an entry's `since` back to that level's begin: work of a transaction that began inside a level belongs
 * to it, whenever it was registered. Returns what nothing open was left to take: the caller runs it now. End work is never
 * dropped. `via` is the side a scope passes work on to: `around` for work for a host transaction ({@link addAfterCommitOf}),
 * else `outward`. Work for a host that leaves an ended transaction is ordinary work from there on, as in `TransactionFrame.add`.
 */
function handOver(
  entriesIn: readonly Pending[],
  target: SavepointScope | TransactionFrame | undefined,
  rolledBack: boolean,
  via: 'outward' | 'around' = 'outward',
): Pending[] {
  let entries = rolledBack ? undoAll(entriesIn) : [...entriesIn];
  let current = target;
  let side = via;

  while (current && current.state !== 'open' && entries.length > 0) {
    const level = current;
    // Whatever reaches a holder came from inside its level (see `Holder.add`), whenever it was registered. It has no begin of its own:
    // levels share it, so it does not change `since`.
    const holder = level instanceof Holder;
    const ended = holder ? Number.POSITIVE_INFINITY : level.endedAt;

    entries = entries.flatMap((entry) => {
      // Registered by code that outlived the level: it belongs to the level around it.
      if (entry.since > ended) return [entry];
      const left = level.state === 'rolled back' ? undo(entry) : entry;

      if (!left) return [];

      return [holder ? left : { ...left, since: Math.min(left.since, level.startedAt) }];
    });

    if (level instanceof SavepointScope) current = level[side];
    else {
      // The levels `around` of a host skip the transactions around it, and with them their rollbacks.
      if (side === 'around') {
        side = 'outward';
        entries = entries.map((entry) => ({ ...entry, forHost: false }));
      }

      current = openedIn.get(level) ?? level.parent;
    }
  }

  if (entries.length === 0) return [];
  if (!current) return entries;
  current.add(entries);

  return [];
}

/** {@link handOver} for end work only, which is never dropped. */
function handOverEnds(
  ends: readonly Pending[],
  target: SavepointScope | TransactionFrame | undefined,
  rolledBack: boolean,
): Pending[] {
  return handOver(ends, target, rolledBack);
}

/** Two lists in registration order, as one. */
function inOrder(first: readonly Pending[], second: readonly Pending[]): Pending[] {
  const all = [...first];

  merge(all, second);

  return all;
}

/**
 * What a level that rolled back does with its work: after-commit work is dropped, after-rollback work is returned to run now
 * (the caller runs it outside of any transaction), and end work is handed on marked as rolled back, so it runs once, when the
 * transaction around ends. With no open transaction left, it is returned to run now too.
 */
function takeOnRollback(entries: readonly Pending[], target: SavepointScope | TransactionFrame | undefined): Pending[] {
  const now = handOverEnds(
    entries.filter((entry) => entry.kind === 'end'),
    target,
    true,
  );

  return inOrder(
    entries.filter((entry) => entry.kind === 'rollback'),
    now,
  );
}

/** The innermost scope of the chain starting at `scope` that is a level on the connection of `host`. */
function innermostScope(scope: SavepointScope | undefined, host: TransactionFrame): SavepointScope | undefined {
  for (let current = scope; current; current = current.parent) if (current.host === host) return current;

  return undefined;
}

/** Whether `host` is `frame` or one of the transactions around it. */
function isInChain(frame: TransactionFrame, host: TransactionFrame): boolean {
  for (let current: TransactionFrame | undefined = frame; current; current = current.parent) if (current === host) return true;

  return false;
}

/**
 * The innermost level of {@link runInSavepoint} on `host` that the current call chain is in: the scopes of its own context
 * first, then those open where each transaction up to `host` began.
 */
function innermostLevelOf(host: TransactionFrame): SavepointScope | undefined {
  const context = storage.getStore();

  return innermostLevelFrom(host, context?.scope, context?.frame);
}

/** {@link innermostLevelOf} for a call chain that is in `frame`, with `scope` the innermost scope opened in its context. */
function innermostLevelFrom(
  host: TransactionFrame,
  scope: SavepointScope | undefined,
  frame: TransactionFrame | undefined,
): SavepointScope | undefined {
  for (let current = frame; ; current = current.parent) {
    const level = innermostScope(scope, host);

    if (level) return level;
    if (!current || current === host) return undefined;
    scope = openedIn.get(current);
  }
}

/** The innermost scope open where a frame began: when it commits into the frame around it, that scope gets its work. */
const openedIn = new WeakMap<TransactionFrame, SavepointScope>();

// The third deliberate piece of ambient state, next to the request/job context and logging: the transaction a call
// chain runs in. Context only — which transaction — never services or data.
const storage = new AsyncLocalStorage<Context>();

/**
 * The innermost transaction of the current call chain, or `undefined` outside of one. Throws
 * {@link TransactionFinishedError} when the call chain was started inside a transaction that has finished since — a
 * caller consulting the context must never quietly act as if there were none.
 */
export function currentTransaction(): TransactionFrame | undefined {
  const frame = storage.getStore()?.frame;

  if (frame && !frame.open) throw new TransactionFinishedError(frame);

  return frame;
}

/** Whether the current call chain runs inside a transaction (throws like {@link currentTransaction} when that one finished). */
export function inTransaction(): boolean {
  return currentTransaction() !== undefined;
}

/** @internal — the outermost open transaction of the current call chain: where after-commit work finally runs. `undefined` outside of one. */
export function outermostTransaction(): TransactionFrame | undefined {
  let frame = currentTransaction();

  while (frame?.parent?.open) frame = frame.parent;

  return frame;
}

/** The innermost transaction of `owner` in the current call chain (throws like {@link currentTransaction}). */
export function transactionOf(owner: object): TransactionFrame | undefined {
  for (let frame = currentTransaction(); frame; frame = frame.parent) if (frame.owner === owner) return frame;

  return undefined;
}

/**
 * @internal — for database drivers: the transaction a statement was started in, also after it finished (unlike {@link transactionOf}, which throws): the
 * innermost transaction of `owner` in the current call chain, open or not. Never throws.
 */
export function anyTransactionOf(owner: object): TransactionFrame | undefined {
  for (let frame = storage.getStore()?.frame; frame; frame = frame.parent) if (frame.owner === owner) return frame;

  return undefined;
}

/** An open transaction of `owner` that {@link outsideTransaction} stepped out of — the call chain still waits for it. */
export function leftTransactionOf(owner: object): TransactionFrame | undefined {
  for (const left of storage.getStore()?.left ?? []) {
    for (let frame: TransactionFrame | undefined = left; frame; frame = frame.parent)
      if (frame.owner === owner && frame.open) return frame;
  }

  return undefined;
}

/**
 * An open transaction of `owner` that the current call chain is in, or stepped out of with {@link outsideTransaction} —
 * one that holds the owner's connection while this call chain runs. Unlike {@link transactionOf} it never throws: a
 * finished transaction holds nothing. For connections that must never join a transaction.
 */
export function openTransactionOf(owner: object): TransactionFrame | undefined {
  const context = storage.getStore();

  if (!context) return undefined;
  for (const start of context.frame ? [context.frame, ...context.left] : context.left) {
    for (let frame: TransactionFrame | undefined = start; frame; frame = frame.parent)
      if (frame.owner === owner && frame.open) return frame;
  }

  return undefined;
}

/**
 * @internal — for database drivers: runs `body` as a new transaction of `owner` (nested in the current one, if any),
 * and finishes it with `body`'s outcome:
 *
 * - **Committed:** nested, its after-commit, after-rollback and end work go to the transaction around it, or to the savepoint
 *   level of that transaction it began in, if any (see {@link runInSavepoint}), or to the levels of a {@link LevelHold} it
 *   began above (see {@link holdInLevels}); all still depend on that one; outermost,
 *   the after-commit work and the end work run — outside of any transaction — and the after-rollback work is dropped. When the
 *   transaction around it has ended already (this one was not awaited), the work follows its outcome to the nearest open one.
 * - **Rolled back** (outermost or a savepoint): the after-commit work is dropped, and the after-rollback work runs at
 *   once — outside of any transaction — because what it was for is undone for good, whatever the transactions around it
 *   do. Its errors do not hide the error that rolled the transaction back (see {@link afterRollback}). Work for the end of
 *   the outermost transaction ({@link afterTransactionEnds}) is handed on instead, marked as rolled back, and runs when
 *   that ends; with no open transaction around, it runs now.
 * - All work runs in the order it was registered, whatever savepoints and connections it passed.
 * - **Rolled back by an `err`** (the driver passed the callback's result through {@link rollBackOnErr}): as above, then
 *   the `err` is returned; an error of the after-rollback work is thrown instead (several as an `AggregateError`).
 *
 * `turn` is how the driver makes the transaction wait for its turn (see `MarmeonDriver.exclusive`): only the transaction
 * itself runs inside it. The work outside of any transaction runs after the turn is given up — it may open a transaction.
 */
export async function runTransaction<R>(
  owner: object,
  label: string,
  body: (frame: TransactionFrame) => Promise<R>,
  turn: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
): Promise<R> {
  // Taken before the turn: a level that rolls back while this one waits is one it was started in.
  const startedAt = ++registered;
  const settle = await turn(() => runInside(owner, label, startedAt, body));

  return settle();
}

/** Runs the transaction and decides what is left to do after it: the work outside of any transaction, and the outcome to settle with. */
async function runInside<R>(
  owner: object,
  label: string,
  startedAt: number,
  body: (frame: TransactionFrame) => Promise<R>,
): Promise<() => Promise<R>> {
  const parent = currentTransaction();
  const frame = new TransactionFrame(owner, label, parent, startedAt);

  // Nested on the same connection: a savepoint — and only one at a time.
  transactionOf(owner)?.enterChild(frame);
  const context = storage.getStore();
  let result: R;

  if (context?.scope) openedIn.set(frame, context.scope);

  try {
    result = await storage.run({ frame, left: context?.left ?? [], scope: undefined }, () => body(frame));
  } catch (error) {
    // Rolled back: its after-commit work is dropped — it was for data that never existed — and its after-rollback work
    // runs now: what it cleans up after is gone, even if a transaction around this one still commits. Its end work waits
    // for the end of the transaction around it, marked as rolled back.
    const run = takeOnRollback(frame.finish('rolled back'), openedIn.get(frame) ?? parent);

    return async () => {
      throwFailures(error, await runOutside(run, 'rolled back'), label);

      if (error instanceof RolledBackOnErr) return error.result as R;

      throw error;
    };
  }

  // Committed: all its work waits for the transaction around it, or for the savepoint level of that transaction it began in. When that
  // one has ended (this one was not awaited), the work follows its outcome to the nearest open one. With none left it is decided now.
  const run = handOver(frame.finish('committed'), frame, false).filter((entry) => entry.kind !== 'rollback');

  return async () => {
    await runCommitted(run);

    return result;
  };
}

/**
 * Throws what failed after-rollback work turns a rollback into. After an `err` rollback: the failure itself, or an
 * `AggregateError` of several. After any other error: a `SuppressedError` around `error` (its cause an `AggregateError`
 * for several failures). Returns when no work failed.
 */
function throwFailures(error: unknown, failures: readonly unknown[], label: string): void {
  if (error instanceof RolledBackOnErr) {
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `${failures.length} pieces of after-rollback work failed (the transaction on "${label}" returned an err and is rolled back).`,
      );
    }

    return;
  }

  if (failures.length === 0) return;
  const cause =
    failures.length === 1
      ? failures[0]
      : new AggregateError(failures, `${failures.length} pieces of after-rollback work failed.`);

  throw new SuppressedError(
    cause,
    error,
    `After-rollback work failed (the transaction on "${label}" is rolled back): ${messageOf(shownFor(cause) ?? cause)}`,
  );
}

/** The innermost transaction of the call chain, which is `host` or inside it; fail closed: a level on a transaction the chain is not in could not gate what the chain registers. */
function chainFrameIn(host: TransactionFrame): TransactionFrame {
  const frame = storage.getStore()?.frame;

  if (!frame || !isInChain(frame, host)) {
    throw new TransactionError(
      `A write that runs in a savepoint (a repository's transaction() or a write such as tryInsert(), a batch or flow of queue.using(trx), or create() of a factory bound with using(trx) on MySQL) was started on the transaction on "${host.label}" from code outside that transaction's callback. Start it inside the callback and await it there.`,
    );
  }

  return frame;
}

/**
 * @internal — for database drivers: throws a {@link TransactionError} when `host` is an open transaction that the current call chain is not
 * in. {@link runInSavepoint} makes the same check; a driver runs it before it sends anything for the level, so a refused level is never opened.
 */
export function refuseSavepointOutside(host: TransactionFrame | undefined): void {
  if (host?.open) chainFrameIn(host);
}

/**
 * @internal — for database drivers: runs `body` as a savepoint level on the connection of `host` (the transaction whose
 * connection the level is on; `undefined`, or one that finished, when none is known) that is no {@link runTransaction}
 * of its own; `body` includes the level's end (release or rollback). Without an open `host` it just runs `body`.
 *
 * It throws a {@link TransactionError} when an open `host` is not in the call chain: a level there could not gate what
 * the chain registers.
 *
 * `holds` are levels of a {@link LevelHold} that `body` runs above (innermost first): work that leaves the level is held by
 * them until the driver ends them ({@link endLevelHold}). They are only the holds between the level and the level or transaction it
 * was opened in: a driver that passes the whole stack makes a holder per level and row.
 *
 * Everything the call chain registers for itself inside `body` waits for its outcome: after-commit and after-rollback work
 * (`afterCommit()`, `afterRollback()`), and what a nested transaction of any connection that committed inside it handed
 * over. Work for `host` registered through {@link addAfterCommitOf} waits for the levels on `host`.
 * - **Resolved:** the work of the call chain goes to the savepoint level or transaction the level was opened in, or to the
 *   levels of a {@link LevelHold} it began above. The work
 *   for `host` goes to the level around it on the connection of `host`, or to `host`. When what is there has ended (the level was not
 *   awaited), the work follows its outcome to the nearest open one. With no open transaction left around the level, end work runs now
 *   and the rest depends on how the levels and transactions on the way ended: all committed, after-commit and after-rollback
 *   work throws a {@link TransactionFinishedError} (an `AggregateError` when end work failed too); one rolled back, after-commit
 *   work is dropped and after-rollback work runs now, like end work.
 * - **Rejected:** the after-commit work is dropped and the after-rollback work runs at once, outside of any transaction;
 *   end work ({@link afterTransactionEnds}) is handed on marked as rolled back. Its failures are thrown like those of {@link runTransaction}; with none, the error of `body` is rethrown itself (so
 *   {@link errOfRollback} still reads an `err`).
 */
export async function runInSavepoint<R>(
  host: TransactionFrame | undefined,
  body: () => Promise<R>,
  holds: readonly LevelHold[] = [],
): Promise<R> {
  if (!host?.open) return body();
  const frame = chainFrameIn(host);
  const context = storage.getStore()!;
  let parent = context.scope;
  let around: SavepointScope | TransactionFrame = innermostLevelOf(host) ?? host;

  if (holds.length > 0) {
    const top = holderChain(holds, host, context.scope ?? frame, around);

    if (top) {
      parent = top;
      around = top;
    }
  }

  const scope = new SavepointScope(host, parent, frame, around);
  let result: R;

  try {
    result = await storage.run({ frame, left: context.left, scope }, body);
  } catch (error) {
    const run = takeOnRollback(scope.finish('rolled back'), scope.outward);

    throwFailures(error, await runOutside(run, 'rolled back'), host.label);

    throw error;
  }

  const work = scope.finish('committed');
  const left = inOrder(
    handOver(
      work.filter((entry) => !entry.forHost),
      scope,
      false,
    ),
    handOver(
      work.filter((entry) => entry.forHost),
      scope,
      false,
      'around',
    ),
  );
  const ends = left.filter((entry) => entry.kind === 'end');
  // Nothing open was left around the level: its end work runs now, outside of any transaction. Nothing open is left to take the
  // after-commit or after-rollback work either: refused loudly, after the end work ran.
  const refused = ends.length < left.length ? [new TransactionFinishedError(frame.open ? host : frame)] : [];

  await runCommitted(ends, refused);

  return result;
}

/** @internal — for database drivers: a hold for a savepoint level they track that is no `transaction()` (see {@link LevelHold}). */
export function openLevelHold(): LevelHold {
  return LevelHold.open();
}

/**
 * @internal — for database drivers: called at the begin of the savepoint of `frame`, a transaction nested on the connection of
 * an ancestor, when that savepoint sits above the levels of `holds` (innermost first; only the holds between the savepoint and the level
 * or transaction it was opened in, not the whole stack). The work `frame` hands outward is
 * held by them until {@link endLevelHold}. Throws a {@link TransactionError} when `frame` has no ancestor of its owner, or a {@link TransactionFinishedError} when that ancestor has finished.
 */
export function holdInLevels(frame: TransactionFrame, holds: readonly LevelHold[]): void {
  if (holds.length === 0) return;
  let base = frame.parent;

  while (base && base.owner !== frame.owner) base = base.parent;

  if (!base) throw new TransactionError('holdInLevels needs a nested transaction of the same owner; this is a driver bug.');
  // A holder on a finished transaction would never be settled.
  if (!base.open) throw new TransactionFinishedError(base);
  const destination = openedIn.get(frame) ?? frame.parent!;
  const around = innermostLevelFrom(base, openedIn.get(frame), frame.parent) ?? base;
  const top = holderChain(holds, base, destination, around);

  if (top) openedIn.set(frame, top);
}

/**
 * @internal — for database drivers: ends the level of `hold`. Committed, the work it holds goes on; rolled back, its
 * after-commit work is dropped and its after-rollback and end work runs once the outermost transaction has ended. Synchronous,
 * never throws, and a second call changes nothing.
 */
export function endLevelHold(hold: LevelHold, outcome: TransactionOutcome): void {
  if (hold.state !== 'open') return;
  hold.state = outcome;
  for (const holder of hold.holders.splice(0)) settleHolder(holder, outcome);
  // An ended hold never reuses a holder.
  hold.byDestination.clear();
}

/**
 * @internal — for work that targets the transaction `frame` rather than the innermost one (a search index write on the
 * default connection): adds `work` to what runs after `frame` commits, in the innermost savepoint level of `frame`
 * ({@link runInSavepoint}) the call chain is in, so a level that rolls back drops it. With no level of `frame` in between,
 * it throws a {@link TransactionFinishedError} when `frame` is in the call chain but finished, and a
 * {@link TransactionError} when `frame` is neither in the call chain nor has a level in it: no level that could gate the
 * work is known. Registered after that savepoint level ended, `work` follows `frame`, also from a transaction that began in
 * the level.
 */
export function addAfterCommitOf(frame: TransactionFrame, work: () => unknown): void {
  const level = innermostLevelOf(frame);

  if (level) return level.add([pending('commit', () => work(), true)]);
  const inChain = storage.getStore()?.frame;

  if (inChain && isInChain(inChain, frame)) return frame.addAfterCommit([work]);

  throw new TransactionError(
    `This work targets the transaction on "${frame.label}", but the call chain that registered it is not inside that transaction.`,
  );
}

/** Thrown inside the driver's transaction so that it rolls back — the callback returned an `err`, it did not throw. */
class RolledBackOnErr extends Error {
  readonly result: Err<unknown>;

  constructor(result: Err<unknown>) {
    super('The transaction callback returned an err.');
    this.result = result;
  }
}

/**
 * @internal — for database drivers: called inside the transaction with the callback's result. An `err` throws, so the
 * transaction (or savepoint) rolls back like on an exception, and {@link runTransaction} — or {@link errOfRollback} —
 * turns it back into the `err`; a `commitAnyway(err)` is returned as a plain `err` and commits; anything else is returned.
 */
export function rollBackOnErr<R>(result: R): R {
  const marked = resultMark(result);

  if (marked === 'err') throw new RolledBackOnErr(result as Err<unknown>);
  // Plain from here on: returned again from a transaction around this one, it rolls that one back.
  if (marked === 'commit') return withoutCommit(result as Err<unknown>) as R;

  return result;
}

/** @internal — the `err` that {@link rollBackOnErr} rolled a transaction back for, or `undefined` for any other error. */
export function errOfRollback(error: unknown): Err<unknown> | undefined {
  return error instanceof RolledBackOnErr ? error.result : undefined;
}

/** Runs work one after the other, outside of any transaction; all of it runs. Returns the errors. */
async function runOutside(work: readonly Pending[], outcome: TransactionOutcome): Promise<unknown[]> {
  const errors: unknown[] = [];

  for (const entry of work) {
    try {
      await outsideTransaction(() => entry.run(entry.undone ? 'rolled back' : outcome));
    } catch (error) {
      errors.push(error);
    }
  }

  return errors;
}

/**
 * Runs work after a commit, outside of any transaction, and throws its failures after those of `first`: one itself, several as
 * an `AggregateError`.
 */
async function runCommitted(work: readonly Pending[], first: readonly unknown[] = []): Promise<void> {
  const failures = [...first];
  let undoneFailed = false;

  for (const entry of work) {
    const failed = await runOutside([entry], 'committed');

    if (failed.length > 0 && entry.undone) undoneFailed = true;
    failures.push(...failed);
  }

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      undoneFailed
        ? `${failures.length} pieces of work failed (the transaction is committed; work of a transaction or savepoint that rolled back is among them).`
        : `${failures.length} pieces of after-commit work failed (the transaction is committed).`,
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `fn` once the outermost transaction has committed, outside of any transaction; never after a rollback (also not
 * after the rollback of a savepoint it was registered in: a nested `transaction()` or a savepoint of the same transaction),
 * and at once outside a transaction. An error of `fn` is thrown by the `transaction()` call that committed (the data is
 * committed by then). See docs/transactions.md#after-the-commit.
 */
export async function afterCommit(fn: () => unknown): Promise<void> {
  const frame = currentTransaction();
  // The innermost level of this call chain comes first: what it registers waits for that level, not only for `frame`.
  const target = storage.getStore()?.scope ?? frame;

  if (!target) {
    await fn();

    return;
  }

  target.add([pending('commit', () => fn())]);
}

/**
 * Runs `fn` right after the current (innermost) transaction, or the savepoint it was registered in (a nested `transaction()`
 * or a savepoint of the same transaction), rolls back, outside of any transaction; never after a commit or
 * outside a transaction — to undo work done outside it on its behalf. When that savepoint committed and a level around it that is
 * no `transaction()` of its own (a `db.transaction()`) then rolls back, `fn` runs once the outermost transaction has ended. When a
 * transaction around it had rolled back before this one committed, `fn` runs once the outermost has ended, or at once when none is
 * open. An error of `fn` does not hide the rollback's: `transaction()` throws a `SuppressedError`. A call that commits
 * after the transaction around it rolled back throws the failure itself, or an `AggregateError` of several, when no transaction is
 * open any more; otherwise the outermost one throws it. See docs/transactions.md#after-a-rollback.
 */
export async function afterRollback(fn: () => unknown): Promise<void> {
  const frame = currentTransaction();
  // The innermost level of this call chain comes first: what it registers waits for that level, not only for `frame`.
  const target = storage.getStore()?.scope ?? frame;

  target?.add([pending('rollback', () => fn())]);
}

/**
 * @internal — for framework cleanup that must run whatever the outcome, on a free connection: runs `fn` once the
 * outermost transaction of the call chain has ended, outside of any transaction, and at once outside a transaction. Its
 * outcome is `'committed'` only when every level it was registered in and every level above it committed; a savepoint
 * (a nested `transaction()`, a level of {@link runInSavepoint} or a `db.transaction()` of your own) that rolled back makes it `'rolled back'`. It never
 * runs earlier, at that savepoint's rollback, and is never dropped: when no open transaction is left around, it runs at
 * once. That makes it `'rolled back'` only for work registered while that level was open, and for work of a transaction that
 * began in that level, whenever it was registered; a `db.transaction()` holds a nested `transaction()` on its own connection only,
 * not one on another connection. Work a timer registers after the level ended follows the level around it. Registered after the transaction of the call chain finished (not awaited),
 * it goes to the nearest open transaction instead of failing. Its errors are thrown like those of after-rollback work when the outermost transaction
 * rolled back, and like those of after-commit work when it committed. A call that commits after the
 * transaction around it rolled back throws the failure itself, or an `AggregateError` of several, when no transaction is open any
 * more; otherwise the outermost one throws it.
 */
export async function afterTransactionEnds(fn: (outcome: TransactionOutcome) => unknown): Promise<void> {
  const context = storage.getStore();
  // The innermost level of this call chain comes first, as in `afterCommit`. A transaction that finished since (the call chain
  // was not awaited) does not refuse it: the work goes to the nearest open one, or runs at once.
  const target = context?.scope ?? context?.frame;

  if (!target) {
    await fn('committed');

    return;
  }

  const lost = handOverEnds([pending('end', fn)], target, false);

  if (lost.length > 0) await runCommitted(lost);
}

/**
 * Runs `fn` outside of the current transaction: its database work is kept even when the transaction rolls back (a
 * failed-attempt counter). The framework cuts the context the same way at its boundaries (work after the response, jobs).
 * On a single physical connection (SQLite, a test's isolated connection) such work throws a {@link TransactionError} at once
 * instead of waiting forever. See docs/transactions.md#outside-the-transaction.
 */
export function outsideTransaction<R>(fn: () => R): R {
  const context = storage.getStore();

  if (!context) return fn();
  const left = context.frame ? [context.frame, ...context.left] : context.left;

  return storage.run({ frame: undefined, left, scope: undefined }, fn);
}
