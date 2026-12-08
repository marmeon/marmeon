import { inTransaction, type Clock } from '@marmeon/core';
import { childOutcomes, childResultValues, flowOf, prepareAdded, readState, toBatch } from './batches.ts';
import type { QueueComposition } from './driver.ts';
import { JobQueued } from './events.ts';
import type { PendingJob } from './job.ts';
import { QueueError, type JobRegistry } from './registry.ts';
import type { PayloadCipher, RunAttempt } from './runner.ts';

/** Where a running batch or flow job reads its batch from and adds to it: the worker's connection or the `sync` run's own store. */
export interface CompositionSource {
  /** The store of the connection, asked on every call; `undefined` when it keeps none. */
  readonly store: () => Promise<QueueComposition | undefined>;
  /** Why there is none: the clause that follows "keeps no batches:" and "keeps no flows:". */
  readonly noStore: () => Promise<string>;
  readonly connection: string;
  readonly registry: JobRegistry;
  readonly cipher: () => Promise<PayloadCipher>;
  readonly clock: Clock;
  readonly warn: (message: string) => void;
  readonly emit: (event: JobQueued) => Promise<void>;
  /** The connection a batch was dispatched on, where it differs from `connection`. */
  readonly batchConnection?: (id: string) => string | undefined;
}

/** What a running job reads of its batch or flow. */
export type CompositionReads = Pick<RunAttempt, 'readBatch' | 'readCancelled' | 'readChildren' | 'readChildResults'>;

/** The reads of `job.batch.get()`, `job.batch.cancelled()`, `job.children()` and `job.childResults()`. A job never reads an empty list for a flow it cannot see. */
export function compositionReads(source: CompositionSource): Required<CompositionReads> {
  /** The store, for a parent that reads its flow: a `QueueError` when there is none or the flow is gone. */
  const flowOfId = async (id: string) => {
    const store = await source.store();

    if (store === undefined)
      throw new QueueError(
        `The ${source.connection} queue connection keeps no flows: ${await source.noStore()} The children of ${id} cannot be read.`,
      );

    return { store, ...(await flowOf(store, id)) };
  };

  return {
    // Gone when the connection keeps none.
    readBatch: async (id) => {
      const found = await (await source.store())?.find(id);

      return found === undefined ? undefined : toBatch(found);
    },
    // From the state the gate reads: `undefined` when the batch is gone (the runner decides what that means for the job), `false` when the connection keeps no batches.
    readCancelled: async (id) => {
      const store = await source.store();

      if (store === undefined) return false;
      const state = await readState(store, id);

      return state === undefined ? undefined : state.cancelledAt !== undefined;
    },
    readChildren: async (id) => childOutcomes(await flowOfId(id)),
    readChildResults: async (id, job) => {
      const { store, members } = await flowOfId(id);

      return childResultValues(store, id, members, job, { cipher: source.cipher, warn: source.warn });
    },
  };
}

/**
 * Queues `jobs` into the batch `id` for a running member (`job.batch.add()`), with the priority of that member: a `QueueError` when the store refuses, so a job never believes it added what the batch does not count.
 * The order is an invariant: refuse inside a transaction first (it would see its jobs queued before the commit and keep them after a rollback), then the store, then check and prepare the jobs,
 * then `store.add`. A refusal throws with no `JobQueued`; `JobQueued` goes out only after the store took the jobs, with `source.connection`, the connection the adding job runs on, not the one the batch was dispatched on (`batchConnection`).
 */
export async function addToBatch(
  source: CompositionSource,
  queue: string,
  id: string,
  jobs: readonly PendingJob[],
  priority: number | undefined,
): Promise<string[]> {
  const { connection } = source;

  if (inTransaction())
    throw new QueueError(
      'job.batch.add() queues its jobs at once, so it cannot run inside connections.transaction(): call it after connections.transaction() has returned.',
    );
  // A member runs only after its batch was read from the store, so the store is there; a driver that lost it meanwhile is refused all the same.
  const store = await source.store();

  if (store === undefined)
    throw new QueueError(
      `The ${connection} queue connection keeps no batches: ${await source.noStore()} There is no batch to add jobs to.`,
    );
  const { pushes, ids, names } = await prepareAdded(
    { registry: source.registry, cipher: source.cipher, clock: source.clock },
    id,
    jobs,
    { queue, connection: source.batchConnection?.(id) ?? connection, ...(priority === undefined ? {} : { priority }) },
  );

  if (!(await store.add(id, pushes)))
    throw new QueueError(`The batch ${id} takes no more jobs: it is finished, cancelled, a flow or gone.`);
  for (const [index, push] of pushes.entries())
    await source.emit(new JobQueued({ connection, queue: push.queue, job: names[index]!, jobId: ids[index]!, delaySeconds: 0 }));

  return ids;
}
