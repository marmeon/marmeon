import type { Clock, StandardSchemaV1 } from '@marmeon/core';
import type { JobContext } from '@marmeon/queue';
import * as v from 'valibot';
import type { SearchDriver } from './driver.ts';
import { SearchSyncError } from './drivers/meilisearch/client.ts';
import type { IndexInfo, SearchIndexes } from './registry.ts';
import { BATCH_SIZE, MAX_KEY_LENGTH, write, type IndexReader, type ReadResult, type SyncPayload } from './search.ts';
import { MAX_WRITES, reconcile } from './reconcile.ts';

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

/**
 * The framework job behind `search.index()` and `search.remove()` on a driver that writes through the queue: reads the rows of its
 * keys through the index's `source()` when it runs and writes their documents or removes them, then reads them again and writes
 * again while they changed (at most three writes, then a delete of the documents it cannot vouch for), so the index ends with the rows' state, also when two jobs overlap. While a
 * rebuild fills a target of its own (a driver with `swap()`), every write goes to that target first, so the swap loses no change.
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
   * no failure. Any other error is returned, and the attempt fails once its rounds wrote the index, so it tries again and reads the target anew.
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
    // The last attempt has no next one to read the rows anew: what it could not delete stays until the next index() of the keys.
    const next =
      job.attempt < job.tries
        ? 'it tries again'
        : 'no attempt follows, so a document of its keys can stay until their next search.index(), or a rebuild (for a deleted row only with a driver that has swap())';
    const ranOut = () => new Error(`The job for "${payload.index}" ran out of time after writing its rows; ${next}.`);
    const started = this.#clock.now();
    let roundStarted = started;
    // The first failed write to the target: kept until the rounds are done, so the index still ends with the newest state.
    let targetFailure: unknown;
    let now = started;
    let lasted = 0;
    const found = await reconcile(await this.#reader.read(Index, payload.keys, { tolerant: true }), {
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
      // well past it, and every job it holds. The next attempt reads the rows anew and removes what this one left; after the last attempt the document stays until the next
      // index() of the row, or a rebuild (for a deleted row only with a driver that has swap()).
      beforeRewrite: () => {
        if (this.#clock.now() - started + lasted > SyncSearchDocuments.timeout * 1000) throw ranOut();
      },
      exhausted: () =>
        new Error(
          `The rows of "${payload.index}" changed each of the ${MAX_WRITES} times this job wrote them; the attempt fails, and ${job.attempt < job.tries ? 'the job tries again' : 'no attempt follows, so a document of its keys can stay until their next search.index(), or a rebuild (for a deleted row only with a driver that has swap())'}.`,
        ),
    });

    // The index holds the newest state; the attempt still fails, so it tries again and reads the target anew.
    if (targetFailure !== undefined) throw targetFailure;
    // The rest of the batch is written, the broken rows are out of the index; the attempt still fails, so it shows in the failed jobs.
    if (found.failed.length > 0) {
      const [first] = found.failed;

      throw new Error(
        `${found.failed.length} of the keys of "${payload.index}" failed a check, and the index holds no document for them (keys ${found.failed.map((entry) => JSON.stringify(entry.key)).join(', ')}): ${first!.error instanceof Error ? first!.error.message : String(first!.error)}`,
        { cause: first!.error },
      );
    }
  }
}
