import {
  BatchRefusedError,
  type NewBatch,
  type PruneBatchesOptions,
  type Settlement,
  type StoredBatch,
  type StoredBatchState,
  type StoredMember,
  type StoredPush,
} from './driver.ts';
import { PRIORITY_LIMIT, QueueError } from './registry.ts';

/** The format version of a stored batch: the `v` of its structure. A reader of another version never reads it and a writer never writes it. */
export const BATCH_FORMAT = 1;

/** The deepest a flow may nest. */
export const MAX_FLOW_DEPTH = 10;
/** The most children one node of a flow may have: a node is a batch of its own, and `create` refuses a flow node of more. */
export const MAX_FLOW_CHILDREN = 1000;
/** The most jobs all nodes of a flow may hold together: a limit of the queue, which a store does not check. */
export const MAX_FLOW_JOBS = 10_000;
/** The longest name of a batch, in characters. */
export const MAX_BATCH_NAME = 255;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `value` is a lowercase UUID — what an id has to be before it is used in a key, a column or a lookup. */
export function isCompositionId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

const CONTINUATIONS = ['then', 'catch', 'finally', 'parent'] as const;

type Continuations = { readonly [name in (typeof CONTINUATIONS)[number]]?: StoredPush };

/** The continuations of `source` that are set, as an object of their own. */
function continuationsOf(source: { readonly [name in (typeof CONTINUATIONS)[number]]?: StoredPush | undefined }): Continuations {
  const kept: { -readonly [name in (typeof CONTINUATIONS)[number]]?: StoredPush } = {};

  for (const name of CONTINUATIONS) {
    const continuation = source[name];

    if (continuation !== undefined) kept[name] = continuation;
  }

  return kept;
}

/**
 * A batch as the pure rules keep it, and as the stored structure of format version 1: counters, timestamps and the continuations it still
 * owes. The end state of each member is not part of it (see {@link MemberState}). `pendingJobs` counts the jobs that have not succeeded or been
 * skipped; a failed job stays counted until a retry succeeds. See `docs/drivers.md#counting-rules-of-a-batch`.
 */
export interface BatchState {
  readonly v: typeof BATCH_FORMAT;
  readonly id: string;
  readonly kind: 'batch' | 'flow';
  readonly name?: string;
  readonly totalJobs: number;
  readonly pendingJobs: number;
  /** How many members are in the failed state; never more than `pendingJobs`. */
  readonly failedJobs: number;
  readonly allowFailures: boolean;
  readonly createdAt: number;
  readonly cancelledAt?: number;
  readonly finishedAt?: number;
  /** A flow only: when its parent job ended (succeeded or discarded itself) — the flow is no longer needed from then. Absent while the parent waits or when it failed for good. */
  readonly parentSettledAt?: number;
  /** A flow only: when its parent job last failed for good (the time moves with each failure). Absent while the parent has not failed; `parentSettledAt` outranks it. */
  readonly parentFailedAt?: number;
  /** A continuation leaves the state when it is queued, so it is queued once. */
  readonly then?: StoredPush;
  readonly catch?: StoredPush;
  readonly finally?: StoredPush;
  readonly parent?: StoredPush;
}

/**
 * Where one member of a batch stands, kept outside the batch structure so that settling a job reads and writes its own member and the
 * counters only: `pending` (a member of a flow that has not ended; `create` stores it), `done` (succeeded or was skipped) or `failed` (with
 * the id of the job that failed). A flow has an entry for each member and none for any other job; a batch has entries only for members that
 * ended, and a job without one has not been seen yet.
 */
export type MemberState =
  | { readonly state: 'pending' }
  | { readonly state: 'done' }
  | { readonly state: 'failed'; readonly job: string };

/** The entry `create` stores for each member of a flow: it has not ended. */
export interface MemberEntry {
  readonly member: string;
  readonly job: string;
  readonly state: 'pending';
}

/** Thrown for a stored member state this release does not know; a driver turns it into a `BatchRefusedError` and writes nothing. */
export class MemberStateError extends Error {}

/** The state a driver stores for `member` in the step that applied an event: the member ended (`pending` is written by `create` only). */
export type MemberWrite = ({ readonly state: 'done' } | { readonly state: 'failed'; readonly job: string }) & {
  readonly member: string;
};

/** What happens to a batch: a job ends, a batch is cancelled, jobs are added. */
export type BatchEvent =
  | { readonly type: 'succeeded' | 'skipped'; readonly member: string }
  | { readonly type: 'failed'; readonly member: string; readonly job: string }
  | { readonly type: 'cancelled' }
  | { readonly type: 'parentSettled' }
  | { readonly type: 'parentFailed' }
  | { readonly type: 'parentReopened' }
  | { readonly type: 'added'; readonly count: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The state a batch starts with, whatever it holds: no check. {@link newBatchProblem} checks it by reading it back. */
function buildState(batch: NewBatch, now: number): BatchState {
  return {
    v: BATCH_FORMAT,
    id: batch.id,
    kind: batch.kind,
    ...(batch.name === undefined ? {} : { name: batch.name }),
    totalJobs: batch.total,
    pendingJobs: batch.total,
    failedJobs: 0,
    allowFailures: batch.allowFailures,
    createdAt: now,
    ...continuationsOf(batch),
  };
}

/**
 * Why a batch cannot be created, or `undefined` when it can — before anything is written. A batch passes when {@link readBatchState}
 * reads back what is stored for it; a flow also needs its members (as many as `total`, at most {@link MAX_FLOW_CHILDREN}, each once, with an
 * id and a job name).
 */
export function newBatchProblem(batch: NewBatch): string | undefined {
  try {
    if (!isCompositionId(batch.id)) return 'A batch id must be a UUID.';
    if (batch.kind !== 'batch' && batch.kind !== 'flow') return 'A batch is a batch or a flow.';
    if (!Number.isSafeInteger(batch.total) || batch.total < 0) return 'The total of a batch is a whole number, 0 or more.';
    if (batch.name !== undefined && (typeof batch.name !== 'string' || batch.name.length > MAX_BATCH_NAME))
      return `The name of a batch is a string of at most ${MAX_BATCH_NAME} characters.`;
    if (batch.kind === 'batch' && batch.members !== undefined) return 'Only a flow has members.';
    if (batch.kind === 'flow') {
      if (!Array.isArray(batch.members)) return 'A flow needs its members.';
      if (batch.members.length !== batch.total) return 'A flow has as many members as its total.';
      if (batch.total > MAX_FLOW_CHILDREN) return `A node of a flow has at most ${MAX_FLOW_CHILDREN} children.`;
      if (batch.members.some((member) => !isObject(member) || !isCompositionId(member.id) || typeof member.job !== 'string'))
        return 'A member of a flow has a UUID as its id and a job name.';
      if (new Set(batch.members.map((member) => member.id)).size !== batch.members.length)
        return 'A member of a flow appears once.';
    }

    const reason = readBatchState(JSON.parse(JSON.stringify(buildState(batch, 0)))).reason;

    return reason === undefined ? undefined : `The batch cannot be stored: ${reason}.`;
  } catch {
    return 'The batch cannot be stored.';
  }
}

/** The state of a batch just created at `now`. Throws for a batch {@link newBatchProblem} names. */
export function newBatchState(batch: NewBatch, now: number): BatchState {
  const problem = newBatchProblem(batch);

  if (problem !== undefined) throw new TypeError(problem);

  return buildState(batch, now);
}

/**
 * The state of a batch just created, the continuations that are due already, and the entries the driver stores for the members of a flow (none for a batch): a batch of no job queues `then` and `finally`, a flow of no
 * child its `parent`. Throws for a batch {@link newBatchProblem} names.
 */
export function startBatch(
  batch: NewBatch,
  now: number,
): { state: BatchState; push: StoredPush[]; members: readonly MemberEntry[] } {
  return {
    ...resolveContinuations(newBatchState(batch, now), false, now),
    members: (batch.members ?? []).map(({ id, job }) => ({ member: id, job, state: 'pending' as const })),
  };
}

/**
 * Whether a batch is due under `options`. A flow goes with its parent: by `finishedBefore` from the end of the parent (`parentSettledAt`), by `failedBefore` from
 * its last failure (`parentFailedAt`), and while the parent has not ended only as an unfinished batch (`unfinishedBefore`, `cancelledBefore`). Any other batch: a finished one with nothing
 * open (no pending job, or cancelled) by `finishedBefore`, a finished one with an open failure by `failedBefore`, an unfinished one by `cancelledBefore` or `unfinishedBefore`.
 * A cutoff that is absent never matches.
 */
export function batchDueForPrune(state: BatchState, options: PruneBatchesOptions): boolean {
  const { finishedAt, cancelledAt, createdAt, pendingJobs, parentSettledAt, parentFailedAt } = state;

  if (state.kind === 'flow') {
    if (parentSettledAt !== undefined) return options.finishedBefore !== undefined && parentSettledAt < options.finishedBefore;
    if (parentFailedAt !== undefined) return options.failedBefore !== undefined && parentFailedAt < options.failedBefore;
  } else if (finishedAt !== undefined) {
    const before = pendingJobs === 0 || cancelledAt !== undefined ? options.finishedBefore : options.failedBefore;

    return before !== undefined && finishedAt < before;
  }

  return (
    (cancelledAt !== undefined && options.cancelledBefore !== undefined && cancelledAt < options.cancelledBefore) ||
    (options.unfinishedBefore !== undefined && createdAt < options.unfinishedBefore)
  );
}

/** Whether every job of the batch has ended: only the failed ones are left. */
function allRan(state: BatchState): boolean {
  return state.pendingJobs === state.failedJobs;
}

type ContinuationName = (typeof CONTINUATIONS)[number];

/** Takes the continuations whose condition holds in `state` out of it, and sets `finishedAt` when all jobs ran. `firstFailure`: the event was the first failure. */
function resolveContinuations(state: BatchState, firstFailure: boolean, now: number): { state: BatchState; push: StoredPush[] } {
  const push: StoredPush[] = [];
  const owed: { -readonly [name in ContinuationName]?: StoredPush } = continuationsOf(state);
  const take = (name: ContinuationName): void => {
    const continuation = owed[name];

    if (continuation === undefined) return;
    push.push(continuation);
    delete owed[name];
  };
  const ran = allRan(state);

  if (state.kind === 'batch') {
    if (state.pendingJobs === 0 && state.cancelledAt === undefined) take('then');
    if (firstFailure) take('catch');
    if (ran) take('finally');
  } else if (state.cancelledAt !== undefined || (state.allowFailures ? ran : state.pendingJobs === 0)) {
    take('parent');
  }

  const { then: _then, catch: _catch, finally: _finally, parent: _parent, ...counters } = state;

  return { state: { ...counters, ...(state.finishedAt === undefined && ran ? { finishedAt: now } : {}), ...owed }, push };
}

/**
 * Applies `event` at `now`. `member` is the stored state of the event's member (`undefined` when there is none; ignored for a cancel and an
 * add) and is required: a driver that forgets it would count a job twice. Returns the new state, the continuations to queue (each leaves
 * the state, so none is queued twice), the state to store for the member and whether anything changed. Nothing changes for an event that
 * has no effect: a job of a member that ended already (a member counts once, however often its job ends), a job that is no member of a
 * flow, a job that ends when none is left to end, a member state that contradicts the counters, a cancel of a finished or cancelled
 * batch, an add that is refused. A member state it does not know is neither read nor overwritten: it throws a {@link MemberStateError}. The state it returns is one {@link readBatchState} reads. A driver stores the batch, the member write and
 * the continuations in the same step as the `ack`, `fail`, cancel or add that causes the event; the rules are those of
 * `docs/drivers.md#counting-rules-of-a-batch`.
 */
export function applyBatchEvent(
  state: BatchState,
  event: BatchEvent,
  now: number,
  member: MemberState | undefined,
): { state: BatchState; push: StoredPush[]; changed: boolean; member?: MemberWrite } {
  if (
    'member' in event &&
    member !== undefined &&
    member.state !== 'pending' &&
    member.state !== 'done' &&
    member.state !== 'failed'
  ) {
    throw new MemberStateError('A member has a state this release does not know.');
  }

  const unchanged = { state, push: [], changed: false };
  let { totalJobs, pendingJobs, failedJobs, cancelledAt } = state;
  let write: MemberWrite | undefined;
  // A flow has an entry for each of its members; a batch has one only once a member ended.
  const unknown = state.kind === 'flow' && member === undefined;

  switch (event.type) {
    case 'succeeded':
    case 'skipped':
      if (unknown || member?.state === 'done') return unchanged;
      if (member?.state === 'failed') {
        // A success of a member that failed is a retry that worked.
        if (failedJobs < 1 || pendingJobs < 1) return unchanged;
        failedJobs -= 1;
      } else if (pendingJobs <= failedJobs) {
        // Every job that is left has failed already: none is left to end.
        return unchanged;
      }

      write = { member: event.member, state: 'done' };
      pendingJobs -= 1;
      break;
    case 'failed':
      if (unknown || (member !== undefined && member.state !== 'pending') || failedJobs >= pendingJobs) return unchanged;
      write = { member: event.member, state: 'failed', job: event.job };
      failedJobs += 1;
      if (!state.allowFailures) cancelledAt ??= now;
      break;
    case 'parentSettled':
      if (state.kind !== 'flow' || state.parentSettledAt !== undefined) return unchanged;

      return { state: { ...state, parentSettledAt: now }, push: [], changed: true };
    case 'parentReopened': {
      // The parent is back on the queue: the flow no longer says it failed.
      if (state.kind !== 'flow' || state.parentFailedAt === undefined) return unchanged;
      const { parentFailedAt: _failed, ...reopened } = state;

      return { state: reopened, push: [], changed: true };
    }

    case 'parentFailed':
      if (state.kind !== 'flow') return unchanged;

      return { state: { ...state, parentFailedAt: now }, push: [], changed: true };
    case 'cancelled':
      if (cancelledAt !== undefined || allRan(state)) return unchanged;
      cancelledAt = now;
      break;
    case 'added':
      if (state.kind === 'flow' || cancelledAt !== undefined || state.finishedAt !== undefined || allRan(state)) return unchanged;
      if (!Number.isSafeInteger(event.count) || event.count < 1) return unchanged;
      totalJobs += event.count;
      pendingJobs += event.count;
      break;
    default:
      return unchanged;
  }

  const { state: next, push } = resolveContinuations(
    { ...state, totalJobs, pendingJobs, failedJobs, ...(cancelledAt === undefined ? {} : { cancelledAt }) },
    event.type === 'failed' && state.failedJobs === 0,
    now,
  );

  return { state: next, push, changed: true, ...(write === undefined ? {} : { member: write }) };
}

/** The result of {@link readBatchState}: the state, or `undefined` with the reason it was not read, a clause that completes a sentence such as "The stored batch cannot be read: …". */
export type BatchRead =
  | { readonly state: BatchState; readonly reason?: undefined }
  | { readonly state: undefined; readonly reason: string };

function readPush(value: unknown): StoredPush | undefined | null {
  if (value === undefined) return undefined;
  if (!isObject(value) || typeof value.queue !== 'string' || typeof value.payload !== 'string') return null;
  if (
    value.priority !== undefined &&
    (typeof value.priority !== 'number' || !Number.isSafeInteger(value.priority) || Math.abs(value.priority) > PRIORITY_LIMIT)
  )
    return null;

  return { queue: value.queue, payload: value.payload, ...(value.priority === undefined ? {} : { priority: value.priority }) };
}

const refused = (reason: string): BatchRead => ({ state: undefined, reason });

function readV1(json: Record<string, unknown>): BatchRead {
  const {
    id,
    kind,
    name,
    totalJobs,
    pendingJobs,
    failedJobs,
    allowFailures,
    createdAt,
    cancelledAt,
    finishedAt,
    parentSettledAt,
    parentFailedAt,
  } = json;

  if (!isCompositionId(id)) return refused('the id is not a UUID');
  if (kind !== 'batch' && kind !== 'flow') return refused('the kind is neither batch nor flow');
  if (name !== undefined && typeof name !== 'string') return refused('the name is not a string');
  if (!isCount(totalJobs) || !isCount(pendingJobs) || !isCount(failedJobs) || !isCount(createdAt))
    return refused('a count is not a whole number');
  if (failedJobs > pendingJobs) return refused('more jobs failed than are pending');
  if (cancelledAt !== undefined && !isCount(cancelledAt)) return refused('cancelledAt is not a time');
  if (finishedAt !== undefined && !isCount(finishedAt)) return refused('finishedAt is not a time');
  if (parentSettledAt !== undefined && !isCount(parentSettledAt)) return refused('parentSettledAt is not a time');
  if (parentFailedAt !== undefined && !isCount(parentFailedAt)) return refused('parentFailedAt is not a time');
  if (typeof allowFailures !== 'boolean') return refused('allowFailures is not true or false');
  const continuations: { -readonly [name in ContinuationName]?: StoredPush } = {};

  for (const continuation of CONTINUATIONS) {
    const read = readPush(json[continuation]);

    if (read === null) return refused(`the ${continuation} is not a job to queue`);
    if (read !== undefined) continuations[continuation] = read;
  }

  return {
    state: {
      v: BATCH_FORMAT,
      id,
      kind,
      ...(name === undefined ? {} : { name }),
      totalJobs,
      pendingJobs,
      failedJobs,
      allowFailures,
      createdAt,
      ...(cancelledAt === undefined ? {} : { cancelledAt }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(parentSettledAt === undefined ? {} : { parentSettledAt }),
      ...(parentFailedAt === undefined ? {} : { parentFailedAt }),
      ...continuations,
    },
  };
}

/**
 * One reader per format version of a stored batch, keyed by the `v` it reads. A release that adds a version adds its reader and keeps the
 * older ones until it carries their data over. A reader that maps a later version onto the shape of version 1 returns the state of
 * version 1. @internal
 */
export const BATCH_READERS: Record<number, (json: Record<string, unknown>) => BatchRead> = { 1: readV1 };

/**
 * Reads a stored batch. A structure of a format version without a reader, or one that does not fit its version, gives `undefined` and the
 * reason: it is never interpreted and never written back, since a newer process may own it.
 */
export function readBatchState(json: unknown): BatchRead {
  if (!isObject(json)) return refused('it is not an object');
  const version = json.v;
  const reader = typeof version === 'number' && Object.hasOwn(BATCH_READERS, version) ? BATCH_READERS[version] : undefined;

  if (reader === undefined) {
    return refused(
      `the format version is ${typeof version === 'number' ? version : 'missing'}; this release reads versions ${Object.keys(BATCH_READERS).join(', ')}`,
    );
  }

  return reader(json);
}

/**
 * The batch as an app may see it: counters and ids, no continuation and so no payload. `failedJobIds` are the jobs of the members in the
 * failed state and `members` those of a flow (in the order `create` gave them, each with its state), which the driver reads from its member store.
 */
export function toStoredBatch(
  state: BatchState,
  failedJobIds: readonly string[],
  members: readonly StoredMember[] | undefined,
): StoredBatch {
  return {
    v: state.v,
    id: state.id,
    kind: state.kind,
    ...(state.name === undefined ? {} : { name: state.name }),
    totalJobs: state.totalJobs,
    pendingJobs: state.pendingJobs,
    failedJobs: state.failedJobs,
    failedJobIds: [...failedJobIds],
    allowFailures: state.allowFailures,
    ...(members === undefined ? {} : { members: members.map(({ id, job, state: member }) => ({ id, job, state: member })) }),
    createdAt: state.createdAt,
    ...(state.cancelledAt === undefined ? {} : { cancelledAt: state.cancelledAt }),
    ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
  };
}

/**
 * What a store throws for a read or a settlement it cannot do because the stored batch is not one this release reads (or a member state it does not know):
 * the {@link BatchRefusedError} with the text of the `QueueError` the shared readers raise; anything else is passed on as it is.
 */
export function refusalOf(error: unknown): unknown {
  return error instanceof QueueError ? new BatchRefusedError(error.message, { cause: error }) : error;
}

/** What `state()` reports of a batch: its counters and times, with no list of members or of failed ids. */
export function toStoredState(state: BatchState): StoredBatchState {
  return {
    v: state.v,
    id: state.id,
    kind: state.kind,
    ...(state.name === undefined ? {} : { name: state.name }),
    totalJobs: state.totalJobs,
    pendingJobs: state.pendingJobs,
    failedJobs: state.failedJobs,
    allowFailures: state.allowFailures,
    createdAt: state.createdAt,
    ...(state.cancelledAt === undefined ? {} : { cancelledAt: state.cancelledAt }),
    ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
  };
}

/** Why a settlement cannot be written, or `undefined` when it can: every id a UUID, a known outcome, a result of the batch it settles. A driver checks it before it touches the claim. */
export function settlementProblem(settlement: Settlement | undefined): string | undefined {
  if (settlement === undefined) return undefined;
  const { batch, result, parentOf } = settlement;

  if (parentOf !== undefined && !isCompositionId(parentOf)) return 'The flow a parent job settles must be a UUID.';
  if (batch !== undefined) {
    if (!isObject(batch)) return 'The settlement of a batch is an object.';
    if (!isCompositionId(batch.id) || !isCompositionId(batch.member) || !isCompositionId(batch.job))
      return 'The batch, member and job of a settlement must be UUIDs.';
    if (batch.outcome !== 'succeeded' && batch.outcome !== 'skipped' && batch.outcome !== 'failed')
      return 'The outcome of a settlement is succeeded, skipped or failed.';
  }

  if (result !== undefined) {
    if (!isObject(result)) return 'The result of a settlement is an object.';
    if (!isCompositionId(result.id)) return 'The id of a result must be a UUID.';
    if (result.batch !== undefined && !isCompositionId(result.batch)) return 'The batch of a result must be a UUID.';
    if (batch !== undefined && result.batch !== undefined && result.batch !== batch.id)
      return 'The result belongs to another batch than the one the settlement settles.';
    if (batch !== undefined && result.id !== batch.job)
      return 'A job writes its own result only: the result id is the job id of the settlement.';
    if (
      typeof result.job !== 'string' ||
      typeof result.value !== 'string' ||
      typeof result.expiresAt !== 'number' ||
      !Number.isFinite(result.expiresAt)
    )
      return 'A result has a job name, a value and a time it expires.';
  }

  return undefined;
}

/** The event a valid settlement of a batch stands for. */
export function settlementEvent(batch: NonNullable<Settlement['batch']>): BatchEvent {
  return batch.outcome === 'failed'
    ? { type: 'failed', member: batch.member, job: batch.job }
    : { type: batch.outcome, member: batch.member };
}

/** `payload`, the JSON of a job record, written again with `availableAt` set to `now` — the job is claimable from now. Unchanged when it is no JSON object. */
export function withAvailableAt(payload: string, now: number): string {
  try {
    const value: unknown = JSON.parse(payload);

    if (!isObject(value)) return payload;

    return JSON.stringify({ ...value, availableAt: now });
  } catch {
    return payload;
  }
}
