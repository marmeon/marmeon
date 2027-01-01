import {
  afterCommit,
  afterRollback,
  currentJob,
  currentRequest,
  inTransaction,
  Redactor,
  token,
  type Application,
  type Clock,
  type Logger,
} from '@marmeon/core';
import { channels, type QueueDispatchMessage } from '@marmeon/core/diagnostics';
import {
  errorOf,
  followsTransaction,
  guardedLog,
  isThrown,
  messageBase,
  messageOf,
  showInstead,
  shownFor,
  startedByReporter,
  trace,
} from '@marmeon/core/internal';
import type { Transaction } from '@marmeon/database';
import type {
  BatchSettlement,
  JobRecord,
  NewBatch,
  QueueComposition,
  QueueDriver,
  QueuedPush,
  ResultWrite,
  Settlement,
  StoredBatch,
  UniqueRecord,
} from './driver.ts';
import { isCompositionId } from './composition.ts';
import { addToBatch, compositionReads, type CompositionReads, type CompositionSource } from './composition-access.ts';
import { asChildWrite, leaveWrites, noStoreReason, PRIORITY_COLUMN_MISSING } from './drivers/database.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { JobFailed, JobProcessed, JobProcessing, JobQueued, type JobEvents } from './events.ts';
import type {
  Batch,
  BatchDispatchOptions,
  BatchOptions,
  CheckJob,
  CheckResult,
  DispatchedBatch,
  DispatchedFlow,
  DispatchOptions,
  DispatchResult,
  FlowNode,
  FlowNodeOptions,
  FlowOptions,
  JobClass,
  JobInput,
  JobResult,
  JobStatics,
  PendingJob,
  UniqueDispatchOptions,
} from './job.ts';
import { storedPayloadOf } from './job-payload.ts';
import {
  batchGateOf,
  checkBatch,
  checkFlowTree,
  continuationsOf,
  FlowFailedError,
  flowGateOf,
  jobsOfFlow,
  jobsOfTree,
  makeFlowNode,
  prepareBatch,
  prepareFlow,
  queuedIdsOf,
  queuedJobsOfFlow,
  readState,
  toBatch,
  type FlowTree,
} from './batches.ts';
import {
  freeWithin,
  refuseDelayedExpiry,
  releaseUnique,
  storedUnique,
  uniqueLock,
  uniqueRecord,
  type CacheSource,
  type UniqueDispatch,
} from './locks.ts';
import { backoffOf, nameOf, providerSourceOf, QueueError, timeoutOf, triesOf, type JobRegistry } from './registry.ts';
import {
  checkComposition,
  cipherContext,
  COMPOSED_RECORD_VERSION,
  delaySeconds,
  isEncryptedJob,
  isQueueId,
  nextInChain,
  priorityOf,
  RECORD_VERSION,
  toJsonText,
  validatePayload,
  type JobRunner,
  type PayloadCipher,
  type Prepared as RunnerPrepared,
  type RunAttempt,
} from './runner.ts';
import { fetchResult, pollResult, waitSeconds, type JobResultOptions } from './results.ts';
import { longTimeout } from './timers.ts';
import { JobTimeoutError, reducedFor, showReducedEvent, withoutValues } from './worker.ts';

/**
 * Settings of one queued record that the framework's own jobs take from elsewhere — a queued listener's `tries` and
 * `backoff` (`static queue`) instead of those of the `marmeon.listener` class. A symbol key of the dispatch options:
 * not part of the public API.
 */
export const RECORD_OPTIONS: unique symbol = Symbol.for('marmeon.queue.record-options');
export interface RecordOptions {
  readonly tries?: number;
  readonly backoff?: readonly number[];
  /** Names what queued the job (`<event>/<listener>`, a notification) in the warning about a delay on `sync`; never stored, never published. */
  readonly label?: string;
}

const dispatches = channels.tracing('queue.dispatch');

export function recordOptionsOf(options: object): RecordOptions {
  return (options as { [RECORD_OPTIONS]?: RecordOptions })[RECORD_OPTIONS] ?? {};
}

/** A `bulk()` or `chain()` list: each entry's payload typed by its job class, checked like a single dispatch. */
export type PendingJobs<J extends readonly JobClass[]> = {
  readonly [K in keyof J]: readonly [job: J[K] & CheckJob<J[K]>, payload: JobInput<J[K]>];
};

/**
 * Queues jobs — injected like any service: `await this.#queue.dispatch(SendWelcomeMailJob, { userId: user.id })`. The
 * payload is checked against the job's `static schema` here (a mismatch is a type error, and at runtime a
 * {@link JobPayloadError}) and again before the job runs; delivery is at-least-once. **Inside a transaction**
 * (`connections.transaction()`) a job is queued only if the transaction commits. See `docs/queues.md#inside-a-transaction`.
 */
export interface Queue {
  /**
   * Queues one job. Returns its id (stable over retries).
   *
   * With `unique`: a no-op — resolving `undefined` — while one of this job with the same key is queued (or
   * running, with `uniqueUntil: 'done'`; for all of `uniqueFor`, with `'expiry'`). The key's lock lives in the app's cache, taken right here (visible to every
   * process at once); a dispatch that fails before its job is queued, or a rollback of a transaction around it, frees it again. See `docs/queues.md#unique-jobs`.
   */
  dispatch<J extends JobClass, const O extends DispatchOptions | UniqueDispatchOptions = DispatchOptions>(
    job: J & CheckJob<J>,
    payload: JobInput<J>,
    options?: O,
  ): Promise<DispatchResult<O>>;
  /**
   * Queues several jobs after checking every payload, and returns their ids: a few statements on `database`, one script call on `redis`.
   * Written as a unit only where the driver can; see `docs/queues.md#dispatching-jobs` for transactions, `sync` and a failure midway.
   */
  bulk<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options?: BatchOptions): Promise<string[]>;
  /**
   * Queues jobs to run one after the other: the first now, each next one only once the one before succeeded —
   * a job that fails for good (or discards itself) ends the chain. Every payload is checked now; the rest of the chain
   * travels in the job's record and is queued together with the acknowledgement of the job before it (one atomic step
   * of the driver). Returns the ids of all of them.
   *
   * ```ts
   * await queue.chain([[ImportProfileJob, { id }], [RebuildStatsJob, { userId }]]);
   * ```
   */
  chain<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options?: BatchOptions): Promise<string[]>;
  /**
   * The queue, writing through a database transaction you control yourself — like `repository.using(trx)`. Inside
   * `connections.transaction()` no `using()` is needed: a dispatch joins the transaction by itself. Through a transaction you
   * began yourself, nothing reports its commit: `JobQueued` is never fired, and a `sync` or unique job throws a `QueueError`. See
   * `docs/queues.md#inside-a-transaction`. Anything that is no transaction, the connection itself included, throws a `QueueError`.
   *
   * ```ts
   * const trx = await db.startTransaction().execute();
   * try {
   *   await this.#queue.using(trx).dispatch(SendWelcomeMailJob, { userId: user.id });
   *   await trx.commit().execute();
   * } catch (error) {
   *   await trx.rollback().execute();
   *   throw error;
   * }
   * ```
   */
  using(transaction: Transaction<any>): Queue;
  /** Jobs waiting or running on a queue (default: the connection's default queue): `size()`, `size('mail')`, `size('mail', { connection: 'redis' })`. */
  size(queue?: string, options?: { readonly connection?: string }): Promise<number>;
  /**
   * What the job `id` of a class with a `static result` returned — typed by that schema — or `undefined`: among other cases the job has not finished,
   * failed, ran on another class, its result expired, or the id is no UUID. It reads from `options.connection`, else the class's `static connection`,
   * else the default. `wait` polls for it for at most that long (or until `signal` aborts) — never in a request that may block for long. A `QueueError`
   * for: a class without `static result`, the `sync` connection (which keeps nothing), a connection that is not configured or whose driver keeps no
   * results, and a `wait` that is no span above 0; a `JobResultError` for a stored value that no longer matches the schema. See `docs/queues.md#job-results`.
   *
   * ```ts
   * const report = await queue.result(BuildReportJob, id);   // { url: string } | undefined
   * ```
   */
  result<J extends JobClass>(job: J & CheckResult<J>, id: string, options?: JobResultOptions): Promise<JobResult<J> | undefined>;
  /**
   * Queues jobs as one batch and resolves with the batch and the ids of its jobs. `then` runs once when every job has succeeded, `catch` at
   * the first failure, `finally` once every job has run; each is a job class with its payload, checked now. Without `allowFailures` the first
   * failure cancels the batch: its jobs that have not started are skipped. Every job and the continuations run on one connection whose driver
   * keeps batches (`sync` runs them itself), else a `QueueError`; a batch of no job is one too. Inside a transaction the batch exists only if it commits. On `sync` outside a transaction the whole batch runs before this resolves and the batch is as it ended; a failed job is not thrown, a failed continuation is. Inside a transaction the batch resolves as queued and runs at the commit, where `transaction()` throws a failed continuation. See `docs/queues.md#batches`.
   *
   * ```ts
   * const batch = await queue.batch(users.map((user) => [SendDigestJob, { userId: user.id }] as const), { then: [DigestSentJob, { count: users.length }] });
   * ```
   */
  batch<const J extends readonly JobClass[], T extends JobClass = never, C extends JobClass = never, F extends JobClass = never>(
    jobs: PendingJobs<J>,
    options?: BatchDispatchOptions<T, C, F>,
  ): Promise<DispatchedBatch>;
  /**
   * Queues `children` and runs `parent` once they have all run: the parent gets their results with `job.childResults()` and their outcomes with `job.children()`. Without
   * `onChildFailure: 'continue'` the first failed child cancels the flow: the children that have not started are skipped and the parent fails without running, its `failed()` runs and it lands in the
   * failed jobs. A flow has 1 to 1000 children, all and the parent on one connection whose driver keeps batches (`sync` runs them itself), else a `QueueError`. Inside a transaction the flow exists only if it
   * commits. On `sync` outside a transaction the whole flow runs before this resolves, and a parent that fails for a child's failure throws a `FlowFailedError` caused by it; inside a transaction it runs at the commit, where `transaction()` throws. See `docs/queues.md#flows`.
   *
   * ```ts
   * const flow = await queue.flow(BuildReportJob, { reportId }, [[RenderChartJob, { reportId, chart: 'sales' }], [RenderChartJob, { reportId, chart: 'costs' }]]);
   * ```
   */
  flow<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options?: FlowOptions,
  ): Promise<DispatchedFlow>;
  /**
   * Makes a flow that is a child of another: give it in the `flows` option of `flow()` or of another node. Its parent counts as a child of the flow around it, and runs once its own children have run. It writes nothing and checks nothing
   * yet — `flow()` checks every payload and the limits of the whole tree (10 levels, 10 000 jobs, 1000 children a node) before it writes. A node takes no `queue`, `connection`, `delay` or `priority`: the outer flow decides them, though a parent's own `static queue` still comes first.
   * See `docs/queues.md#nested-flows`.
   *
   * ```ts
   * const charts = queue.flowNode(RenderSectionJob, { section: 'charts' }, [[RenderChartJob, { chart: 'sales' }], [RenderChartJob, { chart: 'costs' }]]);
   * await queue.flow(BuildReportJob, { reportId }, [[LoadDataJob, { reportId }]], { flows: [charts] });
   * ```
   */
  flowNode<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options?: FlowNodeOptions,
  ): FlowNode;
  /**
   * The batch `id`, or `undefined` when there is none (also an id that is no lowercase UUID, which asks no store, and a `sync` connection, which keeps no batches). It reads
   * from `options.connection`, else the default. A `QueueError` for a connection that is not configured or whose driver keeps no batches. The id is no permission: see
   * `docs/queues.md#batches`.
   */
  findBatch(id: string, options?: { readonly connection?: string }): Promise<Batch | undefined>;
  /**
   * Cancels the batch `id`: its jobs that have not started are skipped, a job that runs finishes, `finally` still runs and `then` never does. Resolves `true` when it cancelled, `false` when
   * there is no such batch, it has finished or it is cancelled already (also an id that is no lowercase UUID and a `sync` connection, which ask no store). It acts on `options.connection`, else the default;
   * a `QueueError` for a connection that is not configured or whose driver keeps no batches. The id is no permission: store it with its owner and check who may cancel — see
   * `docs/queues.md#cancelling-a-batch`. A `QueueError` inside a transaction, since a rollback could undo a cancel that returned `true`: call it after the transaction, or from `afterCommit()`.
   */
  cancelBatch(id: string, options?: { readonly connection?: string }): Promise<boolean>;
}
export const Queue = token<Queue>('Queue');

/** Refuses what a JS caller may pass in place of `{ connection }` — a string, or a misspelled key — which would cancel on the default connection. @internal */
export function checkCancelOptions(id: unknown, options: unknown): void {
  const keys = typeof options === 'object' && options !== null && !Array.isArray(options) ? Object.keys(options) : undefined;

  if (keys === undefined || keys.some((key) => key !== 'connection')) {
    throw new TypeError(
      `cancelBatch(${JSON.stringify(id)}, ${JSON.stringify(options)}) takes the connection in an options object — cancelBatch(id, { connection: 'redis' }).`,
    );
  }
}

/**
 * A queue connection as configured: which driver, its default queue, and (for every driver but `sync`) how long a claim holds.
 * `custom` is a driver that a provider brings (`static queueDrivers`); its queue and `retryAfterSeconds` are those its factory returned.
 */
export type QueueConnectionOptions =
  | { readonly driver: 'sync'; readonly queue: string }
  | {
      readonly driver: 'database' | 'redis';
      readonly queue: string;
      readonly connection: string;
      readonly retryAfterSeconds: number;
    }
  | { readonly driver: 'custom'; readonly queue: string; readonly retryAfterSeconds: number };

export interface QueueManagerDependencies {
  /** The options of a connection, `undefined` when there is none of that name. */
  readonly connection: (name: string) => QueueConnectionOptions | undefined;
  /** The names of all connections, for the message of an unknown one. */
  readonly connectionNames: () => readonly string[];
  readonly default: string;
  readonly registry: JobRegistry;
  /** The driver of a (non-sync) connection — built once per connection. */
  readonly driver: (connection: string) => QueueDriver;
  /** Runs `sync` jobs at once. */
  readonly runner: () => JobRunner;
  readonly cipher: () => Promise<PayloadCipher>;
  readonly clock: Clock;
  readonly logger: Logger;
  /** The app's cache — for the locks of unique jobs (asked for only when one is dispatched). */
  readonly cache?: CacheSource;
  /** `JobQueued` (and, for `sync`, `JobProcessing`, `JobProcessed`, `JobFailed`) — the app's `EventDispatcher`. */
  readonly events?: JobEvents;
  /** The app its dispatches are reported for on the `queue.dispatch` channel. */
  readonly app?: Application;
  /** Masks a failing listener's text in the log — the app's, so the names its packages add (the session cookie) count; without one, the core's key list. */
  readonly redactor?: Redactor;
}

/**
 * Refuses a priority other than 0 for a driver that does not order by it: `priorities()` must resolve exactly `true`. The one rule
 * of the queue, the fake and `queue:retry`; `kind` is the connection's driver (`database`, `redis`, `custom`). A `database` connection
 * whose jobs table lacks the column says what to run. @internal
 */
export async function assertPriority(priority: number, kind: string, name: string, driver: QueueDriver): Promise<void> {
  if (priority === 0 || (await driver.priorities?.()) === true) return;
  throw new QueueError(
    kind === 'database'
      ? `The jobs table of the "${name}" queue connection ${PRIORITY_COLUMN_MISSING}`
      : `The ${kind} queue connection "${name}" does not order jobs by priority.`,
  );
}

/** What a sync run did with the unique lock of its dispatch, which decides whether the dispatch frees it when the run fails. */
interface SyncUnique {
  /** An `'expiry'` lock holds whatever the job does. */
  readonly keeps: boolean;
  /** The job was read: an `'expiry'` lock is kept from then on. */
  ran: boolean;
  /**
   * The lock was freed once, by the run or by the dispatch after a failed run (set before the cache is asked, so a cache
   * that fails or does not answer counts too).
   */
  freed: boolean;
}

/** True when a failed dispatch must leave the lock alone: it is kept, or it was freed already. */
function keptByRun(run: SyncUnique): boolean {
  return (run.keeps && run.ran) || run.freed;
}

/** What a job class names for its dispatches (`static queue`, `static connection`); nothing for a value that is no class. */
function staticsOf(job: unknown): Pick<JobStatics, 'queue' | 'connection'> {
  return typeof job === 'function' ? (job as Partial<JobStatics>) : {};
}

/** The option fields besides `queue` and `connection` that {@link copyOptions} carries over; the type test lists none missing. @internal */
export const COPIED_OPTION_KEYS = [
  'delay',
  'priority',
  'unique',
  'uniqueFor',
  'uniqueUntil',
] as const satisfies readonly (keyof UniqueDispatchOptions)[];

/**
 * A plain copy of dispatch options with a queue and a connection of their own. Each field is read by property access — options may
 * come from getters or a prototype, which a spread drops — and only a defined one is set. The record options of queued listeners go along.
 */
function copyOptions<O extends DispatchOptions | UniqueDispatchOptions>(
  options: O,
  queue: string | undefined,
  connection: string | undefined,
): O {
  const given = options as UniqueDispatchOptions & { [RECORD_OPTIONS]?: RecordOptions };
  const copy: Record<string | symbol, unknown> = {};

  for (const key of COPIED_OPTION_KEYS) {
    const value = given[key];

    if (value !== undefined) copy[key] = value;
  }

  const queueName = queue ?? given.queue;
  const connectionName = connection ?? given.connection;

  if (queueName !== undefined) copy.queue = queueName;
  if (connectionName !== undefined) copy.connection = connectionName;
  const record = given[RECORD_OPTIONS];

  if (record !== undefined) copy[RECORD_OPTIONS] = record;

  return copy as O;
}

/**
 * The options of a dispatch with the job class's `static queue` and `static connection` filled in where the dispatch names none:
 * the option wins, then the class, then the connection's own default. Without a static to apply the options are returned as they are.
 * A job that is no class is left to `prepareRecord()` to refuse. @internal
 */
export function withStatics<O extends DispatchOptions | UniqueDispatchOptions>(job: unknown, options: O): O {
  const { queue, connection } = staticsOf(job);
  const useQueue = options.queue === undefined && queue !== undefined;
  const useConnection = options.connection === undefined && connection !== undefined;

  return useQueue || useConnection
    ? copyOptions(options, useQueue ? queue : undefined, useConnection ? connection : undefined)
    : options;
}

/**
 * The options of a `bulk()` or `chain()` with the one connection its jobs go to: the option, or else the connection every job class names
 * (a class that names none counts as `fallback`, the default). Jobs that name different ones refuse — a chain's links travel in one record.
 * @internal
 */
export function withSharedConnection<O extends DispatchOptions>(
  kind: 'bulk' | 'chain' | 'batch' | 'flow',
  jobs: readonly PendingJob[],
  options: O,
  fallback: string,
): O {
  if (options.connection !== undefined) return options;
  // Each class once per connection, so a large bulk() of one class costs one look per job.
  const classes = new Map<string, Set<string>>();
  let named: string | undefined;

  for (const [job] of jobs) {
    if (typeof job !== 'function') continue;
    if (job.connection !== undefined) named = job.connection;
    const name = job.connection ?? fallback;
    const names = classes.get(name) ?? new Set<string>();

    names.add(nameOf(job));
    classes.set(name, names);
  }

  if (classes.size > 1) {
    const list = [...classes].map(([name, names]) => `${[...names].join(', ')} on "${name}"`).join('; ');

    throw new QueueError(
      `${kind}() queues its jobs${kind === 'batch' ? ' and its then, catch and finally' : kind === 'flow' ? ' and its parent' : ''} on one connection, but they name different ones: ${list}. Name one with the connection option${kind === 'batch' || kind === 'flow' ? '' : ', or queue them in separate calls'}.`,
    );
  }

  return named === undefined ? options : copyOptions(options, undefined, named);
}

/**
 * The connection and queue a `queue.dispatch` message reports. A `bulk()` whose entries land on different queues reports `''`; a chain's
 * links share the queue of the first. A `batch()` and a `flow()` report the queue of the jobs they queue at once (the first `queuedAtOnce` of `jobs`), `''` when those differ; what is released later
 * (`then`, `catch`, `finally`, parents) is not counted. `defaults` gives the connection's own queue (`undefined` when it has none); `shared` is the
 * connection a job class that names none counts as when the jobs are compared (default: `defaults.connection`). @internal
 */
export function routeOf(
  kind: QueueDispatchMessage['kind'],
  jobs: readonly PendingJob[],
  options: DispatchOptions | UniqueDispatchOptions,
  defaults: { readonly connection: string; readonly shared?: string; readonly queue: (connection: string) => string | undefined },
  queuedAtOnce?: number,
): { connection: string; queue: string } {
  // A single dispatch comes with its statics applied already.
  if (kind === 'dispatch') {
    const connection = options.connection ?? defaults.connection;

    return { connection, queue: options.queue ?? defaults.queue(connection) ?? '' };
  }

  let shared: DispatchOptions | UniqueDispatchOptions = options;

  try {
    shared = withSharedConnection(kind, jobs, options as DispatchOptions, defaults.shared ?? defaults.connection);
  } catch {
    // Jobs on different connections fail the dispatch itself, with its message.
  }

  const connection = shared.connection ?? defaults.connection;
  const fallback = defaults.queue(connection) ?? '';

  if (shared.queue !== undefined) return { connection, queue: shared.queue };
  if (kind === 'chain') return { connection, queue: staticsOf(jobs[0]?.[0]).queue ?? fallback };
  // A batch and a flow queue their first `queuedAtOnce` jobs now; the rest is released later and does not count.
  const queues = new Set(jobs.slice(0, queuedAtOnce).map(([job]) => staticsOf(job).queue ?? fallback));

  return { connection, queue: queues.size > 1 ? '' : (queues.values().next().value ?? fallback) };
}

/** A job checked and ready to queue: its record and that record as stored. `queue` is its own, from a `bulk()` entry's class; else the dispatch's. */
interface Prepared {
  readonly record: JobRecord;
  readonly serialized: string;
  readonly queue?: string;
}

/** Why `cancelBatch()` refuses inside a transaction: it acts at once (on `database` as a step of the transaction), so a rollback could undo a `true` it has returned. */
export const CANCEL_IN_TRANSACTION =
  'cancelBatch() cannot run inside a transaction: a rollback would undo a cancel that it reported as done. Call it after connections.transaction() has returned, or from afterCommit() of @marmeon/core.';

/** Why the sync queue refuses a job for a transaction the app began itself: it could not tell when that transaction commits. */
export const SYNC_DETACHED_JOB =
  "The sync queue cannot run a job for a transaction you began yourself (Kysely's db.transaction() or db.startTransaction()): it could not tell when the transaction commits. Dispatch inside connections.transaction() instead.";

/** Why the sync queue refuses a batch or flow for a transaction the app began itself. */
export const SYNC_DETACHED_COMPOSITION =
  "The sync queue cannot run a batch or flow for a transaction you began yourself (Kysely's db.transaction() or db.startTransaction()): it could not tell when the transaction commits. Dispatch inside connections.transaction() instead.";

/** Why `queue.using()` refuses a value that is no database transaction. */
export const USING_NEEDS_TRANSACTION =
  'queue.using() takes a database transaction (the trx of connections.transaction() or db.transaction().execute(async (trx) => …)), not a connection or any other value.';

/** Throws the `QueueError` of `USING_NEEDS_TRANSACTION` unless `value` is a Kysely transaction: `isTransaction` must be exactly `true`. */
export function assertUsingTransaction(value: unknown): asserts value is Transaction<any> {
  const candidate = value as { selectFrom?: unknown; isTransaction?: unknown } | null | undefined;

  if (typeof candidate?.selectFrom !== 'function' || candidate.isTransaction !== true) {
    throw new QueueError(USING_NEEDS_TRANSACTION);
  }
}

/** Why a unique job cannot follow a transaction the app began itself: the transaction cannot tell when it rolls back. */
export const UNIQUE_DETACHED =
  "A unique job cannot follow a transaction you began yourself (Kysely's db.transaction() or db.startTransaction()): its lock could not be freed when the transaction rolls back. Dispatch it inside connections.transaction() instead.";

/** Why `queue.using(trx)` refuses a connection whose driver (`driver`) cannot write into a database transaction. */
export function noTransactionWrite(driver: string, name: string): string {
  return `The ${driver} queue connection "${name}" cannot write into a database transaction.`;
}

/** Why a connection keeps no batches: the tables a `database` connection lacks (and what to run), or a driver without a store. */
async function noBatchStore(
  instance: unknown,
  driver: string,
  name: string,
  what: 'batches' | 'flows' = 'batches',
): Promise<string> {
  return driver === 'database'
    ? `The queue connection "${name}" cannot keep ${what} yet: ${await noStoreReason(instance)}`
    : `The ${driver} queue connection "${name}" does not keep ${what} (its driver has no store for them).`;
}

/** The `Queue` of a running app: one driver per connection (`QUEUE_DRIVER`, or `{ connection }` per dispatch). */
export class QueueManager implements Queue {
  readonly #deps: QueueManagerDependencies;
  readonly #transaction: Transaction<any> | undefined;
  readonly #redactor: Redactor;
  /** The connection, job name and label this app warned about a delay on `sync` — shared with the managers `using()` makes. */
  readonly #warnedDelays: Set<string>;

  constructor(dependencies: QueueManagerDependencies, transaction?: Transaction<any>, warnedDelays: Set<string> = new Set()) {
    this.#deps = dependencies;
    this.#transaction = transaction;
    this.#warnedDelays = warnedDelays;
    this.#redactor = dependencies.redactor ?? new Redactor();
  }

  dispatch<J extends JobClass, const O extends DispatchOptions | UniqueDispatchOptions = DispatchOptions>(
    job: J & CheckJob<J>,
    payload: JobInput<J>,
    options?: O,
  ): Promise<DispatchResult<O>> {
    const given = withStatics(job, options ?? {});

    if (!this.#deps.app || !dispatches.hasSubscribers)
      return asChildWrite(() => this.#dispatch(job, payload, given)) as Promise<DispatchResult<O>>;
    const message = this.#message('dispatch', [[job, payload]], given);

    return trace(
      dispatches,
      message,
      () => asChildWrite(() => this.#dispatch(job, payload, given, message.traceparent)),
      (ended, id) => {
        ended.jobIds = id === undefined ? [] : [id];
      },
      shownOfDispatch,
    ) as Promise<DispatchResult<O>>;
  }

  async #dispatch(
    job: JobClass,
    payload: unknown,
    options: DispatchOptions | UniqueDispatchOptions,
    traceparent?: string,
  ): Promise<string | undefined> {
    const unique =
      options.unique === undefined ? undefined : uniqueRecord(job, options as UniqueDispatchOptions, this.#deps.registry);

    // Before any lock: a refused dispatch holds nothing. `sync` ignores a delay.
    if (unique?.until === 'expiry')
      refuseDelayedExpiry(
        unique,
        job.job,
        this.#connection(options.connection ?? this.#deps.default).driver === 'sync' ? 0 : delaySeconds(options.delay),
      );
    const stored = unique && storedUnique(unique);
    const prepared = await prepareRecord(this.#deps, job, payload, {
      ...recordOptionsOf(options),
      priority: options.priority,
      ...(stored ? { unique: stored } : {}),
      ...(traceparent ? { traceparent } : {}),
    });

    if (!unique) return (await this.#push([prepared], options))[0]!;

    return this.#pushUnique(prepared, unique, options);
  }

  bulk<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options: BatchOptions = {}): Promise<string[]> {
    if ((options as { unique?: unknown }).unique !== undefined)
      throw new QueueError('bulk() queues no unique jobs — dispatch them one by one.');
    const pending = jobs as unknown as readonly PendingJob[];
    const run = async (traceparent?: string) => {
      const shared = withSharedConnection('bulk', pending, options as DispatchOptions, this.#deps.default);
      const prepared = await this.#prepareAll(pending, traceparent, shared.priority);

      // Each entry its own queue: the option, else its class's.
      return this.#push(
        prepared.map((entry, index) => ({
          ...entry,
          ...(shared.queue === undefined && staticsOf(pending[index]![0]).queue !== undefined
            ? { queue: staticsOf(pending[index]![0]).queue }
            : {}),
        })),
        shared,
      );
    };

    if (!this.#deps.app || !dispatches.hasSubscribers) return asChildWrite(() => run());
    const message = this.#message('bulk', pending, options as DispatchOptions);

    return trace(
      dispatches,
      message,
      () => asChildWrite(() => run(message.traceparent)),
      (ended, ids) => {
        ended.jobIds = ids;
      },
      shownOfDispatch,
    );
  }

  chain<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options: BatchOptions = {}): Promise<string[]> {
    if ((options as { unique?: unknown }).unique !== undefined)
      return Promise.reject(new QueueError('chain() takes no unique key — a chain is queued as it is.'));
    const pending = jobs as unknown as readonly PendingJob[];
    const run = async (traceparent?: string) => {
      // One record, so one connection; the links run on the queue of the first, unless the dispatch names one.
      const shared = withStatics(
        pending[0]?.[0],
        withSharedConnection('chain', pending, options as DispatchOptions, this.#deps.default),
      );
      const { first, ids } = await prepareChain(this.#deps, pending, traceparent, shared.priority);

      await this.#push([first], shared);

      return ids;
    };

    if (!this.#deps.app || !dispatches.hasSubscribers) return asChildWrite(() => run());
    const message = this.#message('chain', pending, options as DispatchOptions);

    return trace(
      dispatches,
      message,
      () => asChildWrite(() => run(message.traceparent)),
      (ended, ids) => {
        ended.jobIds = ids;
      },
      shownOfDispatch,
    );
  }

  async batch<
    const J extends readonly JobClass[],
    T extends JobClass = never,
    C extends JobClass = never,
    F extends JobClass = never,
  >(jobs: PendingJobs<J>, options: BatchDispatchOptions<T, C, F> = {}): Promise<DispatchedBatch> {
    const pending = checkBatch(jobs, options);
    const following = continuationsOf(options).map(({ pending: entry }) => entry);

    if (!this.#deps.app || !dispatches.hasSubscribers) return asChildWrite(() => this.#batch(pending, following, options));
    const message = this.#message('batch', [...pending, ...following], options as DispatchOptions, pending.length);

    return trace(
      dispatches,
      message,
      () => asChildWrite(() => this.#batch(pending, following, options, message.traceparent)),
      (ended, batch) => {
        ended.jobIds = [...batch.jobIds];
        ended.batchId = batch.id;
      },
      shownOfDispatch,
    );
  }

  async #batch(
    pending: readonly PendingJob[],
    following: readonly PendingJob[],
    options: BatchDispatchOptions<any, any, any>,
    traceparent?: string,
  ): Promise<DispatchedBatch> {
    // One store holds the batch and what follows it: members and continuations share a connection, the option or what their classes name.
    const shared = withSharedConnection('batch', [...pending, ...following], options as DispatchOptions, this.#deps.default);
    const name = shared.connection ?? this.#deps.default;
    const connection = this.#connection(name);

    if (connection.driver === 'sync') {
      const delay = delaySeconds(options.delay);
      // The sync connection runs the batch at once and ignores a delay: the members are written as due.
      const { batch, pushes, ids } = await prepareBatch(
        this.#deps,
        pending,
        { ...options, delay: undefined },
        { queue: connection.queue },
        traceparent,
      );
      const initial: StoredBatch = {
        v: 1,
        id: batch.id,
        kind: 'batch',
        ...(batch.name === undefined ? {} : { name: batch.name }),
        totalJobs: batch.total,
        pendingJobs: batch.total,
        failedJobs: 0,
        failedJobIds: [],
        allowFailures: batch.allowFailures,
        createdAt: this.#deps.clock.now(),
      };
      const queued = () =>
        Promise.all(
          pushes.map(({ queue }, index) =>
            this.#emit(
              new JobQueued({
                connection: name,
                queue,
                job: (pending[index]![0] as JobClass).job,
                jobId: ids[index]!,
                delaySeconds: delay,
              }),
            ),
          ),
        );
      const ended = await this.#composeNow(
        name,
        delay,
        pending.map(([job]) => (job as JobClass).job),
        options,
        [batch],
        pushes,
        queued,
      );

      return { ...toBatch(ended ?? initial), jobIds: ids };
    }

    const driver = this.#driver(name);

    await assertPriority(priorityOf(options.priority), connection.driver, name, driver);
    const store = await driver.composition?.();

    if (store === undefined) throw new QueueError(await noBatchStore(driver, connection.driver, name));
    const { batch, pushes, ids } = await prepareBatch(this.#deps, pending, options, { queue: connection.queue }, traceparent);
    const delay = delaySeconds(options.delay);
    const queued = () =>
      Promise.all(
        pushes.map(({ queue }, index) =>
          this.#emit(
            new JobQueued({
              connection: name,
              queue,
              job: (pending[index]![0] as JobClass).job,
              jobId: ids[index]!,
              delaySeconds: delay,
            }),
          ),
        ),
      );
    const createdAt = this.#deps.clock.now();

    await this.#create(driver, () => store.create([batch], pushes), queued);

    return {
      ...toBatch({
        v: 1,
        id: batch.id,
        kind: 'batch',
        ...(batch.name === undefined ? {} : { name: batch.name }),
        totalJobs: batch.total,
        pendingJobs: batch.total,
        failedJobs: 0,
        failedJobIds: [],
        allowFailures: batch.allowFailures,
        createdAt,
      }),
      jobIds: ids,
    };
  }

  async flow<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options: FlowOptions = {},
  ): Promise<DispatchedFlow> {
    const tree = checkFlowTree([parent, payload] as unknown as PendingJob, children, options);

    if (!this.#deps.app || !dispatches.hasSubscribers) return asChildWrite(() => this.#flow(tree, options));
    const message = this.#message('flow', jobsOfFlow(tree), options as DispatchOptions, queuedJobsOfFlow(tree).length);

    return trace(
      dispatches,
      message,
      () => asChildWrite(() => this.#flow(tree, options, message.traceparent)),
      (ended, flow) => {
        ended.jobIds = queuedIdsOf(flow);
        ended.batchId = flow.id;
      },
      shownOfDispatch,
    );
  }

  async #flow(tree: FlowTree, options: FlowOptions, traceparent?: string): Promise<DispatchedFlow> {
    // One store holds the flow: every parent and child of every level shares a connection, the option or what their classes name.
    const shared = withSharedConnection('flow', jobsOfTree(tree), options as DispatchOptions, this.#deps.default);
    const name = shared.connection ?? this.#deps.default;
    const connection = this.#connection(name);

    if (connection.driver === 'sync') {
      const delay = delaySeconds(options.delay);
      const {
        batches,
        pushes,
        queued: ids,
        dispatched,
      } = await prepareFlow(
        this.#deps,
        { ...tree, options: { ...tree.options, delay: undefined } },
        { queue: connection.queue },
        traceparent,
      );
      const queued = () =>
        Promise.all(
          pushes.map(({ queue }, index) =>
            this.#emit(
              new JobQueued({ connection: name, queue, job: ids[index]!.job, jobId: ids[index]!.id, delaySeconds: delay }),
            ),
          ),
        );

      await this.#composeNow(
        name,
        delay,
        ids.map(({ job }) => job),
        options,
        batches,
        pushes,
        queued,
      );

      return dispatched;
    }

    const driver = this.#driver(name);

    await assertPriority(priorityOf(options.priority), connection.driver, name, driver);
    const store = await driver.composition?.();

    if (store === undefined) throw new QueueError(await noBatchStore(driver, connection.driver, name, 'flows'));
    const {
      batches,
      pushes,
      queued: ids,
      dispatched,
    } = await prepareFlow(this.#deps, tree, { queue: connection.queue }, traceparent);
    const delay = delaySeconds(options.delay);
    const queued = () =>
      Promise.all(
        pushes.map(({ queue }, index) =>
          this.#emit(
            new JobQueued({ connection: name, queue, job: ids[index]!.job, jobId: ids[index]!.id, delaySeconds: delay }),
          ),
        ),
      );

    await this.#create(driver, () => store.create(batches, pushes), queued);

    return dispatched;
  }

  flowNode<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options?: FlowNodeOptions,
  ): FlowNode {
    return makeFlowNode(parent, payload, children, options);
  }

  /**
   * Writes a batch or flow like `#push` writes a job: through a transaction (`using(trx)`), or joining the ambient one, it is part of it; where the driver cannot join, it is created after the commit.
   * `queued` tells the events once the jobs are written.
   */
  async #create(driver: QueueDriver, create: () => Promise<void>, queued: () => Promise<unknown>): Promise<void> {
    if (this.#transaction === undefined && inTransaction() && !(await driver.joinsTransaction?.())) {
      await afterCommit(async () => {
        await create();
        await queued();
      });
    } else {
      await this.#written(create, queued);
    }
  }

  /**
   * Writes jobs into the transaction they join (through `using(trx)`, or the ambient one) and tells `queued` once it commits; at once outside one,
   * never for a transaction the call chain's hooks do not follow. The hook is registered before the write starts, so that both belong to the same
   * level: a dispatch nobody awaits, started inside a unit of the queue (from a plugin), writes into the unit's savepoint, and when that rolls back,
   * its hook goes with it. Registered after the write, it would land in the level around the savepoint once that had ended.
   */
  async #written(write: () => Promise<void>, queued: () => Promise<unknown>): Promise<void> {
    if (this.#detached()) return write();
    if (!inTransaction()) {
      leaveWrites();
      await write();
      await queued();

      return;
    }

    let written = false;

    await afterCommit(() => (written ? queued() : undefined));
    await write();
    written = true;
  }

  async findBatch(id: string, options: { readonly connection?: string } = {}): Promise<Batch | undefined> {
    const name = options?.connection ?? this.#deps.default;
    const connection = this.#connection(name);

    // The sync connection keeps nothing, and an id that is no UUID names nothing: neither asks a store.
    if (connection.driver === 'sync' || !isCompositionId(id)) return undefined;
    const store = await this.#driver(name).composition?.();

    if (store === undefined)
      throw new QueueError(`${await noBatchStore(this.#driver(name), connection.driver, name)} There is no batch to read.`);
    const found = await store.find(id);

    return found === undefined ? undefined : toBatch(found);
  }

  async cancelBatch(id: string, options: { readonly connection?: string } = {}): Promise<boolean> {
    checkCancelOptions(id, options);
    const name = options?.connection ?? this.#deps.default;
    const connection = this.#connection(name);

    if (connection.driver === 'sync' || !isCompositionId(id)) return false;
    if (this.#transaction !== undefined || inTransaction()) throw new QueueError(CANCEL_IN_TRANSACTION);
    const store = await this.#driver(name).composition?.();

    if (store === undefined)
      throw new QueueError(`${await noBatchStore(this.#driver(name), connection.driver, name)} There is no batch to cancel.`);

    return store.cancel(id);
  }

  /** A `queue.dispatch` message — only built while something listens. */
  #message(
    kind: QueueDispatchMessage['kind'],
    pending: readonly (readonly [JobClass, unknown])[],
    options: DispatchOptions | UniqueDispatchOptions,
    queuedAtOnce?: number,
  ): QueueDispatchMessage {
    const { connection, queue } = routeOf(
      kind,
      pending as readonly PendingJob[],
      options,
      { connection: this.#deps.default, queue: (name) => this.#deps.connection(name)?.queue },
      queuedAtOnce,
    );
    let delay = 0;

    try {
      delay = delaySeconds(options.delay);
    } catch {
      // An invalid delay fails the dispatch itself, with its message.
    }

    return {
      ...messageBase(this.#deps.app!),
      kind,
      jobs: pending.map(([job]) => (typeof job === 'function' && typeof job.job === 'string' ? job.job : String(job))),
      payloads: pending.map(([, payload]) => payload),
      encrypted: pending.map(([job]) => isEncryptedJob(job)),
      connection,
      queue,
      delaySeconds: delay,
      ...(options.unique === undefined ? {} : { unique: String(options.unique) }),
      jobIds: [],
    };
  }

  using(transaction: Transaction<any>): Queue {
    assertUsingTransaction(transaction);

    return new QueueManager(this.#deps, transaction, this.#warnedDelays);
  }

  async size(queue?: string, sizeOptions: { readonly connection?: string } = {}): Promise<number> {
    if (typeof sizeOptions !== 'object' || sizeOptions === null) {
      throw new TypeError(
        `size(${JSON.stringify(queue)}, ${JSON.stringify(sizeOptions)}) takes the connection in an options object — size(queue, { connection: ${JSON.stringify(sizeOptions)} }).`,
      );
    }

    const connection = sizeOptions.connection ?? this.#deps.default;
    const options = this.#connection(connection);

    if (options.driver === 'sync') return 0;

    return this.#driver(connection).size(queue ?? options.queue);
  }

  async result<J extends JobClass>(
    job: J & CheckResult<J>,
    id: string,
    options: JobResultOptions = {},
  ): Promise<JobResult<J> | undefined> {
    if (typeof job !== 'function' || job.result === undefined)
      throw new QueueError(
        `${nameOf(job as object)} keeps no result: add static result (a Standard Schema of what handle() returns) to its class.`,
      );
    const name = options.connection ?? staticsOf(job).connection ?? this.#deps.default;

    if (this.#connection(name).driver === 'sync')
      throw new QueueError(
        `The sync queue connection "${name}" keeps no results: a job runs at its dispatch and nothing is stored. Queue the job on a worker's connection to read its result.`,
      );
    const seconds = waitSeconds(options.wait);

    // Before the store, and before any wait: an id that is no UUID names no result, however long it is waited for.
    if (!isCompositionId(id)) return undefined;
    const deps = {
      cipher: this.#deps.cipher,
      warn: (message: string) => guardedLog(() => this.#deps.logger.child({ job: job.job }).warn(message)),
    };
    // The store is asked for within the look: `wait` and `signal` bound a driver's `composition()` as they bound the read.
    // A look still waiting for the store when the call ends reads nothing after it (it may run in the app's transaction).
    let store: QueueComposition | undefined;
    let ended = false;
    const look = async () => {
      store ??= await this.#driver(name).composition?.();
      if (ended) return undefined;
      if (store === undefined) {
        throw new QueueError(
          this.#connection(name).driver === 'database'
            ? `The queue connection "${name}" cannot keep job results yet: ${await noStoreReason(this.#driver(name))}`
            : `The queue connection "${name}" cannot keep job results (its driver has no store for them), so there is no result to read.`,
        );
      }

      return fetchResult(store, job, id, deps);
    };
    let found;

    try {
      found = await pollResult(look, seconds, options.signal);
    } finally {
      ended = true;
    }

    return found?.value as JobResult<J> | undefined;
  }

  /**
   * Writing through a transaction the call chain's hooks do not follow — one the app began itself (`db.startTransaction()`,
   * `db.transaction()`), a second connection's, or a savepoint of another connection: nothing reports its commit or
   * rollback, so work that must follow it (a sync job, a unique lock, the event) has nothing to hang on.
   */
  #detached(): boolean {
    return this.#transaction !== undefined && !followsTransaction(this.#transaction);
  }

  /** The connection's driver — writing and reading through the transaction, if this queue has one. */
  #driver(name: string): QueueDriver {
    const driver = this.#deps.driver(name);

    if (this.#transaction === undefined) return driver;
    if (!driver.using) throw new QueueError(noTransactionWrite(this.#connection(name).driver, name));

    return driver.using(this.#transaction);
  }

  #prepareAll(jobs: readonly PendingJob[], traceparent?: string, priority?: number): Promise<Prepared[]> {
    // Every payload is checked before the first is queued: a bad one queues none.
    return Promise.all(
      jobs.map(([job, payload]) =>
        prepareRecord(this.#deps, job, payload, { ...(traceparent ? { traceparent } : {}), priority }),
      ),
    );
  }

  /**
   * A unique job: its lock first — on the cache's own connection, outside any transaction, so every process sees
   * it at once — then, inside a transaction, `afterRollback` to free it again if the job never comes to exist, then the
   * push (into the transaction, or held until its commit).
   */
  async #pushUnique(
    prepared: Prepared,
    unique: UniqueDispatch,
    options: DispatchOptions | UniqueDispatchOptions,
  ): Promise<string | undefined> {
    const { record } = prepared;

    if (this.#detached()) {
      throw new QueueError(UNIQUE_DETACHED);
    }

    // Where afterRollback() would throw for a finished transaction: before the lock is taken, so a refused dispatch holds nothing.
    inTransaction();
    // A refused dispatch holds no lock: the driver is asked before the key is taken.
    delaySeconds(options.delay);
    const name = options.connection ?? this.#deps.default;
    const connection = this.#connection(name);

    if (connection.driver !== 'sync')
      await assertPriority(priorityOf(options.priority), connection.driver, name, this.#driver(name));
    const lock = uniqueLock(await this.#cache(), unique, record.uuid);
    let taken: boolean;

    try {
      taken = await lock.get();
    } catch (error) {
      // The lock may be set although its reply was lost: free it (owner-checked, so only this dispatch's).
      await freeWithin(() => lock.release()).catch(() => {});
      throw error;
    }

    if (!taken) {
      this.#deps.logger
        .child({ dispatched: record.job })
        .debug(`Not queued: ${record.job} is queued already with the same unique key`);

      return undefined;
    }

    // 'expiry' holds the key whatever the job does: a sync job that ran (and failed) keeps it.
    const kept: SyncUnique = { keeps: unique.until === 'expiry', ran: false, freed: false };

    try {
      await afterRollback(() => lock.release());
      await this.#push([prepared], options, () => freeWithin(() => lock.release()), kept);
    } catch (error) {
      if (!keptByRun(kept)) await freeWithin(() => lock.release()).catch(() => {});
      throw error;
    }

    return record.uuid;
  }

  /**
   * `failed`: frees what the dispatch took (a unique lock) when the work held until the commit fails — the push, or the run of a sync job.
   * `kept`: what a sync run did with the lock — an `'expiry'` lock is kept once the job was read, and a lock the run freed itself (bounded; a failure is logged) is not freed again.
   */
  async #push(
    prepared: readonly Prepared[],
    options: DispatchOptions | UniqueDispatchOptions,
    failed?: () => Promise<unknown>,
    kept?: SyncUnique,
  ): Promise<string[]> {
    const name = options.connection ?? this.#deps.default;
    const connection = this.#connection(name);
    const queueOf = (entry: Prepared) => entry.queue ?? options.queue ?? connection.queue;
    const delay = delaySeconds(options.delay);
    const priority = priorityOf(options.priority);
    const ids = prepared.map(({ record }) => record.uuid);
    const queued = () =>
      Promise.all(
        prepared.map((entry) =>
          this.#emit(
            new JobQueued({
              connection: name,
              queue: queueOf(entry),
              job: entry.record.job,
              jobId: entry.record.uuid,
              delaySeconds: delay,
            }),
          ),
        ),
      );

    if (connection.driver === 'sync') {
      if (this.#detached()) {
        throw new QueueError(SYNC_DETACHED_JOB);
      }

      if (delay > 0) {
        // Where afterCommit() would throw for a finished transaction, so a refused dispatch says nothing.
        inTransaction();
        this.#warnDelayIgnored(name, prepared, delay, options);
      }

      // Outside a transaction it runs now, and no write it was started in can take it back.
      if (!inTransaction()) leaveWrites();
      // Held until the commit inside a transaction: a sync job must never act on data that is rolled back.
      await afterCommit(async () => {
        try {
          await queued();
          await this.#runNow(prepared, name, queueOf, kept);
        } catch (error) {
          // The job never ran (or failed before its own release): free what the dispatch took, by its owner.
          if (!(kept && keptByRun(kept))) {
            // Freed here, once: the catch of #pushUnique would free it a second time (and wait for the cache a second time).
            if (kept) kept.freed = true;
            await failed?.().catch(() => {});
          }

          throw error;
        }
      });

      return ids;
    }

    const driver = this.#driver(name);

    await assertPriority(priority, connection.driver, name, driver);
    const availableAt = this.#deps.clock.now() + Math.round(delay * 1000);
    const push = async () => {
      const entries = prepared.map((entry) => ({
        queue: queueOf(entry),
        payload: JSON.stringify({ ...entry.record, availableAt }),
        delaySeconds: delay,
        ...(priority === 0 ? {} : { priority }),
      }));

      if (entries.length > 1 && driver.pushMany) await driver.pushMany(entries);
      else
        for (const entry of entries)
          await driver.push(entry.queue, entry.payload, entry.delaySeconds, priority === 0 ? undefined : { priority });
    };

    // Explicitly through a transaction (`using(trx)`), or joining the ambient one: part of it. Inside a transaction the
    // driver cannot join (another database connection, redis): after the commit.
    if (this.#transaction === undefined && inTransaction() && !(await driver.joinsTransaction?.())) {
      await afterCommit(async () => {
        try {
          await push();
        } catch (error) {
          await failed?.().catch(() => {});
          throw error;
        }

        await queued();
      });
    } else {
      // Part of a transaction: queued once it commits. A transaction the app began itself has no hook to wait for — no event.
      await this.#written(push, queued);
    }

    return ids;
  }

  /**
   * The sync connection ignores a delay: said once per app, connection, job name and label, in every environment. Never the
   * payload or the unique key. A key is added before its line is written and never removed, so a logger that throws, or
   * one that dispatches again, is asked once per key — and the dispatch stays as it was.
   */
  #warnDelayIgnored(
    connection: string,
    prepared: readonly { readonly record: { readonly job: string } }[],
    delay: number,
    options: object,
  ): void {
    for (const { record } of prepared) {
      try {
        const given = recordOptionsOf(options).label;
        const label = typeof given === 'string' ? given : undefined;
        const key = JSON.stringify([connection, record.job, label]);

        if (this.#warnedDelays.has(key)) continue;
        this.#warnedDelays.add(key);
        const what = label === undefined ? record.job : `${record.job} (${label})`;

        guardedLog(() =>
          this.#deps.logger
            .child({ dispatched: record.job })
            .warn(
              `The sync queue connection "${connection}" runs ${what} at its dispatch, or at the commit inside a transaction, and ignores its delay of ${delay}s. Queue it on a worker's connection (database or redis) to delay it.`,
            ),
        );
      } catch {
        // Reading the label must not fail a dispatch that works; a logger that throws or rejects is skipped by guardedLog.
      }
    }
  }

  /** The `sync` connection: each job (and the rest of its chain) runs now, in its own scope; an error reaches the caller. */
  async #runNow(
    prepared: readonly Prepared[],
    connection: string,
    queueOf: (entry: Prepared) => string,
    kept?: SyncUnique,
  ): Promise<void> {
    const runner = this.#deps.runner();

    for (const entry of prepared) {
      const queue = queueOf(entry);
      let next: string | undefined = entry.serialized;

      while (next !== undefined) {
        const ready = await runner.prepare(next);

        if (ready.kind !== 'ready') throw new QueueError(ready.reason);
        if (kept?.keeps) kept.ran = true;
        const { record } = ready;
        const run = await this.#runOnce(runner, ready, { connection, queue });

        if (run.outcome === 'failed') {
          keepValuesOut(ready, run.error);
          try {
            await this.#reportFailed(runner, ready, { connection, queue }, run.error);
          } finally {
            if (kept) kept.freed = true;
            await this.#releaseUnique(record, 'done');
          }

          throw run.error;
        }

        next = run.outcome === 'discarded' ? undefined : nextInChain(record, this.#deps.clock.now());
      }
    }
  }

  /** What a middleware or `job.once()` calls when the cache fails it after the work ran: a warning, never the job's outcome. */
  #bookkeeping(record: JobRecord, queue: string): (error: unknown) => void {
    return (error) =>
      guardedLog(() =>
        this.#deps.logger
          .child({ job: record.job, jobId: record.uuid, attempt: 1 })
          .warn(`Could not do the bookkeeping of ${record.job} in the cache: ${this.#redactor.text(messageOf(error))}`, {
            queue,
          }),
      );
  }

  /** Frees a unique job's lock; a cache that fails or does not answer within 2 seconds is logged — the lock then expires after `uniqueFor`, and the job keeps its outcome. */
  async #releaseUnique(record: JobRecord, moment: 'processing' | 'done'): Promise<void> {
    try {
      await releaseUnique(this.#cache, record, moment);
    } catch (error) {
      guardedLog(() =>
        this.#deps.logger
          .child({ job: record.job, jobId: record.uuid })
          .warn(
            `Could not free the unique lock of ${record.job} (it expires after ${record.unique?.for}s): ${this.#redactor.text(messageOf(error))}`,
          ),
      );
    }
  }

  /**
   * One attempt of a job on the `sync` connection, the only one it has: the events, the middleware and `handle()`. A failure is returned, not thrown — the caller
   * records it and calls {@link QueueManager.#reportFailed}. A release is a failure here: nothing could run the job again.
   */
  async #runOnce(
    runner: JobRunner,
    ready: Extract<RunnerPrepared, { kind: 'ready' }>,
    where: { readonly connection: string; readonly queue: string },
    reads: Pick<RunAttempt, 'readBatch' | 'readCancelled' | 'readChildren' | 'readChildResults' | 'addToBatch'> = {},
  ): Promise<
    | { readonly outcome: 'done' | 'discarded'; readonly result: ResultWrite | undefined }
    | { readonly outcome: 'failed'; readonly error: unknown }
  > {
    const { connection, queue } = where;
    const { record } = ready;
    const about = { connection, queue, job: record.job, jobId: record.uuid };

    await this.#emit(new JobProcessing({ ...about, attempt: 1 }));
    const started = performance.now();
    let attempted;

    try {
      attempted = await withTimeout(
        timeoutOf(ready.job),
        `${record.job} timed out after ${timeoutOf(ready.job)}s`,
        (signal) =>
          runner.run(ready, {
            ...reads,
            attempt: 1,
            queue,
            connection,
            signal,
            now: () => this.#deps.clock.now(),
            started: () => this.#releaseUnique(record, 'processing'),
            bookkeeping: this.#bookkeeping(record, queue),
          }),
        true,
      );
      const { requested } = attempted;

      if (requested?.kind === 'fail')
        throw isThrown(requested.reason, Error)
          ? requested.reason
          : new QueueError(`${record.job} failed: ${messageOf(requested.reason)}`);
      if (requested?.kind === 'release' && requested.reason === 'throttled') {
        throw new QueueError(
          `${record.job} is paused after too many errors (throttleExceptions()), but the sync connection runs a job only once, at dispatch — queue it on a worker's connection to have it wait until the errors stop.`,
        );
      }

      if (requested?.kind === 'release' && requested.reason === 'rate-limited') {
        throw new QueueError(
          `${record.job} is over its rate limit, but the sync connection runs a job only once, at dispatch — queue it on a worker's connection to have it wait for the limit.`,
        );
      }

      if (requested?.kind === 'release') {
        throw new QueueError(
          `${record.job} released itself, but the sync connection runs a job only once, at dispatch — queue it on a worker's connection to run it again later.`,
        );
      }

      // The result is checked as a worker would: a value it would refuse fails the job here too.
      if (attempted.resultError) throw attempted.resultError;
    } catch (error) {
      // The sync connection has one attempt: this is the job's final failure. Its unique lock is freed by the caller, after `failed()` and `JobFailed`.
      return { outcome: 'failed', error };
    }

    await this.#releaseUnique(record, 'done');
    const discarded = attempted.requested?.kind === 'discard';

    await this.#emit(new JobProcessed({ ...about, attempt: 1, ms: Math.round(performance.now() - started), discarded }));

    return {
      outcome: discarded ? 'discarded' : 'done',
      result: attempted.requested === undefined ? attempted.result : undefined,
    };
  }

  /** The end of a job that failed on the `sync` connection: its `failed()`, then `JobFailed`. */
  async #reportFailed(
    runner: JobRunner,
    ready: Extract<RunnerPrepared, { kind: 'ready' }>,
    where: { readonly connection: string; readonly queue: string },
    error: unknown,
    reads: CompositionReads = {},
  ): Promise<void> {
    const { connection, queue } = where;
    const { record } = ready;
    // An encrypted job's error is logged through `withoutValues()`; its limits: docs/queues.md#secrets-in-payloads.
    const encrypted = record.encrypted === true || isEncryptedJob(ready.job);

    await withTimeout(timeoutOf(ready.job), `failed() of ${record.job} timed out after ${timeoutOf(ready.job)}s`, (signal) =>
      runner.failed(
        ready,
        { ...reads, attempt: 1, queue, connection, signal, bookkeeping: this.#bookkeeping(record, queue) },
        error,
      ),
    ).catch((thrown: unknown) => {
      const shown = encrypted ? reducedFor(record.job, thrown) : thrown;

      guardedLog(() =>
        this.#deps.logger
          .child({ job: record.job, jobId: record.uuid, attempt: 1 })
          .error(`failed() of ${record.job} threw: ${this.#redactor.text(messageOf(shown))}`, { queue }),
      );
    });
    await this.#emit(
      new JobFailed({
        connection,
        queue,
        job: record.job,
        jobId: record.uuid,
        attempt: 1,
        error: errorOf(error),
      }),
      encrypted,
      error,
    );
  }

  /**
   * Runs a batch or flow on the `sync` connection once the transaction around it has committed (at once outside one), and resolves with the first batch as it ends.
   * A delay is ignored, said once like a sync job's.
   */
  async #composeNow(
    connection: string,
    delay: number,
    jobs: readonly string[],
    options: object,
    batches: readonly NewBatch[],
    pushes: readonly QueuedPush[],
    queued: () => Promise<unknown>,
  ): Promise<StoredBatch | undefined> {
    if (this.#detached()) {
      throw new QueueError(SYNC_DETACHED_COMPOSITION);
    }

    if (delay > 0) {
      // Where afterCommit() would throw for a finished transaction, so a refused dispatch says nothing.
      inTransaction();
      this.#warnDelayIgnored(
        connection,
        jobs.map((job) => ({ record: { job } })),
        delay,
        options,
      );
    }

    let ended: StoredBatch | undefined;

    // Outside a transaction it runs now, and no write it was started in can take it back.
    if (!inTransaction()) leaveWrites();
    // Held until the commit inside a transaction: a batch must never act on data that is rolled back.
    await afterCommit(async () => {
      await queued();
      ended = await this.#runComposed(batches, pushes, connection);
    });

    return ended;
  }

  /**
   * Runs a batch or flow to its end on a store of its own in this process, where a worker would run it on the connection's: the same gates, the same counting.
   * A member that fails is not thrown — `catch`, `finally` and the parent deal with it; the first failure of the outermost parent or a continuation is thrown once everything has run, a parent
   * that fails for a child's failure as a {@link FlowFailedError} that carries the child's error. Resolves with the first batch as it ends.
   */
  async #runComposed(
    batches: readonly NewBatch[],
    pushes: readonly QueuedPush[],
    connection: string,
  ): Promise<StoredBatch | undefined> {
    const runner = this.#deps.runner();
    // One process, one claim: nothing is claimed twice.
    // The app's clock may step back (`app.travel()` in a job): a job queued meanwhile must not be left "not yet due", so this store's time never goes back.
    let latest = this.#deps.clock.now();
    const clock: Clock = { now: () => (latest = Math.max(latest, this.#deps.clock.now())) };
    const driver = new MemoryQueueDriver({ clock, retryAfterSeconds: 2_147_483_647 });
    const store = (await driver.composition())!;

    await store.create(batches, pushes);
    const source: CompositionSource = {
      store: async () => store,
      // The store is always there on this run, so this text is never read.
      noStore: async () => 'the sync run keeps its own store.',
      connection,
      registry: runner.registry,
      cipher: runner.cipher,
      clock: this.#deps.clock,
      warn: (message) => guardedLog(() => this.#deps.logger.warn(message)),
      emit: (event) => this.#emit(event),
    };
    /** The errors of the jobs that failed, by id: what a flow's parent names as its cause. */
    const failures = new Map<string, unknown>();
    let first: { readonly error: unknown } | undefined;

    for (let reserved = await driver.reserveAny(); reserved !== undefined; reserved = await driver.reserveAny()) {
      const ready = await runner.prepare(reserved.payload);

      if (ready.kind !== 'ready') throw new QueueError(ready.reason);
      const { record } = ready;
      const where = { connection, queue: reserved.queue };
      const reads: CompositionReads & Pick<RunAttempt, 'addToBatch'> = {
        ...compositionReads(source),
        addToBatch: (id, jobs, inherit) => addToBatch(source, reserved.queue, id, jobs, inherit.priority),
      };
      const settle = (outcome: BatchSettlement['outcome']): Settlement | undefined =>
        record.batch === undefined
          ? undefined
          : { batch: { id: record.batch.id, member: record.batch.member, outcome, job: record.uuid } };
      // A member that fails ends for its batch in the same step and is logged, as a worker logs it; only the outermost parent of a flow or a continuation is the dispatch's to throw
      // (the parent of a nested flow is a member of the flow around it).
      const fail = async (error: unknown): Promise<void> => {
        failures.set(record.uuid, error);
        keepValuesOut(ready, error);
        const thrown = record.batch === undefined || record.follows !== undefined;

        if (thrown && first === undefined) first = { error };
        await driver.fail(reserved, settle('failed'));
        if (!thrown) {
          // Never the payload: a schema error quotes values, so only its fields are named.
          const safe = withoutValues(record.job, error);

          guardedLog(() =>
            this.#deps.logger
              .child({ job: record.job, jobId: record.uuid, attempt: 1 })
              .error(`Failed ${record.job}: ${this.#redactor.text(messageOf(safe))}`, { queue: reserved.queue }),
          );
        }

        // `failed()` gets no `addToBatch`: a failed job adds nothing, as on a worker.
        await this.#reportFailed(runner, ready, where, error, compositionReads(source));
      };
      const endUnrun = async (settlement: Settlement | undefined): Promise<void> => {
        await driver.ack(reserved, [], settlement);
        await this.#emit(new JobProcessed({ ...this.#about(where, record), attempt: 1, ms: 0, discarded: true }));
      };

      // The gates of the worker, on the same decisions.
      if (record.batch !== undefined) {
        const gate = batchGateOf(await readState(store, record.batch.id));

        if (gate !== 'run') {
          await endUnrun(gate === 'skip' ? settle('skipped') : undefined);
          continue;
        }
      }

      if (record.parentOf !== undefined) {
        const gate = flowGateOf(record.parentOf, record.job, await store.find(record.parentOf));

        // Only a flow that has ended queues its parent, so a flow that is gone or still waiting is a fault of this run: nothing runs on a guess.
        if (gate.action === 'gone' || gate.action === 'hold')
          throw new QueueError(
            `${record.job} is the parent of the flow ${record.parentOf}, which ${gate.action === 'gone' ? 'is gone' : 'has children that have not ended'}.`,
          );
        if (gate.action === 'fail') {
          const child = gate.ids.find((id) => failures.has(id));
          const error = new FlowFailedError(gate.message, gate.ids);

          if (child !== undefined) error.cause = failures.get(child);
          const shownCause = shownFor(error.cause);

          // The cause is an encrypted child's error, so a parent that is not encrypted shows it reduced too.
          if (shownCause !== undefined) {
            const replacement = new FlowFailedError(gate.message, gate.ids);

            replacement.cause = shownCause;
            showInstead(error, replacement);
          }

          await fail(error);
          continue;
        }
      }

      const run = await this.#runOnce(runner, ready, where, reads);

      if (run.outcome === 'failed') {
        await fail(run.error);
        continue;
      }

      const next = run.outcome === 'discarded' ? undefined : nextInChain(record, this.#deps.clock.now());
      const batch = settle('succeeded')?.batch;
      const settlement: Settlement | undefined =
        batch === undefined && run.result === undefined
          ? undefined
          : { ...(batch === undefined ? {} : { batch }), ...(run.result === undefined ? {} : { result: run.result }) };
      const pushed = next
        ? [
            {
              queue: reserved.queue,
              payload: next,
              delaySeconds: 0,
              ...(record.chain?.[0]?.priority ? { priority: record.chain[0].priority } : {}),
            },
          ]
        : [];

      await driver.ack(reserved, pushed, settlement);
    }

    // Fail closed: a run that ends with jobs left, or a batch that did not finish, never resolves as if it had.
    const left = (await Promise.all((await driver.queues()).map((name) => driver.size(name)))).reduce(
      (sum, count) => sum + count,
      0,
    );
    const unfinished = (
      await Promise.all(batches.map(async ({ id }) => ((await store.find(id))?.finishedAt === undefined ? id : undefined)))
    ).filter((id) => id !== undefined);

    if (left > 0 || unfinished.length > 0) {
      throw new QueueError(
        `The sync run ended before everything ran: ${left} job${left === 1 ? '' : 's'} left${unfinished.length > 0 ? `, and ${unfinished.length === 1 ? 'the batch' : 'the batches'} ${unfinished.join(', ')} did not finish` : ''}.`,
        first === undefined ? undefined : { cause: first.error },
      );
    }

    if (first !== undefined) throw first.error;

    return store.find(batches[0]!.id);
  }

  #about(where: { readonly connection: string; readonly queue: string }, record: JobRecord) {
    return { ...where, job: record.job, jobId: record.uuid };
  }

  #cache = async () => {
    if (!this.#deps.cache)
      throw new QueueError("Unique jobs need the app's cache (@marmeon/cache) — this queue was built without one.");

    return this.#deps.cache();
  };

  /** `encrypted`: the event carries the error of an encrypted job, which a listener may throw on. */
  async #emit(event: JobQueued | JobProcessing | JobProcessed | JobFailed, encrypted = false, thrown?: unknown): Promise<void> {
    if (!this.#deps.events) return;
    // A flow's parent carries its child's error, which may be an encrypted job's though the parent is not.
    if (event instanceof JobFailed && (encrypted || isThrown(event.error, FlowFailedError)))
      showReducedEvent(event, thrown, encrypted);
    try {
      await this.#deps.events(event);
    } catch (error) {
      // A sync run is the job itself, with its attempt; a `JobQueued` names a job that is not running.
      const bindings =
        event instanceof JobQueued
          ? { dispatched: event.job, dispatchedId: event.jobId }
          : { job: event.job, jobId: event.jobId, attempt: event.attempt };

      const shown = encrypted && event instanceof JobFailed ? reducedFor(event.job, error) : (shownFor(error) ?? error);

      guardedLog(() =>
        this.#deps.logger
          .child(bindings)
          .warn(`A listener of ${event.constructor.name} failed: ${this.#redactor.text(messageOf(shown))}`),
      );
    }
  }

  #connection(name: string): QueueConnectionOptions {
    const options = this.#deps.connection(name);

    if (!options)
      throw new QueueError(
        `The queue connection "${name}" is not configured. Known: ${this.#deps.connectionNames().join(', ')}.`,
      );

    return options;
  }
}

/**
 * For an encrypted job that fails on `sync`: what the framework shows of the error from here on, in the dispatch's entry and in the
 * request, task or command that lets it through. The caller gets the error itself.
 */
function keepValuesOut({ record, job }: Extract<RunnerPrepared, { kind: 'ready' }>, error: unknown): void {
  // An error already reduced keeps the name of the job that threw it.
  if (!(record.encrypted === true || isEncryptedJob(job)) || shownFor(error) !== undefined) return;
  const reduced = withoutValues(record.job, error);

  if (reduced !== error) showInstead(error as object, reduced as object);
}

/** A dispatch's entry is about the dispatched job: its reduced error, also inside a plain job, else what the job around it shows. */
function shownOfDispatch(error: unknown): unknown {
  return shownFor(error) ?? currentJob()?.shown?.(error) ?? error;
}

/**
 * Runs `fn` with a signal that aborts with a `JobTimeoutError` after `seconds`; the timer ends with the call. Nothing
 * is raced: a job that ignores the signal is waited for. With `wrap`, an error thrown after the abort carries the timeout.
 */
async function withTimeout<T>(
  seconds: number,
  message: string,
  fn: (signal: AbortSignal) => Promise<T>,
  wrap = false,
): Promise<T> {
  const abort = new AbortController();
  const timer = longTimeout(() => abort.abort(new JobTimeoutError(message)), seconds * 1000);

  try {
    return await fn(abort.signal);
  } catch (error) {
    if (wrap && abort.signal.aborted && abort.signal.reason instanceof JobTimeoutError && !isThrown(error, JobTimeoutError)) {
      throw new JobTimeoutError(abort.signal.reason.message, { cause: error });
    }

    throw error;
  } finally {
    timer.clear();
  }
}

/** A chain checked and ready to queue: its first job's record carries the rest. */
export async function prepareChain(
  deps: Parameters<typeof prepareRecord>[0],
  jobs: readonly PendingJob[],
  traceparent?: string,
  priority?: number,
): Promise<{ first: Prepared; ids: string[] }> {
  if (jobs.length === 0) throw new QueueError('chain() needs at least one job.');
  const links = await Promise.all(
    jobs.map(([job, payload]) => prepareRecord(deps, job, payload, { ...(traceparent ? { traceparent } : {}), priority })),
  );
  const [head, ...rest] = links.map(({ record }) => record);
  const record: JobRecord = rest.length > 0 ? { ...head!, chain: rest } : head!;

  return { first: { record, serialized: JSON.stringify(record) }, ids: links.map(({ record }) => record.uuid) };
}

/** Checks a job and its payload and builds what the queue stores (encrypted with `static encrypted`). */
export async function prepareRecord(
  deps: { readonly registry: JobRegistry; readonly cipher: () => Promise<PayloadCipher>; readonly clock: Clock },
  job: JobClass,
  payload: unknown,
  extra: RecordOptions & {
    readonly unique?: UniqueRecord;
    readonly traceparent?: string;
    readonly priority?: number;
    /** The record version (default 1); version 2 for a record that carries `batch`, `follows` or `parentOf`. */
    readonly version?: typeof RECORD_VERSION | typeof COMPOSED_RECORD_VERSION;
    /** The job's id, when the caller needs it before the record exists (a member names itself in its `batch`). */
    readonly uuid?: string;
    readonly batch?: JobRecord['batch'];
    readonly follows?: string;
    readonly parentOf?: string;
  } = {},
): Promise<{ record: JobRecord; serialized: string }> {
  const version = extra.version ?? RECORD_VERSION;

  if (extra.batch !== undefined || extra.follows !== undefined || extra.parentOf !== undefined) {
    if (version !== COMPOSED_RECORD_VERSION)
      throw new QueueError(
        `A record of a batch or a flow is written as version ${COMPOSED_RECORD_VERSION}, not ${version}: a worker that reads version 1 would run it outside its batch.`,
      );
    const checked = checkComposition(extra);

    if (!checked.ok) throw new QueueError(checked.reason);
  }

  if (typeof job !== 'function' || typeof job.job !== 'string')
    throw new QueueError(`Only job classes can be dispatched (a class with static job and static schema), not ${String(job)}.`);
  if (!deps.registry.has(job)) {
    const other = deps.registry.get(job.job);

    throw new QueueError(
      other
        ? `${job.name} is named "${job.job}", but that name belongs to ${providerSourceOf(deps.registry, other) === undefined ? other.name : nameOf(other)} in this app's jobs.`
        : `${job.name} (${job.job}) is not registered — a worker could not run it. Add it to its module: defineModule({ jobs: [${job.name}] }).`,
    );
  }

  // What a worker will see: the JSON of the payload — checked now, so a Date or a class instance fails here, not there.
  const sent = toJsonText(job, payload);
  const json: unknown = JSON.parse(sent);

  await validatePayload(job, json, 'dispatch');
  const kept = await storedPayloadOf(job, sent, json);
  const priority = priorityOf(extra.priority);
  const uuid = extra.uuid ?? crypto.randomUUID();

  // A record of version 2 binds its payload to this id, and a reader refuses one that is no lowercase UUID.
  if (version === COMPOSED_RECORD_VERSION && !isQueueId(uuid))
    throw new QueueError('The id of a record of a batch or a flow is a lowercase UUID.');
  // Where it comes from: the request's id always — in a job, the request that job came from —, the trace context
  // when a tracer gave one at dispatch.
  const requestId = currentRequest()?.requestId ?? currentJob()?.requestId;
  // Queued by a reporter, or by a job that a reporter queued: its failure is never reported (see JobRecord.fromReporter).
  const fromReporter = startedByReporter() || currentJob()?.fromReporter === true;
  let data: unknown = kept;

  if (isEncryptedJob(job)) {
    const cipher = await deps.cipher();

    try {
      data = await cipher.encrypt(JSON.stringify(kept), cipherContext(job.job, version, uuid));
    } catch (error) {
      // The text only: the error's own properties (an HTTP client's request body) can carry the plaintext into the caller's failed job.
      throw new QueueError(`The payload of ${job.job} could not be encrypted: ${messageOf(error)}`);
    }
  }

  const record: JobRecord = {
    v: version,
    uuid,
    job: job.job,
    data,
    ...(isEncryptedJob(job) ? { encrypted: true as const } : {}),
    tries: extra.tries ?? triesOf(job),
    backoff: extra.backoff ? [...extra.backoff] : backoffOf(job),
    dispatchedAt: deps.clock.now(),
    ...(priority === 0 ? {} : { priority }),
    ...(extra.unique ? { unique: extra.unique } : {}),
    ...(extra.batch ? { batch: extra.batch } : {}),
    ...(extra.follows === undefined ? {} : { follows: extra.follows }),
    ...(extra.parentOf === undefined ? {} : { parentOf: extra.parentOf }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(extra.traceparent === undefined ? {} : { traceparent: extra.traceparent }),
    ...(fromReporter ? { fromReporter: true as const } : {}),
  };

  return { record, serialized: JSON.stringify(record) };
}
