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
  /** Writes one read: the live index, a rebuild target, or (the job) the target first and then the live index. */
  readonly write: (found: ReadResult) => Promise<void>;
  /** Reads the same keys again, as tolerant as the first read was. */
  readonly read: () => Promise<ReadResult>;
  /** Synchronous, after each write and before the read again; throws to stop (the job past its timeout signal). */
  readonly afterWrite?: (() => undefined) | undefined;
  /**
   * Synchronous, after a read again that differed, before every further write (the delete after the last write included, when there
   * is something to delete); throws to
   * stop (the job's deadline). Nothing more is written then, and its error is thrown.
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
 * throws. `beforeRewrite` runs before every further write, that delete included (when there is one): when it throws, nothing more is written and its error
 * is thrown. A failing `read()` or `afterWrite` passes its error on and deletes nothing: what was written last stays.
 */
export async function reconcile(first: ReadResult, steps: ReconcileSteps): Promise<ReadResult> {
  let found = first;

  for (let round = 1; ; round++) {
    await steps.write(found);
    steps.afterWrite?.();
    const again = await steps.read();

    if (sameRead(found, again)) return found;
    if (round === MAX_WRITES) return await giveUp(steps, found, again);
    steps.beforeRewrite?.();
    found = again;
  }
}

/**
 * Deletes the keys of `again` that are removed, and the keys whose document in `found` (the last one written) differs from `again` or
 * is missing there: a missing document beats a stale one. A row that came back or changed meanwhile stays out until the next index().
 * Then throws `exhausted()`; an `AggregateError` of both when the delete fails.
 */
async function giveUp(steps: ReconcileSteps, found: ReadResult, again: ReadResult): Promise<never> {
  const error = steps.exhausted();
  const current = new Map(again.documents.map((document) => [keyId(document.key), documentShape(document)]));
  const removed = new Map(again.removed.map((key) => [keyId(key), key]));

  for (const document of found.documents) {
    const id = keyId(document.key);

    if (current.get(id) !== documentShape(document)) removed.set(id, document.key);
  }

  if (removed.size > 0) {
    // Only a delete is a further write: with nothing to delete, the hook has nothing to stop.
    steps.beforeRewrite?.();

    try {
      await steps.write({ documents: [], removed: [...removed.values()], failed: [] });
    } catch (writeError) {
      throw new AggregateError(
        [error, writeError],
        'The rows changed while they were written, and deleting the documents of the rows that changed failed too.',
      );
    }
  }

  throw error;
}
