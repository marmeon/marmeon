import type { Clock, Resolver } from '@marmeon/core';
import type { Transaction } from '@marmeon/database';
import { MAX_DELAY_SECONDS, QueueError } from './registry.ts';

/**
 * A queued job as the queue stores it — the same for every driver. `payload` is the JSON of a {@link JobRecord}.
 */
export interface QueuedJob {
  /** The driver's own id of this entry (a row id, a list entry) — not the job's id, which is in the payload. */
  readonly id: string;
  readonly queue: string;
  readonly payload: string;
}

/** A job a worker has claimed: `attempts` already counts this attempt. */
export interface ReservedJob extends QueuedJob {
  readonly attempts: number;
  /** When it was claimed (epoch ms, the queue's clock). */
  readonly reservedAt: number;
}

/** How {@link QueueDriver.release} puts a job back. */
export interface ReleaseOptions {
  /**
   * Give the attempt back: the next claim is this attempt again — and carries the same claim token (`attempts`). Safe because a
   * worker never touches a claim it released, and an older, expired claim has a lower count than any claim after it.
   */
  readonly refund?: boolean;
  /**
   * When the job can be claimed again (epoch ms). A driver that keeps the payload writes it into the stored payload's `availableAt`
   * field, so a worker that cannot read the record yet counts how long it waited from here. Optional: a driver that ignores it
   * leaves the payload as it was.
   */
  readonly availableAt?: number;
  /**
   * How many attempts of the job ended with a thrown error, this one included — only given for a job class with `static maxExceptions`.
   * A driver that keeps the payload writes it, like `availableAt`, into the stored payload's `exceptions` field. Optional: a driver that
   * keeps no count starts it at 1 on every attempt, so a `maxExceptions` of 2 or more ends no job earlier — `tries` stays the limit.
   */
  readonly exceptions?: number;
}

/**
 * `payload` with the fields of `fields` that are given set (`availableAt`, `exceptions`) — unchanged when it is no JSON object.
 * For drivers that honour {@link ReleaseOptions}. @internal
 */
export function withReleaseFields(payload: string, fields: Pick<ReleaseOptions, 'availableAt' | 'exceptions'>): string {
  if (fields.availableAt === undefined && fields.exceptions === undefined) return payload;
  try {
    const value: unknown = JSON.parse(payload);

    if (typeof value !== 'object' || value === null || Array.isArray(value)) return payload;

    return JSON.stringify({
      ...value,
      ...(fields.availableAt === undefined ? {} : { availableAt: fields.availableAt }),
      ...(fields.exceptions === undefined ? {} : { exceptions: fields.exceptions }),
    });
  } catch {
    return payload;
  }
}

/**
 * When a job queued `delaySeconds` from `now` is available (epoch ms). Throws a {@link QueueError} for a delay that is not a finite
 * number or is above {@link MAX_DELAY_SECONDS}; a negative delay is due at once (it counts as 0). A driver calls it before it writes anything. @internal
 */
export function availableAtOf(now: number, delaySeconds: number): number {
  if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds > MAX_DELAY_SECONDS) {
    throw new QueueError(
      `A delay must be a finite number of seconds up to ${MAX_DELAY_SECONDS}, not ${typeof delaySeconds === 'number' ? String(delaySeconds) : `a value of type ${delaySeconds === null ? 'null' : typeof delaySeconds}`}.`,
    );
  }

  return now + Math.round(Math.max(0, delaySeconds) * 1000);
}

/** A job to queue: what `push` takes, and what `ack` queues together with the acknowledgement (the next job of a chain). */
export interface QueuedPush {
  readonly queue: string;
  readonly payload: string;
  /** The job's priority (a whole number, lower first) when it is not 0 — a driver that orders by `priority` takes it from here. */
  readonly priority?: number;
  /** Seconds before it may be claimed. A delay that is not finite or is above 2147483647 is refused with a `QueueError` before anything is written; see `docs/drivers.md#queue-drivers-and-failed-job-stores`. */
  readonly delaySeconds: number;
}

/** What {@link QueueDriver.push} takes besides the job. */
export interface PushOptions {
  /** The job's priority — a whole number from -1000 to 1000, lower first; absent for 0. Only given to a driver whose `priorities()` resolves true. */
  readonly priority?: number;
}

/** A queue's jobs by state — see {@link QueueDriver.counts}. */
export interface QueueCounts {
  readonly ready: number;
  readonly delayed: number;
  readonly reserved: number;
}

/** How long {@link QueueDriver.wait} may block, and what ends it early. */
export interface QueueWaitOptions {
  /** The longest the wait lasts, in seconds. */
  readonly seconds: number;
  /** Ends the wait at once when aborted. */
  readonly signal?: AbortSignal;
}

/**
 * The contract of a queue driver: `sync` runs at once, `database` keeps jobs in the `jobs` table, `redis` in
 * lists. A claim must be atomic across processes — two workers never hold the same job at once — and counts the
 * attempt. `ack`, `release`, `fail` and `extend` act only on the claim they are given: if the claim expired (after `retryAfterSeconds`)
 * and another worker holds the job now, they change nothing and return false. A driver that expects `retryAfterSeconds` to guard
 * its claims must honour it in `reserve`: a claim older than `retryAfterSeconds` is taken again — a driver that ignores it runs a
 * job twice while the first worker still holds it. The payload arrives as the queue stores it, already encrypted for an
 * encrypted job. Packages and apps bring their own: see `docs/drivers.md#queue-drivers-and-failed-job-stores`.
 *
 * Optional members: `reserveAny`, `counts` and `pushMany` are conveniences (the worker goes round `queues()` itself, the devtools show less, `bulk()` pushes one by one); `extend` renews a claim (without it a claim holds `retryAfterSeconds` from when it was made); `wait` lets a caller wait for a job instead of sleeping and asking again; `priorities` says whether the driver orders jobs by their priority; `clear` removes the waiting and delayed jobs of a queue, never a claimed one (`queue:clear`); `composition` keeps the state of batches and flows and the results of jobs, which `ack` and `fail` settle atomically; `using` and `joinsTransaction`
 * decide what a dispatch inside a database transaction does — without them the job is held until the outermost commit and dropped on a rollback, and `queue.using(trx)` refuses.
 */
export interface QueueDriver {
  /** Queues `payload` on `queue`, to be claimed no earlier than `delaySeconds` from now. Returns the entry's id. A delay that is not finite or is above 2147483647 is refused with a `QueueError` before anything is written; see `docs/drivers.md#queue-drivers-and-failed-job-stores`. */
  push(queue: string, payload: string, delaySeconds: number, options?: PushOptions): Promise<string>;
  /**
   * Resolves exactly `true` when the driver takes the jobs of one queue by `priority`, lower first, before their order of arrival. A priority orders
   * the jobs within one queue only: `reserve` still takes the queues in the order given, and `reserveAny` picks its queue by when the queue's head became due (`database`, `memory`) or goes round the queues, each giving its lowest priority (`redis`). Without this
   * method, or when it resolves anything but `true`, a dispatch with a priority other than 0 is refused with a `QueueError`.
   * See `docs/queues.md#priorities`.
   */
  priorities?(): Promise<boolean>;
  /**
   * Queues several jobs in one go, in the order given — what `queue.bulk()` calls for more than one job. A driver writes them as
   * one unit where its store allows: the `database` driver in a few multi-row inserts (all or none, unless it writes into a transaction of
   * the app, which then decides), `redis` in one atomic script call (no other client sees part of the batch). Optional: without it the queue calls `push` for each job in turn, and a
   * failure midway leaves the earlier jobs queued. Delays and the `using` and `joinsTransaction` rules are those of `push`.
   */
  pushMany?(entries: readonly QueuedPush[]): Promise<void>;
  /**
   * Claims the next available job of the first queue (in order) that has one — also a job whose claim is older than
   * `retryAfterSeconds` (its worker died). Increments `attempts`. `undefined` when there is none. A driver that orders by `priority`
   * takes the lowest one of that queue.
   */
  reserve(queues: readonly string[]): Promise<ReservedJob | undefined>;
  /**
   * Claims a job of any queue but those in `except` — every queue taken fairly: what `queue:work` without `--queue` (or
   * the `*` of `--queue=mail,*`) asks for. The `database` driver takes the oldest due job of all queues in one claim (with priorities: the head of each queue, the one that became due first), `redis`
   * goes round its queues (the one after the queue it took from last comes first). The same claim as `reserve` otherwise:
   * atomic, counts the attempt, takes expired claims again. A driver that orders by `priority` takes within each queue the lowest priority first; `database` and `memory` pick the queue whose head became due first, `redis` goes round its queues.
   * Optional: without it the worker goes round `queues()` itself.
   */
  reserveAny?(except?: readonly string[]): Promise<ReservedJob | undefined>;
  /**
   * Done: the job leaves the queue — and `next` (the rest of a chain) is queued in the same atomic step: both happen, or
   * neither (a database transaction, one Lua script). Only while the claim is this worker's: an expired claim queues
   * nothing — the worker that holds the job now hands the chain on. A `settlement` (how the job ended for its batch, and its result; only given by a
   * queue whose driver has `composition`) is written in the same step and only while the claim is held: when this returns `false`, no part of it is
   * written. A settlement that is invalid (an id that is no UUID, an unknown outcome) is refused with a `QueueError` before anything changes and the
   * claim stays held; a valid one for a batch the store does not hold changes nothing about the acknowledgement.
   * Throw a `QueueError` only for a settlement that can never be written; the worker then writes the job again without its batch part. A refusal that may pass later must be another error: the claim stays held. A stored batch of a
   * format this release does not read, or a member state it does not know, is a {@link BatchRefusedError}: the worker then acknowledges a job that ran without its count and records an entry of the failed jobs that `queue:retry` can run again.
   * See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
   */
  ack(job: ReservedJob, next?: readonly QueuedPush[], settlement?: Settlement): Promise<boolean>;
  /**
   * Back to the queue, available again in `delaySeconds`; the attempt stays counted — unless `refund`: then it is given back,
   * because the job never ran (`job.once` found its key busy in another attempt, or this worker cannot run it yet) or was stopped with its worker. A driver that
   * ignores it fails jobs held during a deploy. A `delaySeconds` that is not finite or is above 2147483647 is refused with a `QueueError` before anything is written. See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
   */
  release(job: ReservedJob, delaySeconds: number, options?: ReleaseOptions): Promise<boolean>;
  /**
   * Leaves the queue for good — the worker has recorded it in the failed jobs first. A `settlement` is written in the same atomic step
   * and only while the claim is held, and refused when invalid, like that of `ack`: `false` means none of it is written. A `QueueError` follows the rule of `ack`, and so does a {@link BatchRefusedError}: the worker then calls `fail` again without a settlement, under the same claim, so the job leaves the queue uncounted.
   */
  fail(job: ReservedJob, settlement?: Settlement): Promise<boolean>;
  /**
   * Renews the claim of `job`: it holds another `retryAfterSeconds` from now. `false` when another worker holds the job or the job
   * left the queue; it may also be `false` once the claim expired, though nobody took the job yet. Only `true` means the claim is
   * held. It acts only on the claim it is given (its token, `attempts`), and never brings back a job that was acknowledged, failed
   * or released. A caller never renews a claim it released: a refunded claim carries the token of the next one. Optional: without it
   * a claim holds `retryAfterSeconds` from when it was made, and a job's `timeout` plus the worker's stop timeout must stay below it.
   * See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
   */
  extend?(job: ReservedJob): Promise<boolean>;
  /**
   * Resolves when a job may be claimable on one of `queues` — every queue the driver knows when the wait starts, when `undefined` —
   * after at most `options.seconds`, or at once when `options.signal` aborts. A hint, never a claim: a job may be gone by the time the
   * caller reserves. It rejects when the driver cannot wait. Optional: without it a caller sleeps and asks again.
   * See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
   */
  wait?(queues: readonly string[] | undefined, options: QueueWaitOptions): Promise<void>;
  /**
   * Removes the jobs that wait or are delayed on `queue` and returns how many. A claimed job stays, also one whose claim expired; a job that a claim already moved back to waiting counts as waiting. Optional: without
   * it `queue:clear` refuses. See `docs/queues.md#clearing-a-queue`.
   */
  clear?(queue: string): Promise<number>;
  /** Jobs waiting, delayed or running on `queue`. */
  size(queue: string): Promise<number>;
  /**
   * What `size` counts, split up — jobs ready to be claimed, delayed (not yet due, or released for a later retry) and reserved
   * (claimed by a worker: running, or an expired claim of a worker that died). Optional: for the devtools' queue view.
   */
  counts?(queue: string): Promise<QueueCounts>;
  /** The queues that hold jobs (or held some — a driver may remember a queue after it ran empty), sorted — `queue:size`, the worker's look at the queues it does not take. */
  queues(): Promise<string[]>;
  /**
   * The store for batches, flows and job results, or `undefined` while the driver cannot keep them (a missing table, say) — the queue then treats it
   * like a driver without the method. Optional: for a driver without a store the queue never passes a `settlement`, and a call that needs a store
   * is refused with a `QueueError`. A driver with `using` and `composition` returns from `using(trx)` a store that writes through `trx`.
   * See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
   */
  composition?(): Promise<QueueComposition | undefined>;
  /** Drivers that keep jobs in the database: the same driver writing through a transaction. */
  using?(transaction: Transaction<any>): QueueDriver;
  /**
   * Drivers that keep jobs in the database: whether a push now writes into the ambient transaction of the current call
   * chain — then the job commits or rolls back with it. When this is missing or false, a dispatch inside a
   * transaction waits for its commit (`afterCommit`) and is dropped on a rollback.
   */
  joinsTransaction?(): Promise<boolean>;
}

/** A job a batch or flow queues itself when its condition holds (a continuation): a {@link QueuedPush} without a delay, due at once. The payload has no `availableAt` yet; the store writes it when it queues the job. */
export interface StoredPush {
  readonly queue: string;
  readonly payload: string;
  /** A whole number from -1000 to 1000, absent for 0. */
  readonly priority?: number;
}

/** A job that belongs to a flow (a member): its own id and the job name (`static job`). */
export interface BatchMember {
  readonly id: string;
  readonly job: string;
}

/** A member of a flow as the store reports it: where it stands, `done` for a job that succeeded or was skipped (it has ended, not necessarily run), `failed`, or `pending` while it waits, is delayed or runs. */
export interface StoredMember extends BatchMember {
  readonly state: 'pending' | 'done' | 'failed';
}

/** A batch or flow to create — see {@link QueueComposition.create}. `then`, `catch` and `finally` belong to a batch, `parent` to a flow. */
export interface NewBatch {
  /** A UUID. */
  readonly id: string;
  readonly kind: 'batch' | 'flow';
  readonly name?: string;
  /** How many jobs belong to it; every one has to be acknowledged, skipped or failed. */
  readonly total: number;
  /** Whether the batch goes on after a job failed; for a flow, whether it goes on after a child failed. */
  readonly allowFailures: boolean;
  /** The jobs of a flow node: one entry for each of `total` (at most 1000), each id once. A batch has none. */
  readonly members?: readonly BatchMember[];
  readonly then?: StoredPush;
  readonly catch?: StoredPush;
  readonly finally?: StoredPush;
  readonly parent?: StoredPush;
}

/** How one job ended, for the batch it belongs to — the part of a {@link Settlement} that the store counts. */
export interface BatchSettlement {
  /** The batch's id. */
  readonly id: string;
  /** The job's id as a member of the batch. */
  readonly member: string;
  readonly outcome: 'succeeded' | 'skipped' | 'failed';
  /** The job's id — what `failedJobIds` of the batch lists for a failure. */
  readonly job: string;
}

/** The result of a job, written with its acknowledgement. `value` is the stored envelope; the driver keeps it as it is. */
export interface ResultWrite {
  /** The job's id. */
  readonly id: string;
  /** The job's name (`static job`). */
  readonly job: string;
  readonly value: string;
  /** Epoch ms: the result is read no more from here. */
  readonly expiresAt: number;
  /**
   * The flow the job is a member of; its results stay as long as the flow lists the job as a member, past their expiry. A store takes it from
   * the settlement's batch when that is a flow and this is not given; when both are given they have to be the same batch. A result of a job
   * of a plain batch is removed once it expires.
   */
  readonly batch?: string;
}

/**
 * What a store throws when it cannot read or write a batch now, but a worker of another release could: the stored batch has a format version this release does not read (or is broken), or one of
 * its members has a state this release does not know, or (the `database` driver) the tables of batches are missing. A store throws it from `ack` and `fail` with a settlement (nothing is written), and from `state`. It is no
 * {@link QueueError}: a `QueueError` from `ack` or `fail` means a settlement that can never be written, which the worker then writes again without its batch part. See `docs/drivers.md#queue-drivers-and-failed-job-stores`.
 */
export class BatchRefusedError extends Error {
  override name = 'BatchRefusedError';
}

/** What `ack` and `fail` write besides ending the claim: how the job ended for its batch (a settlement of the batch) and its result. */
export interface Settlement {
  readonly batch?: BatchSettlement;
  readonly result?: ResultWrite;
  /**
   * The id of the flow whose parent job this ends. With `ack` (it succeeded or discarded itself) the store records `parentSettledAt` on the flow, once; with `fail`
   * (it failed for good) it records `parentFailedAt`, anew with each failure; in the same step. A retry ends nothing. Independent of `batch`: the parent of a nested flow is a member of its outer flow as well.
   * A flow the store cannot read is refused like a batch (a `BatchRefusedError`); the worker then writes the job again without this note, and the flow is pruned like one whose parent has not ended (by `cancelledBefore` or `unfinishedBefore` only).
   */
  readonly parentOf?: string;
}

/** A batch as the store reports it: counters and ids, never a payload. */
export interface StoredBatch {
  /** The format version of the stored structure. */
  readonly v: number;
  readonly id: string;
  readonly kind: 'batch' | 'flow';
  readonly name?: string;
  readonly totalJobs: number;
  /** Jobs that have not succeeded or been skipped; a failed job stays counted until a retry succeeds. */
  readonly pendingJobs: number;
  readonly failedJobs: number;
  /** In no promised order. `find` lists every failed job: as many ids as `failedJobs` counts, because `queue:retry` decides by this list whether a cancelled batch counts a job as failed. */
  readonly failedJobIds: readonly string[];
  readonly allowFailures: boolean;
  /** The members of a flow with their state, in the order `create` was given them; a batch has none. */
  readonly members?: readonly StoredMember[];
  /** Epoch ms. */
  readonly createdAt: number;
  readonly cancelledAt?: number;
  readonly finishedAt?: number;
}

/**
 * A batch as {@link QueueComposition.state} reports it: what {@link StoredBatch} holds without the lists that grow with the jobs that ended
 * (`failedJobIds`, `members`), so that reading it costs the same for a batch of ten jobs and one of a million.
 */
export type StoredBatchState = Omit<StoredBatch, 'members' | 'failedJobIds'>;

/** A job result as the store keeps it. */
export interface StoredResult {
  readonly id: string;
  readonly job: string;
  readonly value: string;
  readonly expiresAt: number;
  readonly batch?: string;
}

/**
 * What {@link QueueComposition.prune} removes (whole epoch ms, 0 or more): batches that finished, were cancelled or began strictly before a given time, and results that expired by `now`.
 * A batch that finished with nothing open (every job succeeded or was skipped, or the batch is cancelled) goes by `finishedBefore`; one that finished while a
 * job of it has failed for good (`pendingJobs` above 0, not cancelled) goes by `failedBefore` only, and stays without it, because `queue:retry` can still put that job back.
 * A flow goes with its parent: by `finishedBefore` from the end of the parent (`parentSettledAt`), by `failedBefore` from the last failure of the parent (`parentFailedAt`), and while the parent has not ended only as an unfinished batch (`unfinishedBefore`, `cancelledBefore`).
 */
export interface PruneBatchesOptions {
  readonly now: number;
  readonly finishedBefore?: number;
  readonly failedBefore?: number;
  readonly cancelledBefore?: number;
  readonly unfinishedBefore?: number;
}

/**
 * The store of batches, flows and results that a driver offers with `composition`. An id that is not a lowercase UUID gives `undefined`,
 * `false` or `[]`, and a store never uses it in a key or a statement. `create` throws a `QueueError` for a batch it cannot keep. A batch
 * stored in another format version is never read or written: `ack` and `fail` with a settlement, `state` and `reopenParent` throw a {@link BatchRefusedError}, every other method that reads batches throws a `QueueError`, and `prune` skips
 * it. Besides the batch structure (counters, timestamps, continuations) the store keeps the state of each member (a flow's members from `create` on, a batch's members once they ended), so that
 * settling a job reads and writes its own member and the counters only; a member is counted at most once, which a store guarantees with a
 * key that is unique per batch and member. See `docs/drivers.md#counting-rules-of-a-batch`.
 */
export interface QueueComposition {
  /** Creates the batches and queues `jobs` — all or nothing: a refused batch or job leaves nothing behind. A batch of no job queues its due continuations at once. It follows the `using` and `joinsTransaction` rules of `push`. */
  create(batches: readonly NewBatch[], jobs: readonly QueuedPush[]): Promise<void>;
  find(id: string): Promise<StoredBatch | undefined>;
  /**
   * Like `find`, without the failed ids and the members: the store reads the batch's own record and the counters, never a row or an entry per job that ended. A worker gates
   * every member of a batch with it and `job.batch.cancelled()` answers from it, so its cost must not grow with the batch. It is optional: a store without it is read with `find`.
   * The same rules as `find` hold (an id that is no lowercase UUID or an unknown batch gives `undefined`), except that a batch of another format version or a broken one throws a {@link BatchRefusedError}.
   */
  state?(id: string): Promise<StoredBatchState | undefined>;
  /** `false` when the batch is unknown, has finished (every job ran) or is cancelled already. A flow queues its parent at once. */
  cancel(id: string): Promise<boolean>;
  /**
   * Clears the failure of a flow's parent (`parentFailedAt`), because the parent is queued again: until it ends, the flow is kept like one whose parent
   * waits. `true` for a stored flow (also one that had no mark), `false` for an unknown or invalid id and for a plain batch. Throws a `BatchRefusedError` for a batch it cannot read (another format version, a broken record), which a newer release may own.
   */
  reopenParent(flow: string): Promise<boolean>;
  /** Queues `jobs` into the batch and counts them in one step. `false`, and nothing queued, for a flow, a cancelled batch, a finished one (all jobs ran), an unknown or invalid id, and no jobs. */
  add(id: string, jobs: readonly QueuedPush[]): Promise<boolean>;
  /** The result of the job `id` — only while `expiresAt` is in the future. */
  result(id: string): Promise<StoredResult | undefined>;
  /** The results of the jobs of a flow (those whose id is one of its members), whether they expired or not, in the order of the flow's members. An entry a store cannot read as a result comes back all the same, with an empty `job`, so that reading it gives `undefined` and is not mistaken for a job that kept none. */
  results(batch: string): Promise<StoredResult[]>;
  /** Removes what the options name (a finished batch with a failed job only by `failedBefore`, a flow by what happened to its parent) and results that expired, except those of the members of a flow that is still stored. Throws a `QueueError` for a time that is not a whole number of epoch ms of 0 or more. Returns how many of each. */
  prune(options: PruneBatchesOptions): Promise<{ batches: number; results: number }>;
}

/** What a {@link QueueDriverFactory} is given. */
export interface QueueDriverContext {
  /** The connection's name — the name the driver was registered under (`QUEUE_DRIVER=sqs`). */
  readonly name: string;
  readonly container: Resolver;
  readonly clock: Clock;
}

/** A connection a custom driver provides: the driver, the queue it uses by default and how long a claim holds. */
export interface QueueConnection {
  readonly driver: QueueDriver;
  /** The queue a job goes to when it names none. */
  readonly queue: string;
  /** Seconds before a claim may be taken again; positive. Unless the driver renews claims (`extend`), `queue:work` checks every job's timeout against it; see `docs/queues.md#timeouts-and-retryafterseconds`. */
  readonly retryAfterSeconds: number;
}

/** Creates a queue connection: `static queueDrivers = { sqs: (context) => … }` on a service provider. */
export type QueueDriverFactory = (context: QueueDriverContext) => QueueConnection;

/** What a {@link FailedJobStoreFactory} is given. */
export interface FailedJobStoreContext {
  readonly container: Resolver;
}

/** Creates a failed-job store: `static failedJobDrivers = { dynamo: (context) => … }` on a service provider. */
export type FailedJobStoreFactory = (context: FailedJobStoreContext) => FailedJobStore;

/**
 * The payload column: the job's identity, its data and the retry policy it was dispatched with (so a worker of an
 * older or newer release handles the retries the job was dispatched for — also when it does not know the job).
 */
export interface JobRecord {
  /**
   * The record's format version — the one field whose name and meaning never change. A worker runs only versions it can read
   * and puts newer ones back for a worker that can; a record without it (queued before records were versioned) never runs.
   * See `docs/queues.md#deploying-while-jobs-wait`.
   */
  readonly v: number;
  /** The job's id, stable over retries. */
  readonly uuid: string;
  /** `static job`. */
  readonly job: string;
  /** The payload — or, with `encrypted`, its ciphertext. */
  readonly data: unknown;
  readonly encrypted?: true;
  readonly tries: number;
  /** Seconds before each retry. */
  readonly backoff: readonly number[];
  /** When it was first dispatched (epoch ms). */
  readonly dispatchedAt: number;
  /** When it could first be claimed (epoch ms): its delay over, its turn in a chain, a retry. Set by whatever pushes it. */
  readonly availableAt?: number;
  /**
   * How many attempts ended with a thrown error (a timeout counts when the job stops at it) — kept only for a job class with `static maxExceptions`, and
   * written by the driver on `release`. Read by a worker whose class sets `maxExceptions` alone, so no record version is needed;
   * `queue:retry` drops it. See `docs/queues.md#limits-by-time-and-by-errors`.
   */
  readonly exceptions?: number;
  /** Where it stands among the jobs of its queue (`dispatch(…, { priority })`): a whole number from -1000 to 1000, lower first; kept only when it is not 0. See `docs/queues.md#priorities`. */
  readonly priority?: number;
  /** A unique job (`dispatch(…, { unique })`): the lock that keeps a second one off the queue, and when the worker frees it. A job dispatched with `uniqueUntil: 'expiry'` stores none: no worker frees it. */
  readonly unique?: UniqueRecord;
  /** The rest of its chain (`queue.chain([...])`): queued one after the other, each when the one before succeeded. */
  readonly chain?: readonly JobRecord[];
  /**
   * The batch or flow this job counts to: `id` is the batch, `member` the job's own id there. Read from version 2 on. All records of
   * one chain carry one version: a record of a batch or flow, every link of its chain, and the head of a chain that holds such a record
   * are written as version 2; a worker of the release before holds such a record
   * (see `docs/queues.md#deploying-while-jobs-wait`).
   */
  readonly batch?: { readonly id: string; readonly member: string };
  /** The id of the batch this job is a `then`, `catch` or `finally` of. Version 2; never together with `parentOf`. */
  readonly follows?: string;
  /** The id of the flow this job is the parent of. Version 2; never together with `follows`. */
  readonly parentOf?: string;
  /** The request it was dispatched in (its `x-request-id`) — what the devtools and logs link the job to. */
  readonly requestId?: string;
  /** The trace context it was dispatched in (W3C `traceparent`) — when a tracer (`@marmeon/otel`) gave one. */
  readonly traceparent?: string;
  /**
   * Queued by an error reporter, or by a job that was: if it fails for good it is logged and not reported again (a reporter that
   * queues an alert would otherwise loop). Older workers do not know the field and report such a failure.
   */
  readonly fromReporter?: true;
  /**
   * How the job ended for its batch when a worker wrote it into the failed jobs: `failed` for a failure (counted or not), `succeeded` for a run whose count
   * the store refused. Only a member of a batch carries it, and `queue:retry` queues it with the record. A worker that finds `failed` on a member of a
   * cancelled batch counts it as failed without running it and keeps its failed entry, where it skips any other member; any value but `succeeded` reads
   * as `failed`. Older workers do not know the field and skip the member. See `docs/queues.md#failed-jobs`.
   */
  readonly outcome?: 'succeeded' | 'failed';
}

/** The unique lock of a job, as its record carries it: the lock's name (the job's id is its owner), how long it holds, until when. */
export interface UniqueRecord {
  /** The lock's name in the cache: `queue:unique:<job>:<key>`. */
  readonly lock: string;
  /** The key as dispatched (`unique: 'stats:7'`). */
  readonly key: string;
  /** Seconds the lock holds at most. */
  readonly for: number;
  /** `processing`: freed right before the job's `handle()` runs; `done`: when it leaves the queue (processed, failed, discarded). */
  readonly until: 'processing' | 'done';
}

/** Seconds before attempt `attempt + 1`, after attempt `attempt` failed: the attempt's entry of `backoff`, else its last. */
export function backoffDelay(backoff: readonly number[], attempt: number): number {
  if (backoff.length === 0) return 0;

  return backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0;
}

/** A failed job, as `failed_jobs` keeps it. */
export interface FailedJob {
  /** The job's id. */
  readonly uuid: string;
  readonly connection: string;
  readonly queue: string;
  /** The job's name (`static job`), or `?` when the payload was not even a job record. */
  readonly job: string;
  /** The payload as it was queued (encrypted payloads stay encrypted); a member of a batch carries its `outcome` too. */
  readonly payload: string;
  /** Why it failed: the error with its stack, redacted like a log entry. */
  readonly exception: string;
  /** Epoch ms. */
  readonly failedAt: number;
}

/** Where failed jobs go: the `failed_jobs` table, or memory (tests). */
export interface FailedJobStore {
  /** Records a failure — again for the same job id replaces the entry. */
  record(job: FailedJob): Promise<void>;
  /** Newest first. */
  all(): Promise<FailedJob[]>;
  find(uuid: string): Promise<FailedJob | undefined>;
  forget(uuid: string): Promise<boolean>;
  /** Removes every failed job; returns how many. */
  flush(): Promise<number>;
  /** Removes failed jobs that failed before `before` (epoch ms); returns how many. */
  prune(before: number): Promise<number>;
}
