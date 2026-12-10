import type { SearchKey } from './driver.ts';
import { keyId } from './key.ts';
import type { ReadResult } from './search.ts';

/** The most times one call writes its rows while they keep changing: the job, a rebuild batch and an after-commit write. */
export const MAX_WRITES = 3;

/** The comparable form of one document: filters sorted (they keep the order toDocument() gave them), fields already in declared order. */
function documentShape(document: ReadResult['documents'][number]): string {
  return JSON.stringify([
    keyId(document.key),
    { ...document, filters: Object.fromEntries(Object.entries(document.filters).sort(([a], [b]) => (a < b ? -1 : 1))) },
  ]);
}

/** @internal Whether two reads of the same keys found the same documents and the same removals. */
export function sameRead(first: ReadResult, second: ReadResult): boolean {
  const shape = (found: ReadResult): string =>
    JSON.stringify([
      found.documents
        .map((document) => [keyId(document.key), documentShape(document)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
      found.removed.map(keyId).sort(),
    ]);

  return shape(first) === shape(second);
}

/** @internal What one reconcile() works with; each caller decides where it writes and when it stops early. */
export interface ReconcileSteps {
  /** Names the call in the errors of reconcile(), for example `search.index() of "pages"`. */
  readonly subject: string;
  /** Writes one read: the live index, a rebuild target, or (the job) the target first and then the live index. */
  readonly write: (found: ReadResult) => Promise<void>;
  /** Reads the same keys again, as tolerant as the first read was. */
  readonly read: () => Promise<ReadResult>;
  /** Synchronous, after each write and before the read again; throws to stop (the job past its timeout signal). */
  readonly afterWrite?: (() => undefined) | undefined;
  /**
   * Synchronous, before every further write: after a read again that differed, and before the delete that follows a failed read or
   * write, when there is something to delete. Throws to stop (the job's deadline); nothing more is written then. After a read again
   * that differed, its error is thrown; before the delete that follows a failed read or write, an `AggregateError` of the error that
   * failed and its error.
   */
  readonly beforeRewrite?: (() => undefined) | undefined;
  /**
   * The error thrown when the rows changed after each of the MAX_WRITES writes. Before it, a write deletes the documents of the keys
   * the last read found removed (gone, or refused by `includes()`; broken where the read is tolerant) and of those whose document
   * differs from the one written last.
   */
  readonly exhausted: () => Error;
}

/**
 * @internal Writes `first`, reads again, writes again while the read differs (MAX_WRITES writes at most); returns the read written last.
 * When the read after the last write still differs, it deletes the documents it cannot vouch for (see `ReconcileSteps.exhausted`), then
 * throws. `beforeRewrite` runs before every further write, that delete included (when there is one): when it throws there, nothing more is
 * written and its error is thrown (after a failed read or write it gives an `AggregateError`, see below).
 *
 * A failing `read()` after a write deletes the documents of that write, then throws its error. A failing write reads the rows once
 * more and deletes the documents of the keys of this write and the one before it that the read no longer vouches for (gone, refused,
 * or another document than the one written); if that read throws too, it deletes all of those keys. With no document in either write,
 * or when the read vouches for all of them, it throws the error of the write. Each of these deletes runs after `beforeRewrite`. When
 * the hook or the delete fails, or the read after a failed write does, it throws an `AggregateError` of the errors, the first failure
 * first. `afterWrite` passes its error on and deletes nothing.
 */
export async function reconcile(first: ReadResult, steps: ReconcileSteps): Promise<ReadResult> {
  let found = first;
  let written: ReadResult | undefined;

  for (let round = 1; ; round++) {
    try {
      await steps.write(found);
    } catch (error) {
      return await afterFailedWrite(steps, error, found, written);
    }

    written = found;
    steps.afterWrite?.();

    let again: ReadResult;

    try {
      again = await steps.read();
    } catch (error) {
      return await clearAfter(
        steps,
        [error],
        keysOf(written.documents.map((document) => document.key)),
        'reading the rows again after a write failed',
      );
    }

    if (sameRead(found, again)) return found;
    if (round === MAX_WRITES) return await giveUp(steps, found, again);
    steps.beforeRewrite?.();
    found = again;
  }
}

/** @internal The distinct keys of the lists, in the order they first appear. */
export function keysOf(...lists: readonly (readonly SearchKey[])[]): ReadonlyMap<string, SearchKey> {
  const keys = new Map<string, SearchKey>();

  for (const list of lists) for (const key of list) if (!keys.has(keyId(key))) keys.set(keyId(key), key);

  return keys;
}

/**
 * A write failed: it may have landed, wholly or in part. Only the documents of `found` and of `written` (the write before) are at
 * stake. One read tells which of them the rows still vouch for; the others are deleted: a missing document beats a stale one. A call
 * that only fails (a limit, a missing index) with no such document leaves the index as it is, and throws its error as it is.
 */
async function afterFailedWrite(
  steps: ReconcileSteps,
  error: unknown,
  found: ReadResult,
  written: ReadResult | undefined,
): Promise<never> {
  const candidates = keysOf(
    found.documents.map((document) => document.key),
    (written?.documents ?? []).map((document) => document.key),
  );

  if (candidates.size === 0) throw error;

  let again: ReadResult;

  try {
    again = await steps.read();
  } catch (readError) {
    return await clearAfter(steps, [error, readError], candidates, 'a write failed and reading the rows again failed too');
  }

  const current = new Map(again.documents.map((document) => [keyId(document.key), documentShape(document)]));
  const stale = new Map<string, SearchKey>();

  for (const document of [...found.documents, ...(written?.documents ?? [])]) {
    const id = keyId(document.key);

    if (current.get(id) !== documentShape(document)) stale.set(id, document.key);
  }

  return await clearAfter(steps, [error], stale, 'a write failed');
}

/**
 * Deletes the documents of `keys`, which the rows no longer vouch for, then throws: the one error of `causes` itself, or an
 * `AggregateError` of `causes` when there are several. With nothing to delete it throws at once. When the hook or the delete fails, it
 * throws an `AggregateError` of `causes` and that failure; a hook that throws keeps the delete from starting.
 */
async function clearAfter(
  steps: ReconcileSteps,
  causes: readonly unknown[],
  keys: ReadonlyMap<string, SearchKey>,
  what: string,
): Promise<never> {
  const cause = (): unknown => (causes.length === 1 ? causes[0] : new AggregateError(causes, `${steps.subject}: ${what}.`));

  if (keys.size === 0) throw cause();

  try {
    steps.beforeRewrite?.();
  } catch (hookError) {
    throw new AggregateError(
      [...causes, hookError],
      `${steps.subject}: ${what}, and the delete of the documents search cannot vouch for was not started.`,
    );
  }

  try {
    await steps.write({ documents: [], removed: [...keys.values()], failed: [] });
  } catch (deleteError) {
    throw new AggregateError(
      [...causes, deleteError],
      `${steps.subject}: ${what}, and deleting the documents search cannot vouch for failed too.`,
    );
  }

  throw cause();
}

/** @internal The keys whose documents must go after `found` was written and the rows then read `again`: removed in `again`, or with a document in `found` that differs from `again` or is missing there. */
export function unvouched(found: ReadResult, again: ReadResult): SearchKey[] {
  const current = new Map(again.documents.map((document) => [keyId(document.key), documentShape(document)]));
  const removed = new Map(again.removed.map((key) => [keyId(key), key]));

  for (const document of found.documents) {
    const id = keyId(document.key);

    if (current.get(id) !== documentShape(document)) removed.set(id, document.key);
  }

  return [...removed.values()];
}

/**
 * Deletes the keys of `again` that are removed, and the keys whose document in `found` (the last one written) differs from `again` or
 * is missing there: a missing document beats a stale one. A row that came back or changed meanwhile stays out until the next index().
 * Then throws `exhausted()`; an `AggregateError` of both when the delete fails.
 */
async function giveUp(steps: ReconcileSteps, found: ReadResult, again: ReadResult): Promise<never> {
  const error = steps.exhausted();
  const removed = unvouched(found, again);

  if (removed.length > 0) {
    // Only a delete is a further write: with nothing to delete, the hook has nothing to stop.
    steps.beforeRewrite?.();

    try {
      await steps.write({ documents: [], removed, failed: [] });
    } catch (writeError) {
      throw new AggregateError(
        [error, writeError],
        'The rows changed while they were written, and deleting the documents of the rows that changed failed too.',
      );
    }
  }

  throw error;
}
