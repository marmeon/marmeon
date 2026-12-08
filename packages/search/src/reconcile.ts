import { keyId } from './key.ts';
import type { ReadResult } from './search.ts';

/** The most times one call writes its rows while they keep changing: the job, a rebuild batch and an after-commit write. */
export const MAX_WRITES = 3;

/** @internal Whether two reads of the same keys found the same documents and the same removals. */
export function sameRead(first: ReadResult, second: ReadResult): boolean {
  // Filters keep the order toDocument() gave them, so they are compared sorted; fields are already in declared order.
  const shape = (found: ReadResult): string =>
    JSON.stringify([
      found.documents
        .map(
          (document) =>
            [
              keyId(document.key),
              { ...document, filters: Object.fromEntries(Object.entries(document.filters).sort(([a], [b]) => (a < b ? -1 : 1))) },
            ] as const,
        )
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
  /** Synchronous, after a read again that differed while writes are left, before the next write; throws to stop (the job's deadline). */
  readonly beforeRewrite?: (() => undefined) | undefined;
  /** The error thrown when the rows changed after each of the MAX_WRITES writes. */
  readonly exhausted: () => Error;
}

/** @internal Writes `first`, reads again, writes again while the read differs (MAX_WRITES writes at most); returns the read written last. */
export async function reconcile(first: ReadResult, steps: ReconcileSteps): Promise<ReadResult> {
  let found = first;

  for (let round = 1; ; round++) {
    await steps.write(found);
    steps.afterWrite?.();
    const again = await steps.read();

    if (sameRead(found, again)) return found;
    if (round === MAX_WRITES) throw steps.exhausted();
    steps.beforeRewrite?.();
    found = again;
  }
}
