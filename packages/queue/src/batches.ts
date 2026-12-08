import type { Clock } from '@marmeon/core';
import { MAX_BATCH_NAME, MAX_FLOW_CHILDREN, MAX_FLOW_DEPTH, MAX_FLOW_JOBS, refusalOf } from './composition.ts';
import type {
  JobRecord,
  NewBatch,
  QueueComposition,
  QueuedPush,
  StoredBatch,
  StoredBatchState,
  StoredMember,
  StoredPush,
} from './driver.ts';
import type {
  Batch,
  BatchDispatchOptions,
  ChildOutcome,
  DispatchedFlow,
  FlowNode,
  FlowNodeOptions,
  FlowOptions,
  JobClass,
  PendingJob,
} from './job.ts';
import { JobResultError, readResult } from './results.ts';
import { prepareRecord } from './queue.ts';
import { priorityOf, COMPOSED_RECORD_VERSION, delaySeconds } from './runner.ts';
import { MAX_JOB_NAME_LENGTH, QueueError, type JobRegistry } from './registry.ts';
import type { PayloadCipher } from './runner.ts';

/** The longest name of a job a batch takes, in characters: the width of the column that names a job in the stores of batches and results. */
export const MAX_BATCH_JOB_NAME = MAX_JOB_NAME_LENGTH;

/** The continuations of a batch, in the order they are checked. */
const CONTINUATIONS = ['then', 'catch', 'finally'] as const;

/** What a batch is prepared with: the registry, the cipher and the clock a record needs. */
export interface BatchDependencies {
  readonly registry: JobRegistry;
  readonly cipher: () => Promise<PayloadCipher>;
  readonly clock: Clock;
}

/** The pairs `[job, payload]` of the continuations that are given, by name. */
export function continuationsOf(
  options: BatchDispatchOptions<any, any, any>,
): { readonly name: (typeof CONTINUATIONS)[number]; readonly pending: PendingJob }[] {
  const given: { name: (typeof CONTINUATIONS)[number]; pending: PendingJob }[] = [];

  for (const name of CONTINUATIONS) {
    const pending = (options as Record<string, unknown>)[name];

    if (pending === undefined) continue;
    if (!Array.isArray(pending) || pending.length !== 2)
      throw new QueueError(`The ${name} of a batch is a job class and its payload: [SummaryJob, { … }].`);
    given.push({ name, pending: pending as unknown as PendingJob });
  }

  return given;
}

/** Refuses a batch that is empty, has a name that is too long or is not text, or an `allowFailures` that is no boolean — before anything is prepared. */
export function checkBatch(jobs: unknown, options: BatchDispatchOptions<any, any, any>): readonly PendingJob[] {
  if (typeof options !== 'object' || options === null) throw new QueueError('batch() takes its options in an object.');
  if ((options as { unique?: unknown }).unique !== undefined)
    throw new QueueError('batch() queues no unique jobs — dispatch them one by one.');
  if (!Array.isArray(jobs) || jobs.length === 0) throw new QueueError('batch() needs at least one job.');
  for (const entry of jobs) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new QueueError('Each job of a batch is a job class and its payload: [SendMailJob, { … }].');
  }

  const { name, allowFailures } = options;

  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_BATCH_NAME))
    throw new QueueError(`The name of a batch is text of at most ${MAX_BATCH_NAME} characters.`);
  if (allowFailures !== undefined && typeof allowFailures !== 'boolean')
    throw new QueueError('allowFailures of a batch is true or false.');
  if ((options as { flows?: unknown }).flows !== undefined)
    throw new QueueError('A batch has no nested flows: give them in the flows option of flow().');
  if ((options as { onChildFailure?: unknown }).onChildFailure !== undefined)
    throw new QueueError('A batch takes allowFailures where a flow takes onChildFailure.');

  return jobs as readonly PendingJob[];
}

/** Refuses a job whose name the stores of batches and results cannot keep. A job that is no class is left to `prepareRecord()` to refuse. */
function checkJobName(job: unknown): void {
  const name = typeof job === 'function' ? (job as { job?: unknown }).job : undefined;

  if (typeof name === 'string' && name.length > MAX_BATCH_JOB_NAME)
    throw new QueueError(
      `The name of a job in a batch is at most ${MAX_BATCH_JOB_NAME} characters, but ${name.slice(0, 40)}… has ${name.length}.`,
    );
}

/** The queue a job goes to on its own account: its `static queue`. */
const staticQueue = (job: unknown): string | undefined =>
  typeof job === 'function' ? (job as Partial<JobClass>).queue : undefined;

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
  traceparent?: string,
): Promise<{ batch: NewBatch; pushes: QueuedPush[]; ids: string[] }> {
  const continuations = continuationsOf(options);

  for (const [job] of jobs) checkJobName(job);
  for (const { pending } of continuations) checkJobName(pending[0]);
  const delay = delaySeconds(options.delay);
  const priority = priorityOf(options.priority);
  const id = crypto.randomUUID();
  const availableAt = deps.clock.now() + Math.round(delay * 1000);
  const extra = { version: COMPOSED_RECORD_VERSION, priority, ...(traceparent ? { traceparent } : {}) } as const;

  // Every payload is checked before anything is queued: a bad one queues none.
  const members = await Promise.all(
    jobs.map(([job, payload]) => {
      const uuid = crypto.randomUUID();

      return prepareRecord(deps, job, payload, { ...extra, uuid, batch: { id, member: uuid } });
    }),
  );
  const prepared = await Promise.all(
    continuations.map(({ pending: [job, payload] }) => prepareRecord(deps, job, payload, { ...extra, follows: id })),
  );

  const pushes: QueuedPush[] = members.map(({ record }, index) => ({
    queue: options.queue ?? staticQueue(jobs[index]![0]) ?? defaults.queue,
    payload: JSON.stringify({ ...record, availableAt }),
    delaySeconds: delay,
    ...(priority === 0 ? {} : { priority }),
  }));
  const follow: { -readonly [name in (typeof CONTINUATIONS)[number]]?: StoredPush } = {};

  for (const [index, { name, pending }] of continuations.entries()) {
    follow[name] = {
      queue: staticQueue(pending[0]) ?? options.queue ?? defaults.queue,
      payload: prepared[index]!.serialized,
      ...(priority === 0 ? {} : { priority }),
    };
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

/** The nodes `flowNode()` made, with what they hold. Module-private: identity is membership here, which no object made elsewhere (a copy, a proxy, one with the same fields) has. */
const NODES = new WeakMap<object, NodeData>();

/** What a node holds until `flow()` checks it: the parent and its payload, the children and the options. The lists and the pairs in them are copied; payloads are read when `flow()` runs. */
interface NodeData {
  readonly parent: PendingJob;
  readonly children: unknown;
  readonly options: FlowOptions;
}

/** A flow and the flows nested in it, checked: every node has passed {@link checkFlowTree}. */
export interface FlowTree {
  readonly parent: PendingJob;
  readonly children: readonly PendingJob[];
  readonly options: FlowOptions;
  readonly flows: readonly FlowTree[];
}

/** The options a node may carry, and those it is refused with: every one `flow()` knows. */
const NODE_OPTION_KEYS = [
  'name',
  'onChildFailure',
  'flows',
  'queue',
  'connection',
  'delay',
  'priority',
  'unique',
  'then',
  'catch',
  'finally',
  'allowFailures',
] as const;
// A key that `FlowOptions` gains and this list lacks would be dropped from every node without a word: the build fails instead.
const NODE_OPTION_KEYS_COVER: Exclude<keyof FlowOptions, (typeof NODE_OPTION_KEYS)[number]> extends never ? true : never = true;

void NODE_OPTION_KEYS_COVER;

/** Makes the node of a nested flow. It checks nothing and writes nothing: `flow()` does, with the whole tree. */
export function makeFlowNode(
  parent: JobClass,
  payload: unknown,
  children: unknown,
  options: FlowNodeOptions | undefined,
): FlowNode {
  const given: unknown = options ?? {};
  let copy: unknown = given;

  if (typeof given === 'object' && given !== null && !Array.isArray(given)) {
    // Each key is read once, through its getter or its prototype, so what the node holds is what the caller saw; keys that are refused stay in, for the check to refuse.
    const read: Record<string, unknown> = {};

    for (const key of NODE_OPTION_KEYS) {
      const value = (given as Record<string, unknown>)[key];

      if (value !== undefined) read[key] = key === 'flows' && Array.isArray(value) ? [...value] : value;
    }

    copy = read;
  }

  const data: NodeData = {
    parent: [parent, payload] as unknown as PendingJob,
    children: Array.isArray(children) ? children.map((entry: unknown) => (Array.isArray(entry) ? [...entry] : entry)) : children,
    options: copy as FlowOptions,
  };
  const node = Object.freeze({});

  NODES.set(node, Object.freeze(data));

  return node as unknown as FlowNode;
}

/** The data of a node, or a `QueueError` for anything `flowNode()` did not make. */
function readNode(node: unknown): NodeData {
  const data = typeof node === 'object' && node !== null ? NODES.get(node) : undefined;

  if (data === undefined) throw new QueueError('The flows option takes the nodes that queue.flowNode() makes, nothing else.');

  return data;
}

/** Where and when a nested flow runs is the outer flow's to say. */
const OUTER_OPTIONS = ['queue', 'connection', 'delay', 'priority'] as const;

/**
 * Checks the shape of one flow node: its options, and 1 to 1000 children counting its nested flows. A name that is too long or is not text, an `onChildFailure` it does not know, a unique key,
 * a `then`, `catch` or `finally`, and a child that is no pair are refused. Nothing is prepared or written.
 */
export function checkFlow(children: unknown, options: FlowOptions, nested = 0): readonly PendingJob[] {
  if (typeof options !== 'object' || options === null) throw new QueueError('flow() takes its options in an object.');
  if ((options as { unique?: unknown }).unique !== undefined)
    throw new QueueError('flow() queues no unique jobs — dispatch them one by one.');
  if (!Array.isArray(children) || children.length + nested === 0) throw new QueueError('flow() needs at least one child job.');
  if (children.length + nested > MAX_FLOW_CHILDREN)
    throw new QueueError(
      `A flow has at most ${MAX_FLOW_CHILDREN} children, but this one has ${children.length + nested}${nested > 0 ? ' (the parents of its nested flows count as children)' : ''}.`,
    );
  for (const entry of children) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new QueueError('Each child of a flow is a job class and its payload: [ResizeImageJob, { … }].');
  }

  for (const name of ['then', 'catch', 'finally'] as const) {
    if ((options as Record<string, unknown>)[name] !== undefined)
      throw new QueueError('A flow has no then, catch or finally: its parent runs after the children.');
  }

  if ((options as { allowFailures?: unknown }).allowFailures !== undefined)
    throw new QueueError("A flow takes onChildFailure: 'continue' where a batch takes allowFailures.");
  const { name, onChildFailure } = options;

  if (name !== undefined && (typeof name !== 'string' || name.length > MAX_BATCH_NAME))
    throw new QueueError(`The name of a flow is text of at most ${MAX_BATCH_NAME} characters.`);
  if (onChildFailure !== undefined && onChildFailure !== 'fail' && onChildFailure !== 'continue')
    throw new QueueError("onChildFailure of a flow is 'fail' or 'continue'.");

  return children as readonly PendingJob[];
}

/**
 * Checks a flow and every flow nested in it before anything is prepared or written: each node's shape, that every nested flow is a node `flowNode()` made, the depth (at most {@link MAX_FLOW_DEPTH}) and the jobs of the
 * whole tree (parents and children, at most {@link MAX_FLOW_JOBS}). The count stops at the first excess, so a tree that is far too big is refused without walking it. A node's own `queue`, `connection`, `delay` and `priority`
 * are refused: the outer flow decides them. @internal
 */
export function checkFlowTree(parent: PendingJob, children: unknown, options: FlowOptions): FlowTree {
  const budget = { jobs: 0 };
  const walk = (node: NodeData, depth: number): FlowTree => {
    if (depth > MAX_FLOW_DEPTH) throw new QueueError(`A flow nests at most ${MAX_FLOW_DEPTH} levels deep.`);
    const { options: own } = node;

    if (depth > 1 && typeof own === 'object' && own !== null) {
      for (const key of OUTER_OPTIONS) {
        if ((own as Record<string, unknown>)[key] !== undefined)
          throw new QueueError(`A nested flow takes no ${key}: it runs where and when the flow it is nested in does.`);
      }
    }

    const nodes = typeof own === 'object' && own !== null ? (own as { flows?: unknown }).flows : undefined;

    if (nodes !== undefined && !Array.isArray(nodes))
      throw new QueueError('The flows option of a flow is a list of nodes made with queue.flowNode().');
    const nested: readonly unknown[] = nodes ?? [];
    const checked = checkFlow(node.children, own, nested.length);

    budget.jobs += 1 + checked.length;
    if (budget.jobs > MAX_FLOW_JOBS) throw new QueueError(`A flow has at most ${MAX_FLOW_JOBS} jobs, nested flows included.`);
    const read = Array.from(nested, readNode);

    return { parent: node.parent, children: checked, options: own, flows: read.map((data) => walk(data, depth + 1)) };
  };

  return walk({ parent, children, options }, 1);
}

/**
 * The jobs of a flow as its `queue.dispatch` message lists them: the jobs queued at once (the children of each node, the outer one first), in the order of the ids `flow()` resolves with, then those that wait
 * (the parents of the nested flows, the outer parent last). @internal
 */
export function jobsOfFlow(tree: FlowTree): PendingJob[] {
  const waiting = (node: FlowTree): PendingJob[] => [...node.flows.flatMap(waiting), node.parent];

  return [...queuedJobsOfFlow(tree), ...waiting(tree)];
}

/** The jobs a flow queues at once: the children of each node, the outer one first. @internal */
export function queuedJobsOfFlow(tree: FlowTree): PendingJob[] {
  return [...tree.children, ...tree.flows.flatMap(queuedJobsOfFlow)];
}

/** The ids of the jobs a flow queued at once, in the order of {@link jobsOfFlow}. @internal */
export function queuedIdsOf(flow: DispatchedFlow): string[] {
  return [...flow.childIds, ...flow.flows.flatMap(queuedIdsOf)];
}

/** Every job of a tree — each parent and each child — as the pairs they were given. */
export function jobsOfTree(tree: FlowTree): PendingJob[] {
  return [tree.parent, ...tree.children, ...tree.flows.flatMap(jobsOfTree)];
}

/**
 * The flows of `tree` ready to hand to a store: one flow for each node (the outer one first, then its nested flows depth first), each with its parent (a record of version 2 that is the parent of the flow, encrypted when its class says so;
 * the parent of a nested flow is a member of the flow around it), the pushes of the children, and what `flow()` resolves with. Every payload of every node is checked, the first mistake throws and nothing is written. A child runs on
 * the outer flow's `queue` option, else its class's `static queue`, else `queue`; a parent on its class's, else the option's, else `queue`. Children are written with `availableAt` and the delay, parents without: the store sets it when it queues them. @internal
 */
export async function prepareFlow(
  deps: BatchDependencies,
  tree: FlowTree,
  defaults: { readonly queue: string },
  traceparent?: string,
): Promise<{ batches: NewBatch[]; pushes: QueuedPush[]; queued: { job: string; id: string }[]; dispatched: DispatchedFlow }> {
  for (const [job] of jobsOfTree(tree)) checkJobName(job);
  const { options: outer } = tree;
  const delay = delaySeconds(outer.delay);
  const priority = priorityOf(outer.priority);
  const availableAt = deps.clock.now() + Math.round(delay * 1000);
  const extra = { version: COMPOSED_RECORD_VERSION, priority, ...(traceparent ? { traceparent } : {}) } as const;

  // Every payload is checked before anything is queued: a bad one queues none.
  interface Built {
    readonly batches: NewBatch[];
    readonly pushes: QueuedPush[];
    readonly queued: { job: string; id: string }[];
    readonly parentRecord: JobRecord;
    readonly dispatched: DispatchedFlow;
  }
  const build = async (
    node: FlowTree,
    within: { readonly flow: string; readonly parent: string } | undefined,
  ): Promise<Built> => {
    const id = crypto.randomUUID();
    const parentId = within?.parent ?? crypto.randomUUID();
    const [prepared, ...members] = await Promise.all([
      prepareRecord(deps, node.parent[0], node.parent[1], {
        ...extra,
        uuid: parentId,
        parentOf: id,
        ...(within === undefined ? {} : { batch: { id: within.flow, member: parentId } }),
      }),
      ...node.children.map(([job, payload]) => {
        const uuid = crypto.randomUUID();

        return prepareRecord(deps, job, payload, { ...extra, uuid, batch: { id, member: uuid } });
      }),
    ]);
    // The parent of each nested flow is a member of this one: its id is made here so that its record can name this flow.
    const inner = await Promise.all(node.flows.map((flow) => build(flow, { flow: id, parent: crypto.randomUUID() })));
    const pushes: QueuedPush[] = members.map(({ record }, index) => ({
      queue: outer.queue ?? staticQueue(node.children[index]![0]) ?? defaults.queue,
      payload: JSON.stringify({ ...record, availableAt }),
      delaySeconds: delay,
      ...(priority === 0 ? {} : { priority }),
    }));
    const listed = [
      ...members.map(({ record }) => ({ id: record.uuid, job: record.job })),
      ...inner.map(({ parentRecord }) => ({ id: parentRecord.uuid, job: parentRecord.job })),
    ];
    const batch: NewBatch = {
      id,
      kind: 'flow',
      ...(node.options.name === undefined ? {} : { name: node.options.name }),
      total: listed.length,
      allowFailures: node.options.onChildFailure === 'continue',
      members: listed,
      parent: {
        queue: staticQueue(node.parent[0]) ?? outer.queue ?? defaults.queue,
        payload: prepared.serialized,
        ...(priority === 0 ? {} : { priority }),
      },
    };

    return {
      batches: [batch, ...inner.flatMap((part) => part.batches)],
      pushes: [...pushes, ...inner.flatMap((part) => part.pushes)],
      queued: [...members.map(({ record }) => ({ job: record.job, id: record.uuid })), ...inner.flatMap((part) => part.queued)],
      parentRecord: prepared.record,
      dispatched: {
        id,
        jobId: parentId,
        childIds: members.map(({ record }) => record.uuid),
        flows: inner.map((part) => part.dispatched),
      },
    };
  };
  const { batches, pushes, queued, dispatched } = await build(tree, undefined);

  return { batches, pushes, queued, dispatched };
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

/** What a member of a batch does with its batch as the store holds it: `gone` ends it without a run or a count, `skip` ends it without a run as skipped, `run` runs it. */
export type BatchGate = 'gone' | 'skip' | 'run';

/** The decision on a member of a batch, from the batch the store holds (`undefined`: deleted or pruned). Shared by the worker and the `sync` connection. @internal */
export function batchGateOf(stored: StoredBatchState | undefined): BatchGate {
  if (stored === undefined) return 'gone';

  return stored.cancelledAt === undefined ? 'run' : 'skip';
}

/**
 * What the parent of a flow does with its flow as the store holds it: `gone` ends it without a run (the flow is deleted, pruned or no flow), `hold` keeps it back (its
 * children have not ended), `run` runs it, `fail` fails it for good without a run, with the error to record. Shared by the worker and the `sync` connection. @internal
 */
export type FlowGate =
  | { readonly action: 'gone' }
  | { readonly action: 'hold' }
  | { readonly action: 'run' }
  | { readonly action: 'fail'; readonly ids: readonly string[]; readonly message: string };

export function flowGateOf(flow: string, job: string, stored: StoredBatch | undefined): FlowGate {
  if (stored === undefined || stored.kind !== 'flow') return { action: 'gone' };
  if (stored.cancelledAt === undefined) {
    // Only a flow whose children all ended queues its parent: one that has not finished is no proof, so the parent waits.
    return stored.finishedAt === undefined ? { action: 'hold' } : { action: 'run' };
  }

  const ids = stored.failedJobIds;
  const named = ids.slice(0, 10).join(', ') + (ids.length > 10 ? ` and ${ids.length - 10} more` : '');
  const why = ids.length > 0 ? `${ids.length} child job${ids.length === 1 ? '' : 's'} failed (${named})` : 'it was cancelled';

  return { action: 'fail', ids, message: `The flow ${flow} did not complete: ${why}, so ${job} did not run.` };
}

/**
 * The state of the batch `id`, without its members: from the store's `state()`, else from `find` for a store that has none — the same answer at a cost that grows with the batch,
 * never "no batch", and a refusal of `find` comes out as a `BatchRefusedError`, as `state()` throws it. What every member's gate and `job.batch.cancelled()` read. @internal
 */
export async function readState(store: QueueComposition, id: string): Promise<StoredBatchState | undefined> {
  if (store.state !== undefined) return store.state(id);
  // The same class as `state()` throws for a batch it cannot read, so a caller handles one.
  try {
    return await store.find(id);
  } catch (error) {
    throw refusalOf(error);
  }
}

/** The members of the flow `id` and which of them failed: a `QueueError` when the flow is gone — a parent never reads an empty list for a flow it cannot see. @internal */
export async function flowOf(
  store: QueueComposition,
  id: string,
): Promise<{ readonly members: readonly StoredMember[]; readonly failed: ReadonlySet<string> }> {
  const found = await store.find(id);

  if (found?.kind !== 'flow' || found.members === undefined)
    throw new QueueError(`The flow ${id} is gone (deleted or pruned): its children cannot be read.`);

  return { members: found.members, failed: new Set(found.failedJobIds) };
}

/** The children of a flow for `job.children()`. @internal */
export function childOutcomes({
  members,
  failed,
}: {
  readonly members: readonly StoredMember[];
  readonly failed: ReadonlySet<string>;
}): ChildOutcome[] {
  return members.map(({ id: child, job, state }) => ({
    id: child,
    job,
    status:
      failed.has(child) || state === 'failed'
        ? ('failed' as const)
        : state === 'done'
          ? ('processed' as const)
          : ('pending' as const),
  }));
}

/** The results of the children of the flow `id` that ran `job`, in the order of the children, each read and checked as `queue.result()` reads it. @internal */
export async function childResultValues(
  store: QueueComposition,
  id: string,
  members: readonly StoredMember[],
  job: JobClass,
  deps: { readonly cipher: () => Promise<PayloadCipher>; readonly warn: (message: string) => void },
): Promise<unknown[]> {
  const wanted = new Set(members.filter((member) => member.job === job.job).map((member) => member.id));
  const all = await store.results(id);

  // A store answers [] for a flow that is gone: only a flow that is still there tells that the list is complete.
  if ((await store.find(id))?.kind !== 'flow')
    throw new QueueError(`The flow ${id} is gone (deleted or pruned): its children cannot be read.`);
  const stored = new Map(all.filter((result) => wanted.has(result.id)).map((result) => [result.id, result] as const));
  const values: unknown[] = [];

  // The order of the children, whatever order the store answers in.
  for (const { id: child } of members) {
    const result = stored.get(child);

    if (result === undefined) continue;
    const read = await readResult(job, child, result, deps);

    // A result that is stored but cannot be read must not look like a child that kept none.
    if (read === undefined)
      throw new JobResultError(
        `The stored result of ${job.job} for the child ${child} cannot be read: it is of a later release, broken, or cannot be decrypted. Nothing was changed.`,
      );
    values.push(read.value);
  }

  return values;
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

/** The list `job.batch.add()` takes: at least one `[job, payload]` pair, else a `QueueError`. Checks nothing about the jobs themselves. @internal */
export function checkAddedShape(jobs: unknown): readonly PendingJob[] {
  if (!Array.isArray(jobs) || jobs.length === 0) throw new QueueError('add() needs at least one job.');
  for (const entry of jobs) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw new QueueError('Each job to add is a job class and its payload: [SendMailJob, { … }].');
  }

  return jobs as readonly PendingJob[];
}

/** Refuses a job to add whose name the stores cannot keep, or whose class names another connection than the one the batch lives on. @internal */
export function checkAddedConnection(pending: readonly PendingJob[], batchConnection: string): void {
  for (const [job] of pending) {
    checkJobName(job);
    const connection = typeof job === 'function' ? (job as Partial<JobClass>).connection : undefined;

    if (connection !== undefined && connection !== batchConnection) {
      throw new QueueError(
        `${(job as JobClass).job} runs on the queue connection "${connection}", but the batch lives on "${batchConnection}": a batch keeps its jobs on one connection.`,
      );
    }
  }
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
  const pending = checkAddedShape(jobs);

  checkAddedConnection(pending, from.connection);
  const availableAt = deps.clock.now();
  const priority = priorityOf(from.priority);
  const members = await Promise.all(
    pending.map(([job, payload]) => {
      const uuid = crypto.randomUUID();

      return prepareRecord(deps, job, payload, {
        version: COMPOSED_RECORD_VERSION,
        priority,
        uuid,
        batch: { id: batch, member: uuid },
      });
    }),
  );

  return {
    pushes: members.map(({ record }, index) => ({
      queue: staticQueue(pending[index]![0]) ?? from.queue,
      payload: JSON.stringify({ ...record, availableAt }),
      delaySeconds: 0,
      ...(priority === 0 ? {} : { priority }),
    })),
    ids: members.map(({ record }) => record.uuid),
    names: members.map(({ record }) => record.job),
  };
}
