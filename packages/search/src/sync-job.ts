import type { Clock, StandardSchemaV1 } from '@marmeon/core';
import type { JobContext } from '@marmeon/queue';
import * as v from 'valibot';
import type { SearchDriver } from './driver.ts';
import { SearchSyncError } from './drivers/meilisearch/client.ts';
import type { IndexInfo, SearchIndexes } from './registry.ts';
import { BATCH_SIZE, MAX_KEY_LENGTH, write, type IndexReader, type ReadResult, type SyncPayload } from './search.ts';
import { MAX_WRITES, reconcile, type ReconcileSteps } from './reconcile.ts';

/** What a failed attempt says about the rest: it cannot know whether another attempt follows (the sync connection runs one, a lost claim runs more). */
const WHAT_FOLLOWS =
  'the next attempt, if any, reads the rows anew; after the last one the job deletes the documents of its keys unless the index holds only what the rows vouch for';

const key = v.union([
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(MAX_KEY_LENGTH),
    v.check((text) => text.isWellFormed() && !text.includes('\u0000'), 'must be well-formed text without NUL'),
  ),
  v.pipe(v.number(), v.safeInteger()),
]);

/** @internal The validation behind `SyncSearchDocuments.schema`; format v1 of the payload, see `__fixtures__/formats/search-sync/`. */
export const syncPayloadSchema = v.strictObject({
  index: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,63}$/)),
  keys: v.pipe(v.array(key), v.minLength(1), v.maxLength(BATCH_SIZE)),
});

/** The errors of an attempt whose end the index vouches for: `failed()` deletes nothing after them. Module-internal, so no caller can forge one. */
const vouched = new WeakSet<Error>();

/**
 * The framework job behind `search.index()` and `search.remove()` on a driver that writes through the queue: reads the rows of its
 * keys through the index's `source()` when it runs and writes their documents or removes them, then reads them again and writes
 * again while they changed (at most three writes, then a delete of the documents it cannot vouch for), so the index ends with the rows' state, also when two jobs overlap. While a
 * rebuild fills a target of its own (a driver with `swap()`), every write goes to that target first, so the swap loses no change.
 * After its last attempt `failed()` deletes the documents of its keys, in the target of a running rebuild too, unless the last attempt left the index in a state its rows vouch for.
 * Carries only keys, never text. A driver error retries the job. See `docs/full-text-search.md#keeping-the-index-current`.
 */
export class SyncSearchDocuments {
  static readonly job = 'marmeon.search.sync';
  static readonly schema: StandardSchemaV1<SyncPayload> = syncPayloadSchema;
  static readonly tries = 5;
  static readonly backoff = [10, 60, 300];
  static readonly timeout = 60;

  readonly #indexes: SearchIndexes;
  readonly #reader: IndexReader;
  readonly #driver: SearchDriver;
  readonly #clock: Clock;
  readonly #target: (index: string) => Promise<string | undefined>;

  /**
   * @internal Built by `SearchServiceProvider`. `target` names the target a running rebuild of an index fills, read from
   * `search_rebuilds`; it is asked only when the driver has `swap()`.
   */
  constructor(
    indexes: SearchIndexes,
    reader: IndexReader,
    driver: SearchDriver,
    clock: Clock,
    target: (index: string) => Promise<string | undefined>,
  ) {
    this.#indexes = indexes;
    this.#reader = reader;
    this.#driver = driver;
    this.#clock = clock;
    this.#target = target;
  }

  /**
   * Writes to a rebuild target and returns what failed, if anything: the write to the index itself must happen either way. A target
   * that the Meilisearch driver reports gone was swapped in or discarded meanwhile, so the index written next is the live one: that is
   * no failure. Any other error is returned, and the attempt fails once its rounds wrote the index, so a next attempt reads the target anew.
   */
  async #writeTarget(target: IndexInfo, found: ReadResult): Promise<unknown> {
    try {
      await write(this.#driver, target, found);

      return undefined;
    } catch (error) {
      if (error instanceof SearchSyncError && error.code === 'index_not_found') return undefined;

      return error ?? new Error('The write to the rebuild target failed.');
    }
  }

  async handle(payload: SyncPayload, job: JobContext): Promise<void> {
    const Index = this.#indexes.get(payload.index);

    if (Index === undefined) {
      // Retrying cannot help: the job fails for good and stays readable in the failed jobs, nothing is dropped silently.
      return job.fail(
        `No search index is named "${payload.index}" any more (it was renamed or removed), so the documents of this job were not synced.`,
      );
    }

    const info = this.#indexes.info(Index);
    // Read once per attempt. Only a driver with swap() fills a target of its own.
    const target = this.#driver.swap === undefined ? undefined : await this.#target(payload.index);
    const targetInfo: IndexInfo | undefined = target === undefined ? undefined : { ...info, name: target };
    const ranOut = () => new Error(`The job for "${payload.index}" ran out of time after writing its rows; ${WHAT_FOLLOWS}.`);
    const started = this.#clock.now();
    let roundStarted = started;
    // The first failed write to the target: kept until the rounds are done, so the index still ends with the newest state.
    let targetFailure: unknown;
    let now = started;
    let lasted = 0;
    let exhausted: Error | undefined;
    const steps: ReconcileSteps = {
      write: async (read) => {
        // The target first, then the index itself: a swap that lands before, between or after the two writes leaves the change in
        // the index that is live afterwards.
        const failed = targetInfo === undefined ? undefined : await this.#writeTarget(targetInfo, read);

        targetFailure ??= failed;
        await write(this.#driver, info, read);
      },
      afterWrite: () => {
        // A job past its timeout stops here rather than read and write again; the worker would end it soon after.
        if (job.signal.aborted) throw ranOut();
        now = this.#clock.now();
        lasted = now - roundStarted;
        roundStarted = now;
      },
      subject: `the job for "${payload.index}"`,
      // Another job of the same rows may have read an older state and written it after this one: reading again after the write, and
      // writing again while the rows changed, leaves the state of the last write in the index.
      read: () => this.#reader.read(Index, payload.keys, { tolerant: true }),
      // No further write that would outlast the timeout is started, the delete of a last round included: a worker ends a job that runs
      // well past it, and every job it holds. The next attempt reads the rows anew and removes what this one left; after the last attempt failed() deletes the documents of the keys.
      beforeRewrite: () => {
        if (this.#clock.now() - started + lasted > SyncSearchDocuments.timeout * 1000) throw ranOut();
      },
      exhausted: () => {
        exhausted = new Error(
          `The rows of "${payload.index}" changed each of the ${MAX_WRITES} times this job wrote them; the attempt fails; ${WHAT_FOLLOWS}.`,
        );

        return exhausted;
      },
    };
    let found: ReadResult;

    try {
      found = await reconcile(await this.#reader.read(Index, payload.keys, { tolerant: true }), steps);
    } catch (error) {
      // Thrown by reconcile() after its delete went through (or had nothing to delete), and the target is current: the index holds what the rows vouch for.
      if (error === exhausted && error instanceof Error && targetFailure === undefined) vouched.add(error);

      throw error;
    }

    // The index holds the newest state; the attempt still fails, so a next attempt reads the target anew.
    if (targetFailure !== undefined) throw targetFailure;
    // The rest of the batch is written, the broken rows are out of the index; the attempt still fails, so it shows in the failed jobs.
    if (found.failed.length > 0) {
      const [first] = found.failed;

      const error = new Error(
        `${found.failed.length} of the keys of "${payload.index}" failed a check, and the index holds no document for them (keys ${found.failed.map((entry) => JSON.stringify(entry.key)).join(', ')}): ${first!.error instanceof Error ? first!.error.message : String(first!.error)}`,
        { cause: first!.error },
      );

      // The broken keys are out of the index and the rest is written: failed() leaves the index as it is.
      vouched.add(error);
      throw error;
    }
  }

  /**
   * After the last attempt: deletes the documents of all keys, in the target of a running rebuild first and then in the index, because a
   * document the rows no longer vouch for is worse than a missing one (the next `search.index()` of a row brings it back). Does nothing
   * when the last attempt ended in a state the index vouches for and within its timeout (the worker reports an attempt that ran past it
   * with an error of its own, and then the keys are deleted), or when no index has the name. A failed delete throws, after the index was
   * tried too.
   */
  async failed(payload: SyncPayload, error: Error, job: JobContext): Promise<void> {
    const Index = this.#indexes.get(payload.index);

    // The failure of handle() is already in the failed jobs.
    if (Index === undefined || vouched.has(error)) return;

    const info = this.#indexes.info(Index);
    const failures: unknown[] = [];
    let stopped = false;
    const remove = async (from: IndexInfo): Promise<void> => {
      if (job.signal.aborted) {
        stopped = true;

        return;
      }

      try {
        await write(this.#driver, from, { documents: [], removed: payload.keys });
      } catch (writeError) {
        // No index of that name: no document of it either.
        if (writeError instanceof SearchSyncError && writeError.code === 'index_not_found') return;

        failures.push(writeError ?? new Error('The delete failed.'));
      }
    };

    if (this.#driver.swap !== undefined) {
      try {
        const target = await this.#target(payload.index);

        if (target !== undefined) await remove({ ...info, name: target });
      } catch (targetError) {
        failures.push(targetError ?? new Error('The rebuild target could not be read.'));
      }
    }

    await remove(info);
    if (stopped)
      failures.push(new Error(`The job for "${payload.index}" ran out of time before it deleted the documents of its keys.`));
    if (failures.length === 0) return;

    // The worker logs only the message, so it names each cause.
    const causes = failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join('; ');
    const message = `The job for "${payload.index}" failed for good and could not delete the documents of its keys; a document can stay until the next search.index() of its row, or a rebuild (for a deleted row only with a driver that has swap()): ${causes}`;

    if (failures.length === 1) throw new Error(message, { cause: failures[0] });
    throw new AggregateError(failures, message);
  }
}
