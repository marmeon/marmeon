import type { Clock } from '@marmeon/core';
import { MAX_BATCH_NAME, MAX_FLOW_CHILDREN, MAX_FLOW_JOBS } from './composition.ts';
import type { NewBatch, QueuedPush, StoredBatch, StoredPush } from './driver.ts';
import type { Batch, BatchDispatchOptions, FlowOptions, JobClass, PendingJob } from './job.ts';
import { prepareRecord } from './queue.ts';
import { priorityOf, COMPOSED_RECORD_VERSION, delaySeconds } from './runner.ts';
import { QueueError, type JobRegistry } from './registry.ts';
import type { PayloadCipher } from './runner.ts';

/** The longest name of a job a batch takes, in characters: the width of the column that names a job in the stores of batches and results. */
export const MAX_BATCH_JOB_NAME = 255;

/** The continuations of a batch, in the order they are checked. */
const CONTINUATIONS = ['then', 'catch', 'finally'] as const;

/** What a batch is prepared with: the registry, the cipher and the clock a record needs. */
export interface BatchDependencies {
  readonly registry: JobRegistry;
  readonly cipher: () => Promise<PayloadCipher>;
  readonly clock: Clock;
}

/** The pairs `[job, payload]` of the continuations that are given, by name. */
export function continuationsOf(options: BatchDispatchOptions<any, any, any>): { readonly name: (typeof CONTINUATIONS)[number]; readonly pending: PendingJob }[] {
  const given: { name: (typeof CONTINUATIONS)[number]; pending: PendingJob }[] = [];
  for (const name of CONTINUATIONS) {
    const pending = (options as Record<string, unknown>)[name];
    if (pending === undefined) continue;
    if (!Array.isArray(pending) || pending.length !== 2) throw new QueueError(`The ${name} of a batch is a job class and its payload: [SummaryJob, { … }].`);
    given.push({ name, pending: pending as unknown as PendingJob });
  }
  return given;
}

/** Refuses a batch that is empty, has a name that is too long or is not text, or an `allowFailures` that is no boolean — before anything is prepared. */
export function checkBatch(jobs: unknown, options: BatchDispatchOptions<any, any, any>): readonly PendingJob[] {
  if (typeof options !== 'object' || options === null) throw new QueueError('batch() takes its options in an object.');
  if ((options as { unique?: unknown }).unique !== undefined) throw new QueueError('batch() queues no unique jobs — dispatch them one by one.');
  if (!Array.isArray(jobs) || jobs.length === 0) throw new QueueError('batch() needs at least one job.');
  for (const entry of jobs) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new QueueError('Each job of a batch is a job class and its payload: [SendMailJob, { … }].');
  }
  const { name, allowFailures } = options;
  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_BATCH_NAME)) throw new QueueError(`The name of a batch is text of at most ${MAX_BATCH_NAME} characters.`);
  if (allowFailures !== undefined && typeof allowFailures !== 'boolean') throw new QueueError('allowFailures of a batch is true or false.');
  return jobs as readonly PendingJob[];
}

/** Refuses a job whose name the stores of batches and results cannot keep. A job that is no class is left to `prepareRecord()` to refuse. */
function checkJobName(job: unknown): void {
  const name = typeof job === 'function' ? (job as { job?: unknown }).job : undefined;
  if (typeof name === 'string' && name.length > MAX_BATCH_JOB_NAME) throw new QueueError(`The name of a job in a batch is at most ${MAX_BATCH_JOB_NAME} characters, but ${name.slice(0, 40)}… has ${name.length}.`);
}

/** The queue a job goes to on its own account: its `static queue`. */
const staticQueue = (job: unknown): string | undefined => (typeof job === 'function' ? (job as Partial<JobClass>).queue : undefined);

/**
 * The batch `jobs` make, ready to hand to a store: the batch with its continuations (records that follow it, encrypted when their class says so),
 * the pushes of its members and the members' ids. Every payload is checked, the first mistake throws and nothing is written. A member runs on
 * the `queue` option, else its class's `static queue`, else `queue`; a continuation on its class's, else the option's, else `queue`.
 * Members are written with `availableAt` and the delay, continuations without: the store sets it when it queues them. @internal
 */
export async function prepareBatch(
  deps: BatchDependencies,
  jobs: readonly PendingJob[],
  options: BatchDispatchOptions<any, any, any>,
  defaults: { readonly queue: string },
): Promise<{ batch: NewBatch; pushes: QueuedPush[]; ids: string[] }> {
  const continuations = continuationsOf(options);
  for (const [job] of jobs) checkJobName(job);
  for (const { pending } of continuations) checkJobName(pending[0]);
  const delay = delaySeconds(options.delay);
  const priority = priorityOf(options.priority);
  const id = crypto.randomUUID();
  const availableAt = deps.clock.now() + Math.round(delay * 1000);
  const extra = { version: COMPOSED_RECORD_VERSION, priority } as const;

  // Every payload is checked before anything is queued: a bad one queues none.
  const members = await Promise.all(
    jobs.map(([job, payload]) => {
      const uuid = crypto.randomUUID();
      return prepareRecord(deps, job, payload, { ...extra, uuid, batch: { id, member: uuid } });
    }),
  );
  const prepared = await Promise.all(continuations.map(({ pending: [job, payload] }) => prepareRecord(deps, job, payload, { ...extra, follows: id })));

  const pushes: QueuedPush[] = members.map(({ record }, index) => ({
    queue: options.queue ?? staticQueue(jobs[index]![0]) ?? defaults.queue,
    payload: JSON.stringify({ ...record, availableAt }),
    delaySeconds: delay,
    ...(priority === 0 ? {} : { priority }),
  }));
  const follow: { -readonly [name in (typeof CONTINUATIONS)[number]]?: StoredPush } = {};
  for (const [index, { name, pending }] of continuations.entries()) {
    follow[name] = { queue: staticQueue(pending[0]) ?? options.queue ?? defaults.queue, payload: prepared[index]!.serialized, ...(priority === 0 ? {} : { priority }) };
  }
  const batch: NewBatch = {
    id,
    kind: 'batch',
    ...(options.name === undefined ? {} : { name: options.name }),
    total: jobs.length,
    allowFailures: options.allowFailures === true,
    ...follow,
  };
  return { batch, pushes, ids: members.map(({ record }) => record.uuid) };
}

/** Refuses a flow whose children are no list of 1 to 1000 pairs, whose options are no object, with a name that is too long or is not text, or an `onChildFailure` it does not know — before anything is prepared. */
export function checkFlow(children: unknown, options: FlowOptions): readonly PendingJob[] {
  if (typeof options !== 'object' || options === null) throw new QueueError('flow() takes its options in an object.');
  if ((options as { unique?: unknown }).unique !== undefined) throw new QueueError('flow() queues no unique jobs — dispatch them one by one.');
  if (!Array.isArray(children) || children.length === 0) throw new QueueError('flow() needs at least one child job.');
  if (children.length > MAX_FLOW_CHILDREN) throw new QueueError(`A flow has at most ${MAX_FLOW_CHILDREN} children, but this one has ${children.length}.`);
  // The limit of the whole flow, parent included: the list of its jobs is stored and read.
  if (children.length + 1 > MAX_FLOW_JOBS) throw new QueueError(`A flow has at most ${MAX_FLOW_JOBS} jobs.`);
  for (const entry of children) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new QueueError('Each child of a flow is a job class and its payload: [ResizeImageJob, { … }].');
  }
  for (const name of ['then', 'catch', 'finally'] as const) {
    if ((options as Record<string, unknown>)[name] !== undefined) throw new QueueError('A flow has no then, catch or finally: its parent runs after the children.');
  }
  if ((options as { allowFailures?: unknown }).allowFailures !== undefined) throw new QueueError('A flow takes onChildFailure: \'continue\' where a batch takes allowFailures.');
  const { name, onChildFailure } = options;
  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_BATCH_NAME)) throw new QueueError(`The name of a flow is text of at most ${MAX_BATCH_NAME} characters.`);
  if (onChildFailure !== undefined && onChildFailure !== 'fail' && onChildFailure !== 'continue') throw new QueueError('onChildFailure of a flow is \'fail\' or \'continue\'.');
  return children as readonly PendingJob[];
}

/**
 * The flow of `parent` and `children` ready to hand to a store: the flow with its parent (a record of version 2 that is the parent of the flow, encrypted when its class says so), the pushes of the
 * children, their ids and the parent's. Every payload is checked, the first mistake throws and nothing is written. A child runs on the `queue` option, else its class's `static queue`, else `queue`; the
 * parent on its class's, else the option's, else `queue`. Children are written with `availableAt` and the delay, the parent without: the store sets it when it queues it. @internal
 */
export async function prepareFlow(
  deps: BatchDependencies,
  parent: PendingJob,
  children: readonly PendingJob[],
  options: FlowOptions,
  defaults: { readonly queue: string },
): Promise<{ batch: NewBatch; pushes: QueuedPush[]; ids: string[]; parentId: string }> {
  checkJobName(parent[0]);
  for (const [job] of children) checkJobName(job);
  const delay = delaySeconds(options.delay);
  const priority = priorityOf(options.priority);
  const id = crypto.randomUUID();
  const availableAt = deps.clock.now() + Math.round(delay * 1000);
  const extra = { version: COMPOSED_RECORD_VERSION, priority } as const;

  // Every payload is checked before anything is queued: a bad one queues none.
  const [prepared, ...members] = await Promise.all([
    prepareRecord(deps, parent[0], parent[1], { ...extra, parentOf: id }),
    ...children.map(([job, payload]) => {
      const uuid = crypto.randomUUID();
      return prepareRecord(deps, job, payload, { ...extra, uuid, batch: { id, member: uuid } });
    }),
  ]);
  const pushes: QueuedPush[] = members.map(({ record }, index) => ({
    queue: options.queue ?? staticQueue(children[index]![0]) ?? defaults.queue,
    payload: JSON.stringify({ ...record, availableAt }),
    delaySeconds: delay,
    ...(priority === 0 ? {} : { priority }),
  }));
  const batch: NewBatch = {
    id,
    kind: 'flow',
    ...(options.name === undefined ? {} : { name: options.name }),
    total: children.length,
    allowFailures: options.onChildFailure === 'continue',
    members: members.map(({ record }) => ({ id: record.uuid, job: record.job })),
    parent: { queue: staticQueue(parent[0]) ?? options.queue ?? defaults.queue, payload: prepared.serialized, ...(priority === 0 ? {} : { priority }) },
  };
  return { batch, pushes, ids: members.map(({ record }) => record.uuid), parentId: prepared.record.uuid };
}

/**
 * Why a parent did not run: a child of its flow failed, or the flow was cancelled. `failedJobIds` are the ids of the failed children (none after a cancel). A parent that ends with it
 * lands in the failed jobs and its `failed()` runs. See `docs/queues.md#flows`.
 */
export class FlowFailedError extends QueueError {
  override name = 'FlowFailedError';
  readonly failedJobIds: readonly string[];

  constructor(message: string, failedJobIds: readonly string[]) {
    super(message);
    this.failedJobIds = failedJobIds;
  }
}

/** A batch as an app sees it: the counters and times the store holds, and what follows from them. */
export function toBatch(stored: StoredBatch): Batch {
  const processedJobs = stored.totalJobs - stored.pendingJobs;
  return {
    id: stored.id,
    name: stored.name,
    kind: stored.kind,
    totalJobs: stored.totalJobs,
    pendingJobs: stored.pendingJobs,
    processedJobs,
    failedJobs: stored.failedJobs,
    failedJobIds: [...stored.failedJobIds],
    // Rounded down: 100 means that every job is processed.
    progress: stored.totalJobs === 0 ? 100 : Math.floor((processedJobs / stored.totalJobs) * 100),
    allowFailures: stored.allowFailures,
    createdAt: stored.createdAt,
    cancelledAt: stored.cancelledAt,
    finishedAt: stored.finishedAt,
    finished: stored.finishedAt !== undefined,
    cancelled: stored.cancelledAt !== undefined,
  };
}

/**
 * The jobs a running member of `batch` adds, ready to hand to a store: records of version 2 that count to the batch, each on its class's `static queue`, else on
 * `from.queue`, and on `from.connection` only — a class that names another connection is refused, since one store holds the batch. Every payload is checked, the first mistake
 * throws and nothing is written. They take the priority `from.priority` (that of the job that adds them) and no delay, so they may run at once. @internal
 */
export async function prepareAdded(
  deps: BatchDependencies,
  batch: string,
  jobs: unknown,
  from: { readonly queue: string; readonly connection: string; readonly priority?: number },
): Promise<{ pushes: QueuedPush[]; ids: string[]; names: string[] }> {
  if (!Array.isArray(jobs) || jobs.length === 0) throw new QueueError('add() needs at least one job.');
  for (const entry of jobs) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new QueueError('Each job to add is a job class and its payload: [SendMailJob, { … }].');
  }
  const pending = jobs as readonly PendingJob[];
  for (const [job] of pending) {
    checkJobName(job);
    const connection = typeof job === 'function' ? (job as Partial<JobClass>).connection : undefined;
    if (connection !== undefined && connection !== from.connection) {
      throw new QueueError(`${(job as JobClass).job} runs on the queue connection "${connection}", but the batch lives on "${from.connection}": a batch keeps its jobs on one connection.`);
    }
  }
  const availableAt = deps.clock.now();
  const priority = priorityOf(from.priority);
  const members = await Promise.all(
    pending.map(([job, payload]) => {
      const uuid = crypto.randomUUID();
      return prepareRecord(deps, job, payload, { version: COMPOSED_RECORD_VERSION, priority, uuid, batch: { id: batch, member: uuid } });
    }),
  );
  return {
    pushes: members.map(({ record }, index) => ({ queue: staticQueue(pending[index]![0]) ?? from.queue, payload: JSON.stringify({ ...record, availableAt }), delaySeconds: 0, ...(priority === 0 ? {} : { priority }) })),
    ids: members.map(({ record }) => record.uuid),
    names: members.map(({ record }) => record.job),
  };
}
