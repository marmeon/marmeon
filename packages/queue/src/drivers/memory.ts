import { SystemClock, type Clock } from '@marmeon/core';
import {
  applyBatchEvent,
  batchDueForPrune,
  type BatchEvent,
  type BatchState,
  isCompositionId,
  type MemberState,
  MemberStateError,
  type MemberWrite,
  newBatchProblem,
  readBatchState,
  refusalOf,
  settlementEvent,
  settlementProblem,
  startBatch,
  toStoredBatch,
  toStoredState,
  withAvailableAt,
} from '../composition.ts';
import type {
  FailedJob,
  FailedJobStore,
  NewBatch,
  PruneBatchesOptions,
  PushOptions,
  QueueComposition,
  QueueCounts,
  QueuedPush,
  QueueDriver,
  ReleaseOptions,
  ReservedJob,
  Settlement,
  StoredBatch,
  StoredBatchState,
  StoredPush,
  StoredResult,
} from '../driver.ts';
import { availableAtOf, withReleaseFields } from '../driver.ts';
import { QueueError } from '../registry.ts';

interface Entry {
  readonly id: string;
  readonly queue: string;
  payload: string;
  attempts: number;
  reservedAt: number | undefined;
  availableAt: number;
  readonly priority: number;
}

/** The batches of a driver as stored JSON, by driver: for the tests of the composition contract, which plant and read a stored batch. @internal */
const BATCH_STORES = new WeakMap<MemoryQueueDriver, Map<string, string>>();

/** The map of a driver's stored batches (id → JSON). Not exported from the package. @internal */
export function memoryBatches(driver: MemoryQueueDriver): Map<string, string> {
  const batches = BATCH_STORES.get(driver);

  if (batches === undefined) throw new Error('Not a MemoryQueueDriver.');

  return batches;
}

/** The stored results of a driver, by id: for the tests of the composition contract, which plant a result that cannot be read. @internal */
const RESULT_STORES = new WeakMap<MemoryQueueDriver, Map<string, StoredResult>>();

/** The map of a driver's stored results. Not exported from the package. @internal */
export function memoryResults(driver: MemoryQueueDriver): Map<string, StoredResult> {
  const results = RESULT_STORES.get(driver);

  if (results === undefined) throw new Error('Not a MemoryQueueDriver.');

  return results;
}

type MemberStore = Map<
  string,
  { readonly flow: boolean; readonly members: Map<string, { readonly job: string | undefined; state: MemberState }> }
>;

/** The members of a driver's batches: for the tests of the composition contract, which plant a member state a release does not know. Not exported from the package. @internal */
const MEMBER_STORES = new WeakMap<MemoryQueueDriver, MemberStore>();

/** The member states of a driver's batches, by batch id. @internal */
export function memoryMembers(driver: MemoryQueueDriver): MemberStore {
  const members = MEMBER_STORES.get(driver);

  if (members === undefined) throw new Error('Not a MemoryQueueDriver.');

  return members;
}

/**
 * Jobs in this process's memory — what the `QueueFake` runs `app.queue.work()` on, and a driver for unit tests. Every
 * operation is synchronous, so it is atomic within the process; it is never shared between processes. It keeps batches and results too
 * (`composition()`); `ack` and `fail` settle them without an `await` between reading and writing.
 */
export class MemoryQueueDriver implements QueueDriver {
  readonly #clock: Clock;
  readonly #retryAfterSeconds: number;
  readonly #entries: Entry[] = [];
  /** Batches as the JSON of their state, so what is read is what the format says and nothing aliases the caller's objects. */
  readonly #batches = new Map<string, string>();
  /**
   * The members of each batch, outside the batch JSON: settling a job touches its own member and the counters only. A flow has an entry
   * (with its job name) for each member from `create` on, in the order it gave them; a batch gets one when a member ends.
   */
  readonly #members: MemberStore = new Map();
  readonly #results = new Map<string, StoredResult>();
  #next = 1;

  constructor(options: { clock?: Clock; retryAfterSeconds?: number } = {}) {
    BATCH_STORES.set(this, this.#batches);
    MEMBER_STORES.set(this, this.#members);
    RESULT_STORES.set(this, this.#results);
    this.#clock = options.clock ?? new SystemClock();
    this.#retryAfterSeconds = options.retryAfterSeconds ?? 90;
  }

  async push(queue: string, payload: string, delaySeconds: number, options: PushOptions = {}): Promise<string> {
    return this.#enqueue(queue, payload, delaySeconds, options.priority);
  }

  /** The one way a job enters the queue — `push`, the rest of a chain and a continuation of a batch all come through here. */
  #enqueue(queue: string, payload: string, delaySeconds: number, priority: number | undefined): string {
    const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
    const id = String(this.#next++);

    this.#entries.push({ id, queue, payload, attempts: 0, reservedAt: undefined, availableAt, priority: priority ?? 0 });

    return id;
  }

  #enqueueContinuation(continuation: StoredPush): void {
    this.#enqueue(continuation.queue, withAvailableAt(continuation.payload, this.#clock.now()), 0, continuation.priority);
  }

  async priorities(): Promise<boolean> {
    return true;
  }

  async pushMany(entries: readonly QueuedPush[]): Promise<void> {
    for (const { delaySeconds } of entries) availableAtOf(0, delaySeconds);
    for (const { queue, payload, delaySeconds, priority } of entries)
      await this.push(queue, payload, delaySeconds, priority === undefined ? undefined : { priority });
  }

  /**
   * The first of `queues` that has a claimable job (due, or with an expired claim) gives it: the one with the lowest priority, among equals the
   * one that became due first, then the oldest. A priority orders the jobs of one queue; the order of `queues` decides between queues.
   */
  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    const now = this.#clock.now();

    for (const queue of queues) {
      // Entries are kept in the order of arrival, so the first of equal priority and due time is the oldest.
      let entry: Entry | undefined;

      for (const candidate of this.#entries) {
        if (candidate.queue !== queue) continue;
        if (
          entry !== undefined &&
          (candidate.priority > entry.priority ||
            (candidate.priority === entry.priority && candidate.availableAt >= entry.availableAt))
        )
          continue;
        if (
          candidate.reservedAt === undefined
            ? candidate.availableAt <= now
            : candidate.reservedAt <= now - this.#retryAfterSeconds * 1000
        )
          entry = candidate;
      }

      if (!entry) continue;
      entry.attempts += 1;
      entry.reservedAt = now;

      return { id: entry.id, queue: entry.queue, payload: entry.payload, attempts: entry.attempts, reservedAt: now };
    }

    return undefined;
  }

  /**
   * An expired claim first (the oldest claim, then the job that became due first), as before. Otherwise each queue (but those in `except`) offers its
   * head, the due job with the lowest priority — then the earliest due, then the oldest — and the head that became due first, then the oldest, is
   * handed out. With every priority 0 that is the job that became due first; a job with a high number never keeps a queue from being asked.
   */
  async reserveAny(except: readonly string[] = []): Promise<ReservedJob | undefined> {
    const now = this.#clock.now();
    const candidates = this.#entries.filter((entry) => !except.includes(entry.queue));
    const expired = candidates.filter(
      (entry) => entry.reservedAt !== undefined && entry.reservedAt <= now - this.#retryAfterSeconds * 1000,
    );
    // Stable sorts: entries are kept in the order they were pushed (the id's order).
    let entry = expired.sort((a, b) => a.reservedAt! - b.reservedAt! || a.availableAt - b.availableAt)[0];

    if (!entry) {
      const heads = new Map<string, Entry>();

      for (const candidate of candidates) {
        if (candidate.reservedAt !== undefined || candidate.availableAt > now) continue;
        const head = heads.get(candidate.queue);

        if (
          !head ||
          candidate.priority < head.priority ||
          (candidate.priority === head.priority && candidate.availableAt < head.availableAt)
        )
          heads.set(candidate.queue, candidate);
      }

      entry = [...heads.values()].sort(
        (a, b) => a.availableAt - b.availableAt || this.#entries.indexOf(a) - this.#entries.indexOf(b),
      )[0];
    }

    if (!entry) return undefined;
    entry.attempts += 1;
    entry.reservedAt = now;

    return { id: entry.id, queue: entry.queue, payload: entry.payload, attempts: entry.attempts, reservedAt: now };
  }

  async ack(job: ReservedJob, next: readonly QueuedPush[] = [], settlement?: Settlement): Promise<boolean> {
    // Every delay is checked, and the batch read, before the claim goes: a refused successor or an unreadable batch leaves the job claimed.
    for (const { delaySeconds } of next) availableAtOf(0, delaySeconds);

    return this.#end(job, settlement, 'parentSettled', () => {
      for (const push of next) this.#enqueue(push.queue, push.payload, push.delaySeconds, push.priority);
    });
  }

  async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    const availableAt = availableAtOf(this.#clock.now(), delaySeconds);
    const entry = this.#claimed(job);

    if (!entry) return false;
    if (options.refund) entry.attempts -= 1;
    entry.reservedAt = undefined;
    entry.availableAt = availableAt;
    entry.payload = withReleaseFields(entry.payload, options);

    return true;
  }

  async fail(job: ReservedJob, settlement?: Settlement): Promise<boolean> {
    return this.#end(job, settlement, 'parentFailed', () => {});
  }

  async composition(): Promise<QueueComposition> {
    return this.#composition;
  }

  async extend(job: ReservedJob): Promise<boolean> {
    const entry = this.#claimed(job);

    if (!entry) return false;
    entry.reservedAt = this.#clock.now();

    return true;
  }

  async size(queue: string): Promise<number> {
    return this.#entries.filter((entry) => entry.queue === queue).length;
  }

  async clear(queue: string): Promise<number> {
    let kept = 0;

    for (const entry of this.#entries) {
      if (entry.queue !== queue || entry.reservedAt !== undefined) this.#entries[kept++] = entry;
    }

    const removed = this.#entries.length - kept;

    this.#entries.length = kept;

    return removed;
  }

  async counts(queue: string): Promise<QueueCounts> {
    const now = this.#clock.now();
    const entries = this.#entries.filter((entry) => entry.queue === queue);
    const reserved = entries.filter((entry) => entry.reservedAt !== undefined).length;
    const ready = entries.filter((entry) => entry.reservedAt === undefined && entry.availableAt <= now).length;

    return { ready, delayed: entries.length - reserved - ready, reserved };
  }

  async queues(): Promise<string[]> {
    return [...new Set(this.#entries.map((entry) => entry.queue))].sort();
  }

  /** Every job waiting or running, oldest first (for the fake's inspection). */
  entries(): readonly {
    readonly id: string;
    readonly queue: string;
    readonly payload: string;
    readonly attempts: number;
    readonly reserved: boolean;
    readonly availableAt: number;
    readonly priority: number;
  }[] {
    return this.#entries.map((entry) => ({
      id: entry.id,
      queue: entry.queue,
      payload: entry.payload,
      attempts: entry.attempts,
      reserved: entry.reservedAt !== undefined,
      availableAt: entry.availableAt,
      priority: entry.priority,
    }));
  }

  /**
   * Ends a claim and settles in the same synchronous step, the way a transaction would: it checks and reads everything that can refuse
   * before it writes, and writes only while the claim is held.
   */
  #end(
    job: ReservedJob,
    settlement: Settlement | undefined,
    parentEvent: 'parentSettled' | 'parentFailed',
    queueNext: () => void,
  ): boolean {
    const problem = settlementProblem(settlement);

    if (problem !== undefined) throw new QueueError(`${problem} The job stays claimed.`);
    const entry = this.#claimed(job);

    if (!entry) return false;
    const batch = settlement?.batch;
    const result = settlement?.result;
    const settled = batch === undefined ? undefined : this.#refusing(() => this.#apply(batch.id, settlementEvent(batch)));
    // The end or failure of a flow's parent: read with the batch part, so a flow this release cannot read refuses before anything is written.
    const parent =
      settlement?.parentOf === undefined
        ? undefined
        : this.#refusing(() => this.#apply(settlement.parentOf!, { type: parentEvent }));
    // The result of a job of a flow belongs to the flow, whether or not it says so; that is the only result that outlives its expiry.
    const resultBatch = result?.batch ?? (settled?.state.kind === 'flow' ? batch?.id : undefined);

    this.#entries.splice(this.#entries.indexOf(entry), 1);
    queueNext();
    if (settled?.changed === true) this.#write(settled.state, settled.push, settled.member);
    if (parent?.changed === true) this.#write(parent.state, parent.push);
    if (result !== undefined) {
      this.#results.set(result.id, {
        id: result.id,
        job: result.job,
        value: result.value,
        expiresAt: result.expiresAt,
        ...(resultBatch === undefined ? {} : { batch: resultBatch }),
      });
    }

    return true;
  }

  /** Runs `read`, and a stored batch or member state this release cannot read comes out as a `BatchRefusedError`: the claim stays held and a newer release may count the job. */
  #refusing<T>(read: () => T): T {
    try {
      return read();
    } catch (error) {
      throw refusalOf(error);
    }
  }

  /** The state of batch `id` after `event` — nothing written; `undefined` for a batch that is not here. Throws for a stored batch this release cannot read. */
  #apply(
    id: string,
    event: BatchEvent,
  ): { state: BatchState; push: StoredPush[]; changed: boolean; member?: MemberWrite } | undefined {
    const state = this.#read(id);

    if (state === undefined) return undefined;
    const member = 'member' in event ? this.#members.get(id)?.members.get(event.member)?.state : undefined;

    try {
      return applyBatchEvent(state, event, this.#clock.now(), member);
    } catch (error) {
      if (error instanceof MemberStateError)
        throw new QueueError(`A member of the batch ${id} has a state this release does not know. Nothing was changed.`);
      throw error;
    }
  }

  #read(id: string): BatchState | undefined {
    const stored = this.#batches.get(id);

    if (stored === undefined) return undefined;
    const read = readBatchState(JSON.parse(stored));

    if (read.state === undefined)
      throw new QueueError(`The stored batch ${id} cannot be read: ${read.reason}. Nothing was changed.`);

    return read.state;
  }

  #write(state: BatchState, push: readonly StoredPush[], member?: MemberWrite): void {
    this.#batches.set(state.id, JSON.stringify(state));
    if (member !== undefined) {
      const { member: id, ...ended } = member;
      let store = this.#members.get(state.id);

      if (store === undefined) this.#members.set(state.id, (store = { flow: state.kind === 'flow', members: new Map() }));
      store.members.set(id, { job: store.members.get(id)?.job, state: ended });
    }

    for (const continuation of push) this.#enqueueContinuation(continuation);
  }

  readonly #composition: QueueComposition = {
    create: async (batches: readonly NewBatch[], jobs: readonly QueuedPush[]) => {
      const now = this.#clock.now();
      const seen = new Set<string>();

      for (const batch of batches) {
        const problem = newBatchProblem(batch);

        if (problem !== undefined) throw new QueueError(problem);
        if (this.#batches.has(batch.id) || seen.has(batch.id)) throw new QueueError(`The batch ${batch.id} exists already.`);
        seen.add(batch.id);
      }

      for (const { delaySeconds } of jobs) availableAtOf(0, delaySeconds);
      const started = batches.map((batch) => startBatch(batch, now));

      for (const { state, push } of started) this.#write(state, push);
      for (const { state, members } of started) {
        if (state.kind === 'flow')
          this.#members.set(state.id, {
            flow: true,
            members: new Map(members.map(({ member, job, state: entry }) => [member, { job, state: { state: entry } }] as const)),
          });
      }

      for (const job of jobs) this.#enqueue(job.queue, job.payload, job.delaySeconds, job.priority);
    },

    find: async (id: string): Promise<StoredBatch | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const state = this.#read(id);

      if (state === undefined) return undefined;
      const store = this.#members.get(id);
      const entries = [...(store?.members ?? [])];
      const failedJobIds = entries.flatMap(([, { state: member }]) => (member.state === 'failed' ? [member.job] : []));

      return toStoredBatch(
        state,
        failedJobIds,
        state.kind === 'flow'
          ? entries.map(([memberId, { job, state: member }]) => ({
              id: memberId,
              job: job!,
              state:
                member.state === 'done' || (member.state === 'failed' && typeof member.job === 'string')
                  ? member.state
                  : ('pending' as const),
            }))
          : undefined,
      );
    },

    state: async (id: string): Promise<StoredBatchState | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const state = this.#refusing(() => this.#read(id));

      return state === undefined ? undefined : toStoredState(state);
    },

    cancel: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const applied = this.#apply(id, { type: 'cancelled' });

      if (applied?.changed !== true) return false;
      this.#write(applied.state, applied.push);

      return true;
    },

    reopenParent: async (id: string): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      const applied = this.#refusing(() => this.#apply(id, { type: 'parentReopened' }));

      if (applied === undefined || applied.state.kind !== 'flow') return false;
      if (applied.changed) this.#write(applied.state, applied.push);

      return true;
    },

    add: async (id: string, jobs: readonly QueuedPush[]): Promise<boolean> => {
      if (!isCompositionId(id)) return false;
      for (const { delaySeconds } of jobs) availableAtOf(0, delaySeconds);
      const applied = this.#apply(id, { type: 'added', count: jobs.length });

      if (applied?.changed !== true) return false;
      this.#write(applied.state, applied.push);
      for (const job of jobs) this.#enqueue(job.queue, job.payload, job.delaySeconds, job.priority);

      return true;
    },

    result: async (id: string): Promise<StoredResult | undefined> => {
      if (!isCompositionId(id)) return undefined;
      const result = this.#results.get(id);

      return result !== undefined && result.expiresAt > this.#clock.now() ? { ...result } : undefined;
    },

    results: async (batch: string): Promise<StoredResult[]> => {
      if (!isCompositionId(batch)) return [];
      if (this.#read(batch)?.kind !== 'flow') return [];
      // In the order of the flow's members, whatever order the jobs ended in.
      const found: StoredResult[] = [];

      for (const member of this.#members.get(batch)?.members.keys() ?? []) {
        const result = this.#results.get(member);

        if (result?.batch === batch) found.push({ ...result });
      }

      return found;
    },

    prune: async (options: PruneBatchesOptions): Promise<{ batches: number; results: number }> => {
      const cutoffs = [options.finishedBefore, options.failedBefore, options.cancelledBefore, options.unfinishedBefore];

      if (
        ![options.now, ...cutoffs].every(
          (time, at) => (time === undefined && at > 0) || (Number.isSafeInteger(time) && time! >= 0),
        )
      )
        throw new QueueError('Pruning takes whole epoch milliseconds of 0 or more.');
      let batches = 0;

      for (const [id, stored] of this.#batches) {
        const read = readBatchState(JSON.parse(stored));

        // A batch this release cannot read belongs to the release that wrote it.
        if (read.state === undefined) continue;
        if (!batchDueForPrune(read.state, options)) continue;
        this.#batches.delete(id);
        this.#members.delete(id);
        batches++;
      }

      let results = 0;

      for (const [id, result] of this.#results) {
        // The results of a flow outlive their expiry for as long as a stored flow lists the job as a member: its parent reads them.
        const store = result.batch === undefined ? undefined : this.#members.get(result.batch);

        if (result.expiresAt > options.now || (store?.flow === true && store.members.has(id))) continue;
        this.#results.delete(id);
        results++;
      }

      return { batches, results };
    },
  };

  #claimed(job: ReservedJob): Entry | undefined {
    return this.#entries.find(
      (entry) => entry.id === job.id && entry.attempts === job.attempts && entry.reservedAt !== undefined,
    );
  }
}

/** Failed jobs in memory — the fake's, and a driver for tests. */
export class MemoryFailedJobStore implements FailedJobStore {
  readonly #jobs = new Map<string, FailedJob>();

  async record(job: FailedJob): Promise<void> {
    this.#jobs.delete(job.uuid);
    this.#jobs.set(job.uuid, job);
  }

  async all(): Promise<FailedJob[]> {
    return [...this.#jobs.values()].reverse();
  }

  async find(uuid: string): Promise<FailedJob | undefined> {
    return this.#jobs.get(uuid);
  }

  async forget(uuid: string): Promise<boolean> {
    return this.#jobs.delete(uuid);
  }

  /** Removes the entry of `job.uuid` only while it is still `job`: same `failedAt`, `payload` and `exception`. Not on `FailedJobStore`: `queue:retry` uses it for the built-in stores. */
  async forgetIfUnchanged(job: FailedJob): Promise<boolean> {
    const stored = this.#jobs.get(job.uuid);

    if (
      stored === undefined ||
      stored.failedAt !== job.failedAt ||
      stored.payload !== job.payload ||
      stored.exception !== job.exception
    )
      return false;

    return this.#jobs.delete(job.uuid);
  }

  async flush(): Promise<number> {
    const count = this.#jobs.size;

    this.#jobs.clear();

    return count;
  }

  async prune(before: number): Promise<number> {
    let count = 0;

    for (const [uuid, job] of this.#jobs) {
      if (job.failedAt < before) {
        this.#jobs.delete(uuid);
        count++;
      }
    }

    return count;
  }
}

/** `QUEUE_FAILED_DRIVER=null`: failed jobs are only logged (by the worker), never kept. */
export class NullFailedJobStore implements FailedJobStore {
  async record(): Promise<void> {}
  async all(): Promise<FailedJob[]> {
    return [];
  }

  async find(): Promise<FailedJob | undefined> {
    return undefined;
  }

  async forget(): Promise<boolean> {
    return false;
  }

  async flush(): Promise<number> {
    return 0;
  }

  async prune(): Promise<number> {
    return 0;
  }
}
