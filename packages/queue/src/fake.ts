import { AssertionError } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import {
  afterCommit,
  afterRollback,
  Application,
  Clock,
  ErrorReports,
  inTransaction,
  Logger,
  Redactor,
  type Container,
  type Duration,
  type QueuedListenerClass,
} from '@marmeon/core';
import { channels, type QueueDispatchMessage } from '@marmeon/core/diagnostics';
import { followsTransaction, messageBase, trace } from '@marmeon/core/internal';
import type { Transaction } from '@marmeon/database';
import { isCompositionId } from './composition.ts';
import { QueueConfig } from './config.ts';
import { QueueConnections } from './connections.ts';
import type { FailedJob, JobRecord } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import {
  checkBatch,
  checkFlowTree,
  continuationsOf,
  jobsOfFlow,
  jobsOfTree,
  makeFlowNode,
  prepareBatch,
  prepareFlow,
  queuedIdsOf,
  queuedJobsOfFlow,
  toBatch,
  type FlowTree,
} from './batches.ts';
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
  PendingJob,
  UniqueDispatchOptions,
} from './job.ts';
import { CallQueuedListener, QueuedListeners } from './listeners.ts';
import { refuseDelayedExpiry, storedUnique, uniqueLock, uniqueRecord, type UniqueDispatch } from './locks.ts';
import {
  assertPriority,
  CANCEL_IN_TRANSACTION,
  checkCancelOptions,
  prepareChain,
  prepareRecord,
  recordOptionsOf,
  noTransactionWrite,
  routeOf,
  SYNC_DETACHED_COMPOSITION,
  SYNC_DETACHED_JOB,
  UNIQUE_DETACHED,
  USING_NEEDS_TRANSACTION,
  withSharedConnection,
  withStatics,
  type PendingJobs,
  type Queue,
} from './queue.ts';
import { QueueError, JobRegistry, nameOf } from './registry.ts';
import { fetchResult, pollResult, waitSeconds, type JobResultOptions } from './results.ts';
import { delaySeconds, isEncryptedJob, JobRunner, priorityOf } from './runner.ts';
import { Worker, type WorkOptions, type WorkResult } from './worker.ts';

/** The unique lock a recorded dispatch carried. */
export interface DispatchedUnique {
  /** The key as dispatched (`unique: 'stats:7'`). */
  readonly key: string;
  /** Seconds the lock holds at most. */
  readonly forSeconds: number;
  /** `processing`: freed right before the job's `handle()` runs; `done`: when it leaves the queue; `expiry`: never, it holds for `forSeconds`. */
  readonly until: 'processing' | 'done' | 'expiry';
}

/** A job the fake recorded: its class, the payload as dispatched, where it was to go. */
export interface DispatchedJob<J extends JobClass = JobClass> {
  readonly job: J;
  readonly payload: JobInput<J>;
  /** The job's id. */
  readonly id: string;
  /** The queue the dispatch named, else its class's `static queue` (a chain's: its first job's); `undefined` when neither names one. */
  readonly queue: string | undefined;
  /** The connection the dispatch named, else its class's `static connection` (a `bulk()` or chain's: the one all its jobs share); `undefined` when none names one. */
  readonly connection: string | undefined;
  /** Seconds before it may run. */
  readonly delaySeconds: number;
  /** The priority it was dispatched with (lower runs first); 0 when none. */
  readonly priority: number;
  /**
   * Dispatched inside a transaction — `connections.transaction()`, or `queue.using(trx)` (also of that transaction): recorded
   * with its commit. Only a transaction the app began itself (Kysely's `db.transaction()`) records at once, whatever its end.
   */
  readonly inTransaction: boolean;
  /** The unique key it was dispatched with (`{ unique: 'stats:7' }`), with how long and until when its lock holds. */
  readonly unique: DispatchedUnique | undefined;
  /** The jobs chained after it (`queue.chain([...])`), in order — empty for a job dispatched alone. */
  readonly chain: readonly { readonly job: JobClass; readonly payload: unknown; readonly id: string }[];
}

/** Which dispatches an assertion means: a part of the payload (`{ userId: 7 }`), or a test of the whole dispatch. */
export type DispatchMatch<J extends JobClass> =
  | Partial<JobInput<J>>
  | ((payload: JobInput<J>, dispatched: DispatchedJob<J>) => boolean);

/** Which dispatches an assertion narrows to besides the payload; see `docs/fakes.md#queue`. */
export interface DispatchFilter {
  /** The queue the fake stored the job under: the dispatch's, else its class's `static queue`, else the queue configured for its connection (`QUEUE_DATABASE_QUEUE`, `QUEUE_REDIS_QUEUE`; `default` for `sync` and for a provider's connection). */
  readonly queue?: string;
  /** The connection the job went to: the dispatch's, else its class's `static connection` (for a `bulk()` or chain, the one all its jobs share), else the configured default connection. A name that is no configured connection throws a `QueueSetupError`. */
  readonly connection?: string;
  /** The delay, seconds or a duration, compared as seconds; an invalid one throws what a dispatch with it throws: a `QueueError` when out of range, a `TypeError` for NaN or a value that is no number. */
  readonly delay?: Duration;
}

/** One job of an expected chain: its class, or its class and a part of its payload. */
export type ChainMatch = JobClass | readonly [job: JobClass, payload: Record<string, unknown>];

/** A batch the fake recorded: its jobs as dispatched, its options and where it was to go. See `docs/fakes.md#queue`. */
export interface DispatchedBatchRecord {
  /** The batch's id — what `queue.findBatch()` takes. */
  readonly id: string;
  readonly name: string | undefined;
  /** The jobs of the batch, in the order given. They are not listed in `dispatched()`. */
  readonly jobs: readonly DispatchedJob[];
  readonly allowFailures: boolean;
  /** The `then` job, or `undefined` when none was given. */
  readonly then: DispatchedJob | undefined;
  /** The `catch` job, or `undefined` when none was given. */
  readonly catch: DispatchedJob | undefined;
  /** The `finally` job, or `undefined` when none was given. */
  readonly finally: DispatchedJob | undefined;
  /** The connection the batch went to. */
  readonly connection: string;
  /** The queue of the batch: its `queue` option, else the queue of its connection. A job class's `static queue` shows on the job. */
  readonly queue: string;
}

/** A flow the fake recorded: its parent and children as dispatched, and the flows nested in it. See `docs/fakes.md#queue`. */
export interface DispatchedFlowRecord {
  /** The flow's id — what `queue.findBatch()` takes. */
  readonly id: string;
  readonly name: string | undefined;
  /** The parent job. It is not listed in `dispatched()`. */
  readonly parent: DispatchedJob;
  /** The children given as jobs, in the order given; the parent of a nested flow is not among them but of `flows`. */
  readonly children: readonly DispatchedJob[];
  /** The flows nested in this one, in the order of the `flows` option. */
  readonly flows: readonly DispatchedFlowRecord[];
  readonly onChildFailure: 'fail' | 'continue';
  /** The connection the flow went to. */
  readonly connection: string;
  /** The queue of the flow: its `queue` option, else the queue of its connection. A job class's `static queue` shows on the job. */
  readonly queue: string;
}

const FAKE_CONNECTION = 'fake';

const dispatches = channels.tracing('queue.dispatch');

/**
 * Records jobs instead of queuing them — `@marmeon/testing` puts it in place of the `Queue` (`app.queue`), like
 * `MailFake`. Payloads are still checked against the job's schema (a bad dispatch fails the test), and the jobs wait in
 * memory: `app.queue.work()` runs them for real in the test — through the container (injection, a scope per attempt),
 * with retries, backoff (move the time with `app.travel`), failed jobs, chains, middleware and job events.
 *
 * **Unique jobs** take their lock exactly like the real queue — in the app's cache (in tests usually the memory store,
 * following `app.travel`): a second dispatch with the key is not recorded (`dispatch()` resolves undefined) until
 * `work()` ran the first (or `uniqueFor` passed; with `uniqueUntil: 'expiry'` only `uniqueFor` frees it), and a rollback around the dispatch frees the key again.
 */
export class QueueFake implements Queue {
  readonly #container: Container;
  readonly #dispatched: DispatchedJob[] = [];
  readonly #batches: DispatchedBatch[] = [];
  readonly #flows: DispatchedFlow[] = [];
  readonly #batchRecords: DispatchedBatchRecord[] = [];
  readonly #flowRecords: DispatchedFlowRecord[] = [];
  /** The connection each batch was dispatched on, by id: a job added to it may name only that one. */
  readonly #batchConnections = new Map<string, string>();
  #driver: MemoryQueueDriver | undefined;
  readonly #failed = new MemoryFailedJobStore();
  readonly #inTransaction: boolean;
  readonly #root: QueueFake | undefined;
  /** The transaction of `using(trx)`. */
  readonly #transaction: Transaction<any> | undefined;

  /** @internal Built by the container. */
  constructor(container: Container, root?: QueueFake, transaction?: Transaction<any>) {
    this.#container = container;
    this.#root = root;
    this.#transaction = transaction;
    this.#inTransaction = root !== undefined;
  }

  // --- Queue ---------------------------------------------------------------

  async dispatch<J extends JobClass, const O extends DispatchOptions | UniqueDispatchOptions = DispatchOptions>(
    job: J & CheckJob<J>,
    payload: JobInput<J>,
    options?: O,
  ): Promise<DispatchResult<O>> {
    const given = withStatics(job, options ?? {});
    const [id] = await this.#traced(
      'dispatch',
      [[job, payload]],
      given,
      (traceparent) => this.#record([[job, payload]], given, traceparent),
      (ids) => ids.filter((id) => id !== undefined),
    );

    return id as DispatchResult<O>;
  }

  bulk<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options: BatchOptions = {}): Promise<string[]> {
    if ((options as { unique?: unknown }).unique !== undefined)
      throw new QueueError('bulk() queues no unique jobs — dispatch them one by one.');
    const list = jobs as unknown as readonly PendingJob[];

    return this.#traced(
      'bulk',
      list,
      options as DispatchOptions,
      async (traceparent) =>
        this.#record(
          list,
          withSharedConnection('bulk', list, options as DispatchOptions, this.#defaultConnection()),
          traceparent,
        ) as Promise<string[]>,
      (ids) => ids,
    );
  }

  async chain<const J extends readonly JobClass[]>(jobs: PendingJobs<J>, options: BatchOptions = {}): Promise<string[]> {
    if ((options as { unique?: unknown }).unique !== undefined)
      throw new QueueError('chain() takes no unique key — a chain is queued as it is.');
    const list = jobs as unknown as readonly PendingJob[];

    return this.#traced(
      'chain',
      list,
      options as DispatchOptions,
      async (traceparent) => {
        // The links run on the queue of the first, unless the dispatch names one.
        const shared = withStatics(
          list[0]?.[0],
          withSharedConnection('chain', list, options as DispatchOptions, this.#defaultConnection()),
        );

        this.#acceptsConnection(shared);
        await this.#acceptsPriority(shared);
        const { first, ids } = await prepareChain(this.#deps(), list, traceparent, shared.priority);

        await this.#store(
          [
            {
              job: list[0]![0],
              payload: list[0]![1],
              prepared: first,
              chain: list.slice(1).map(([job, payload], index) => ({ job, payload, id: ids[index + 1]! })),
            },
          ],
          shared,
        );

        return ids;
      },
      (ids) => ids,
    );
  }

  /**
   * Like the real queue, a dispatch is traced on `queue.dispatch` while something listens — so a tracer's
   * `traceparent` reaches the recorded job, and `work()` runs it in the trace of the request that dispatched it.
   */
  #traced<T>(
    kind: QueueDispatchMessage['kind'],
    pending: readonly (readonly [JobClass, unknown])[],
    options: DispatchOptions | UniqueDispatchOptions,
    run: (traceparent?: string) => Promise<T>,
    ids: (result: T) => (string | undefined)[],
    batchId?: (result: T) => string,
    queuedAtOnce?: number,
  ): Promise<T> {
    const container = this.#owner.#container;

    if (!dispatches.hasSubscribers || !container.has(Application)) return run();
    const route = routeOf(
      kind,
      pending as readonly PendingJob[],
      options,
      {
        connection: FAKE_CONNECTION,
        shared: this.#defaultConnection(),
        queue: (name) => this.#defaultQueue(name === FAKE_CONNECTION ? undefined : name),
      },
      queuedAtOnce,
    );
    const message: QueueDispatchMessage = {
      ...messageBase(container.make(Application)),
      kind,
      jobs: pending.map(([job]) => (typeof job === 'function' && typeof job.job === 'string' ? job.job : String(job))),
      payloads: pending.map(([, payload]) => payload),
      encrypted: pending.map(([job]) => isEncryptedJob(job)),
      connection: route.connection,
      queue: route.queue,
      delaySeconds: 0,
      ...(options.unique === undefined ? {} : { unique: String(options.unique) }),
      jobIds: [],
    };

    try {
      (message as { delaySeconds: number }).delaySeconds = delaySeconds(options.delay);
    } catch {
      // An invalid delay fails the dispatch itself, with its message.
    }

    return trace(
      dispatches,
      message,
      () => run(message.traceparent),
      (ended, result) => {
        ended.jobIds = ids(result).filter((id): id is string => id !== undefined);
        if (batchId !== undefined) ended.batchId = batchId(result);
      },
    );
  }

  using(transaction: Transaction<any>): Queue {
    if (typeof (transaction as { selectFrom?: unknown } | null)?.selectFrom !== 'function')
      throw new QueueError(USING_NEEDS_TRANSACTION);

    return new QueueFake(this.#container, this.#owner, transaction);
  }

  async size(queue?: string, options: { readonly connection?: string } = {}): Promise<number> {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError(
        `size(${JSON.stringify(queue)}, ${JSON.stringify(options)}) takes the connection in an options object — size(queue, { connection: ${JSON.stringify(options)} }).`,
      );
    }

    // Like the real queue, a connection must be configured and take `using(trx)`. The fake counts what it recorded, `sync` included.
    const connections = this.#owner.#container.make(QueueConnections);
    const name = options.connection ?? connections.default;

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    this.#acceptsTransactionWrite(name);

    return this.#owner.#memory().size(queue ?? this.#defaultQueue(options.connection));
  }

  /**
   * The result of a job `work()` ran — the same read as the real queue's, from the fake's memory, whatever connection the dispatch named
   * (a `sync` connection included). See `docs/fakes.md#queue`.
   */
  async result<J extends JobClass>(
    job: J & CheckResult<J>,
    id: string,
    options: JobResultOptions = {},
  ): Promise<JobResult<J> | undefined> {
    if (typeof job !== 'function' || job.result === undefined)
      throw new QueueError(
        `${nameOf(job as object)} keeps no result: add static result (a Standard Schema of what handle() returns) to its class.`,
      );
    const owner = this.#owner;
    const connections = owner.#container.make(QueueConnections);
    // Like the real queue, the connection must be configured; the fake reads its memory for any of them, `sync` included.
    const name = options.connection ?? job.connection ?? connections.default;

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    const seconds = waitSeconds(options.wait);

    if (!isCompositionId(id)) return undefined;
    const store = (await owner.#memory().composition())!;
    const logger = owner.#container.make(Logger);
    const deps = {
      cipher: () => connections.cipher(),
      warn: (message: string) => logger.child({ channel: 'queue', job: job.job }).warn(message),
    };
    // Inside the look, as the real queue asks its driver there: a wait that is aborted already never asks.
    const found = await pollResult(
      async () => {
        this.#acceptsTransactionWrite(name);

        return fetchResult(store, job, id, deps);
      },
      seconds,
      options.signal,
    );

    return found?.value as JobResult<J> | undefined;
  }

  /**
   * Queues the batch into the fake's memory for any configured connection, `sync` included, checked as the real queue checks it; `work()` runs it and counts it with the real rules. See `docs/fakes.md#queue`.
   * Inside a transaction it exists once the transaction commits.
   */
  async batch<
    const J extends readonly JobClass[],
    T extends JobClass = never,
    C extends JobClass = never,
    F extends JobClass = never,
  >(jobs: PendingJobs<J>, options: BatchDispatchOptions<T, C, F> = {}): Promise<DispatchedBatch> {
    const pending = checkBatch(jobs, options);
    const following = continuationsOf(options).map(({ pending: entry }) => entry);

    return this.#traced(
      'batch',
      [...pending, ...following],
      options as DispatchOptions,
      (traceparent) => this.#batch(pending, following, options, traceparent),
      (batch) => [...batch.jobIds],
      (batch) => batch.id,
      pending.length,
    );
  }

  async #batch(
    pending: readonly PendingJob[],
    following: readonly PendingJob[],
    options: BatchDispatchOptions<any, any, any>,
    traceparent?: string,
  ): Promise<DispatchedBatch> {
    const shared = withSharedConnection(
      'batch',
      [...pending, ...following],
      options as DispatchOptions,
      this.#defaultConnection(),
    );

    // Before the general check, whose message speaks of a single job.
    this.#acceptsSyncComposition(shared.connection ?? this.#defaultConnection());
    this.#acceptsConnection(shared);
    const name = shared.connection ?? this.#defaultConnection();

    await this.#acceptsPriority(shared);
    const owner = this.#owner;
    const store = (await owner.#memory().composition())!;
    const { batch, pushes, ids } = await prepareBatch(
      this.#deps(),
      pending,
      options,
      { queue: this.#defaultQueue(name) },
      traceparent,
    );
    const ambient = !this.#inTransaction && inTransaction();
    const dispatched: DispatchedBatch = {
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
        createdAt: this.#container.make(Clock).now(),
      }),
      jobIds: ids,
    };
    const delay = delaySeconds(options.delay);
    const priority = priorityOf(options.priority);
    const asJob = (
      job: JobClass,
      payload: unknown,
      id: string,
      queue: string | undefined,
      delaySeconds: number,
    ): DispatchedJob => ({
      job,
      payload,
      id,
      queue,
      connection: shared.connection,
      delaySeconds,
      priority,
      inTransaction: this.#inTransaction || ambient,
      unique: undefined,
      chain: [],
    });
    const followed = (key: 'then' | 'catch' | 'finally'): DispatchedJob | undefined => {
      const stored = batch[key];
      const entry = options[key] as readonly [JobClass, unknown] | undefined;

      return stored === undefined || entry === undefined
        ? undefined
        : asJob(entry[0], entry[1], (JSON.parse(stored.payload) as { uuid: string }).uuid, entry[0].queue ?? shared.queue, 0);
    };
    const described: DispatchedBatchRecord = {
      id: batch.id,
      name: batch.name,
      jobs: pending.map(([job, payload], index) => asJob(job, payload, ids[index]!, shared.queue ?? job.queue, delay)),
      allowFailures: batch.allowFailures,
      // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded, as in the batch options
      then: followed('then'),
      catch: followed('catch'),
      finally: followed('finally'),
      connection: name,
      queue: shared.queue ?? this.#defaultQueue(name),
    };
    const record = async () => {
      await store.create([batch], pushes);
      owner.#batches.push(dispatched);
      owner.#batchRecords.push(described);
      owner.#batchConnections.set(dispatched.id, name);
    };

    // Like `#store`: a batch dispatched inside a transaction exists once it commits, never after a rollback.
    await this.#whenCommitted(record);

    return dispatched;
  }

  /**
   * Queues the flow into the fake's memory for any configured connection, `sync` included, checked as the real queue checks it; `work()` runs the children and then the parent with the real rules. See `docs/fakes.md#queue`.
   * Inside a transaction it exists once the transaction commits.
   */
  async flow<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options: FlowOptions = {},
  ): Promise<DispatchedFlow> {
    const tree = checkFlowTree([parent, payload] as unknown as PendingJob, children, options);

    return this.#traced(
      'flow',
      jobsOfFlow(tree),
      options as DispatchOptions,
      (traceparent) => this.#flow(tree, options, traceparent),
      (flow) => queuedIdsOf(flow),
      (flow) => flow.id,
      queuedJobsOfFlow(tree).length,
    );
  }

  async #flow(tree: FlowTree, options: FlowOptions, traceparent?: string): Promise<DispatchedFlow> {
    const shared = withSharedConnection('flow', jobsOfTree(tree), options as DispatchOptions, this.#defaultConnection());

    // Before the general check, whose message speaks of a single job.
    this.#acceptsSyncComposition(shared.connection ?? this.#defaultConnection());
    this.#acceptsConnection(shared);
    const name = shared.connection ?? this.#defaultConnection();

    await this.#acceptsPriority(shared);
    const owner = this.#owner;
    const store = (await owner.#memory().composition())!;
    const { batches, pushes, dispatched } = await prepareFlow(
      this.#deps(),
      tree,
      { queue: this.#defaultQueue(name) },
      traceparent,
    );
    const ambient = !this.#inTransaction && inTransaction();
    const delay = delaySeconds(options.delay);
    const priority = priorityOf(options.priority);
    const asJob = (
      job: JobClass,
      payload: unknown,
      id: string,
      queue: string | undefined,
      delaySeconds: number,
    ): DispatchedJob => ({
      job,
      payload,
      id,
      queue,
      connection: shared.connection,
      delaySeconds,
      priority,
      inTransaction: this.#inTransaction || ambient,
      unique: undefined,
      chain: [],
    });
    const describe = (node: FlowTree, sent: DispatchedFlow): DispatchedFlowRecord => ({
      id: sent.id,
      name: node.options.name,
      parent: asJob(node.parent[0], node.parent[1], sent.jobId, node.parent[0].queue ?? shared.queue, 0),
      children: node.children.map(([job, payload], index) =>
        asJob(job, payload, sent.childIds[index]!, shared.queue ?? job.queue, delay),
      ),
      flows: node.flows.map((inner, index) => describe(inner, sent.flows[index]!)),
      onChildFailure: node.options.onChildFailure ?? 'fail',
      connection: name,
      queue: shared.queue ?? this.#defaultQueue(name),
    });
    const described = describe(tree, dispatched);
    const record = async () => {
      await store.create(batches, pushes);
      owner.#flows.push(dispatched);
      owner.#flowRecords.push(described);
      owner.#batchConnections.set(dispatched.id, name);
    };

    // Like `batch()`: a flow dispatched inside a transaction exists once it commits, never after a rollback.
    await this.#whenCommitted(record);

    return dispatched;
  }

  /** Makes the node of a nested flow, like the real queue. See `docs/queues.md#nested-flows`. */
  flowNode<P extends JobClass, const C extends readonly JobClass[]>(
    parent: P & CheckJob<P>,
    payload: JobInput<P>,
    children: PendingJobs<C>,
    options?: FlowNodeOptions,
  ): FlowNode {
    return makeFlowNode(parent, payload, children, options);
  }

  /** The batch `id` that `work()` has been counting, or `undefined` (also for an id that is no lowercase UUID). It reads the fake's memory for any configured connection but `sync`, which keeps none. See `docs/fakes.md#queue`. */
  async findBatch(id: string, options: { readonly connection?: string } = {}): Promise<Batch | undefined> {
    const connections = this.#owner.#container.make(QueueConnections);
    const name = options.connection ?? connections.default;

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    if (this.#configured(name)?.driver === 'sync' || !isCompositionId(id)) return undefined;
    this.#acceptsTransactionWrite(name);
    const found = await (await this.#owner.#memory().composition())!.find(id);

    return found === undefined ? undefined : toBatch(found);
  }

  /** Cancels the batch `id` in the fake's memory with the real rules: `false` for an id that is no lowercase UUID, a batch that is unknown, finished or cancelled already, and the `sync` connection. See `docs/fakes.md#queue`. */
  async cancelBatch(id: string, options: { readonly connection?: string } = {}): Promise<boolean> {
    checkCancelOptions(id, options);
    const connections = this.#owner.#container.make(QueueConnections);
    const name = options.connection ?? connections.default;

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    if (this.#configured(name)?.driver === 'sync' || !isCompositionId(id)) return false;
    if (this.#transaction !== undefined || inTransaction()) throw new QueueError(CANCEL_IN_TRANSACTION);

    return (await this.#owner.#memory().composition())!.cancel(id);
  }

  /** @internal The batches dispatched, oldest first. */
  dispatchedBatches(): readonly DispatchedBatch[] {
    return [...this.#owner.#batches];
  }

  /** @internal The flows dispatched, oldest first. */
  dispatchedFlows(): readonly DispatchedFlow[] {
    return [...this.#owner.#flows];
  }

  // --- Inspection and assertions -------------------------------------------

  /** The batches dispatched, oldest first, with their jobs as dispatched. Their jobs are not in `dispatched()`. See `docs/fakes.md#queue`. */
  batches(): readonly DispatchedBatchRecord[] {
    return [...this.#owner.#batchRecords];
  }

  /** The flows dispatched, oldest first, with their parent and children as dispatched; a flow nested in another is in `flows` of the outer one. See `docs/fakes.md#queue`. */
  flows(): readonly DispatchedFlowRecord[] {
    return [...this.#owner.#flowRecords];
  }

  /** The dispatches of a job class (optionally only the matching ones), oldest first. */
  dispatched<J extends JobClass>(job: J, match?: DispatchMatch<J>): DispatchedJob<J>[] {
    return this.#owner.#dispatched.filter(
      (entry): entry is DispatchedJob<J> => entry.job === job && matches(entry as DispatchedJob<J>, match),
    );
  }

  /**
   * At least one dispatch of `job` (matching the payload part, if given). `{ unique }`: dispatched with that unique key —
   * `assertDispatched(RebuildStatsJob, { userId: 7 }, { unique: 'stats:7' })`. `{ queue, connection, delay }` narrow it further:
   * `assertDispatched(WelcomeJob, undefined, { queue: 'mail', delay: { minutes: 5 } })`.
   */
  assertDispatched<J extends JobClass>(
    job: J,
    match?: DispatchMatch<J>,
    options: DispatchFilter & { readonly unique?: string } = {},
  ): this {
    const found = this.#filtered(this.dispatched(job, match), options, ['unique']).filter(
      (entry) => options.unique === undefined || entry.unique?.key === options.unique,
    );

    if (found.length === 0) {
      const what = [
        match ? 'matching the given payload' : '',
        options.unique === undefined ? '' : `with the unique key "${options.unique}"`,
        this.#describeFilter(options),
      ]
        .filter(Boolean)
        .join(' and ');
      const keys =
        options.unique === undefined
          ? ''
          : ` (unique keys dispatched: ${
              this.dispatched(job)
                .map((entry) => entry.unique?.key ?? 'none')
                .join(', ') || 'none'
            })`;

      throw new AssertionError({
        message: `Expected ${job.name} (${job.job}) to be dispatched${what ? ` ${what}` : ''}${keys}.${this.#describeActual(this.dispatched(job, match), options)} Dispatched: ${this.#summary()}.`,
      });
    }

    return this;
  }

  /**
   * A chain of exactly these jobs, in this order (`queue.chain([...])`) — each a class, or a class and a part of its
   * payload: `assertChained([[ImportProfileJob, { id: 1 }], RebuildStatsJob])`.
   */
  assertChained(expected: readonly ChainMatch[]): this {
    const matchesLink = (want: ChainMatch, link: { job: JobClass; payload: unknown }) => {
      const [job, payload] = typeof want === 'function' ? [want, undefined] : want;

      return link.job === job && (payload === undefined || matches({ payload: link.payload } as DispatchedJob, payload as never));
    };
    const chains = this.#owner.#dispatched.filter((entry) => entry.chain.length > 0);
    const found = chains.some((entry) => {
      const links = [{ job: entry.job, payload: entry.payload }, ...entry.chain];

      return links.length === expected.length && expected.every((want, index) => matchesLink(want, links[index]!));
    });

    if (!found) {
      const names = (list: readonly ChainMatch[]) =>
        list.map((want) => (typeof want === 'function' ? want.name : want[0].name)).join(' → ');
      const seen = chains.map((entry) => [entry.job, ...entry.chain.map((link) => link.job)].map((job) => job.name).join(' → '));

      throw new AssertionError({
        message: `Expected the chain ${names(expected)}. Chains dispatched: ${seen.length > 0 ? seen.join('; ') : 'none'}.`,
      });
    }

    return this;
  }

  /**
   * @internal The queued runs of a queued listener (`static queue`) — each with the event's payload as queued. The dispatch
   * happens with the commit of the transaction around it (the default `afterCommit`).
   */
  listenerQueued<P>(
    listener: QueuedListenerClass<P>,
    match?: Partial<P> | ((payload: P) => boolean),
  ): { readonly payload: P; readonly dispatched: DispatchedJob }[] {
    return (
      this.dispatched(CallQueuedListener as unknown as JobClass)
        // The class itself, not just its name: the name is unique only within an event, and a subclass inherits it.
        .filter((entry) => {
          const { event, listener: name } = entry.payload as { event: string; listener: string };

          return this.#owner.#container.make(QueuedListeners).find(event, name)?.listener === listener;
        })
        .map((entry) => ({ payload: (entry.payload as { payload: P }).payload, dispatched: entry }))
        .filter(({ payload }) => matches({ payload } as DispatchedJob, match as never))
    );
  }

  /** A queued listener was queued (at least once, matching the payload part if given): `assertListenerQueued(SendEmailVerification, { userId })`. */
  assertListenerQueued<P>(listener: QueuedListenerClass<P>, match?: Partial<P> | ((payload: P) => boolean)): this {
    if (this.listenerQueued(listener, match).length === 0) {
      const queued = this.dispatched(CallQueuedListener as unknown as JobClass).map(
        (entry) => (entry.payload as { listener: string }).listener,
      );

      throw new AssertionError({
        message: `Expected the queued listener ${listener.listener} to be queued${match ? ' with a matching payload' : ''}. Queued listeners: ${queued.join(', ') || 'none'}.`,
      });
    }

    return this;
  }

  assertListenerNotQueued<P>(listener: QueuedListenerClass<P>, match?: Partial<P> | ((payload: P) => boolean)): this {
    const found = this.listenerQueued(listener, match).length;

    if (found > 0)
      throw new AssertionError({
        message: `Expected the queued listener ${listener.listener} not to be queued${match ? ' with a matching payload' : ''}, found ${found}.`,
      });

    return this;
  }

  /**
   * Exactly `times` dispatches of `job`, matching the payload part and the `{ queue, connection, delay }` options when given
   * (see `docs/fakes.md#queue`). An unknown option key, an unknown connection or an invalid delay throws, not an `AssertionError`.
   * With `times` 0 it also fails for a job a batch or flow queued; for 1 and more only single dispatches count.
   */
  assertDispatchedTimes<J extends JobClass>(job: J, times: number, match?: DispatchMatch<J>, options: DispatchFilter = {}): this {
    const candidates = this.dispatched(job, match);
    const actual = this.#filtered(candidates, options).length;

    if (actual !== times) {
      const what = this.#describeFilter(options);

      throw new AssertionError({
        message: `Expected ${times} × ${job.name} (${job.job})${what ? ` ${what}` : ''}, dispatched ${actual}.${this.#describeActual(candidates, options)}`,
        actual,
        expected: times,
      });
    }

    // None means none in any way: a job queued as a member of a batch or a flow counts too.
    const queued = times === 0 ? this.#queuedAs(job, match, options) : [];

    if (queued.length > 0) {
      const what = this.#describeFilter(options);

      throw new AssertionError({
        message: `Expected 0 × ${job.name} (${job.job})${what ? ` ${what}` : ''}, dispatched 0, but ${queued.length} queued in a batch or flow: ${this.#describeQueued(queued)}.`,
        actual: queued.length,
        expected: 0,
      });
    }

    return this;
  }

  /**
   * No dispatch of `job` matching the payload part and the `{ queue, connection, delay }` options when given (see
   * `docs/fakes.md#queue`). An unknown option key, an unknown connection or an invalid delay throws, not an `AssertionError`.
   * A job that a batch or flow queued (a member, `then`, `catch`, `finally`, a parent or a child) counts as dispatched here.
   */
  assertNotDispatched<J extends JobClass>(job: J, match?: DispatchMatch<J>, options: DispatchFilter = {}): this {
    const found = this.#filtered(this.dispatched(job, match), options);
    // None means none in any way: a job queued as a member of a batch or a flow counts too.
    const queued = this.#queuedAs(job, match, options);

    if (found.length > 0 || queued.length > 0) {
      const what = [match ? 'matching the given payload' : '', this.#describeFilter(options)].filter(Boolean).join(' and ');
      const listed = [
        ...found.map((entry) => JSON.stringify(entry.payload)),
        ...queued.map(({ entry, where }) => `${JSON.stringify(entry.payload)} (queued ${where})`),
      ];

      throw new AssertionError({
        message: `Expected no ${job.name} (${job.job})${what ? ` ${what}` : ''} to be dispatched, found ${listed.length}: ${listed.join(', ')}.`,
      });
    }

    return this;
  }

  /** Passes when no job was dispatched, and no batch or flow queued one. See `docs/fakes.md#queue`. */
  assertNothingDispatched(): this {
    // Nothing means nothing in any way: the jobs of batches and flows count too.
    if (this.#owner.#dispatched.length > 0 || this.#allQueued().length > 0)
      throw new AssertionError({ message: `Expected no job to be dispatched. Dispatched: ${this.#summary()}.` });

    return this;
  }

  /** Passes when a batch was dispatched — one for which `match` returns true when given. */
  assertBatched(match?: (batch: DispatchedBatchRecord) => boolean): this {
    const batches = this.batches();

    if (!batches.some((batch) => match === undefined || match(batch))) {
      throw new AssertionError({
        message: `Expected a batch${match ? ' matching the given test' : ''} to be dispatched. Batched: ${this.#describeBatches()}.`,
      });
    }

    return this;
  }

  /** Passes when exactly `times` batches were dispatched. */
  assertBatchCount(times: number): this {
    const actual = this.batches().length;

    if (actual !== times) {
      throw new AssertionError({
        message: `Expected ${times} ${times === 1 ? 'batch' : 'batches'} to be dispatched, dispatched ${actual}. Batched: ${this.#describeBatches()}.`,
        actual,
        expected: times,
      });
    }

    return this;
  }

  /** Passes when no batch was dispatched. */
  assertNothingBatched(): this {
    if (this.batches().length > 0)
      throw new AssertionError({ message: `Expected no batch to be dispatched. Batched: ${this.#describeBatches()}.` });

    return this;
  }

  /** Passes when a flow with the parent `parent` was dispatched — also one nested in another flow — and `match` returns true for it when given. */
  assertFlowDispatched(parent: JobClass, match?: (flow: DispatchedFlowRecord) => boolean): this {
    const all = (flows: readonly DispatchedFlowRecord[]): DispatchedFlowRecord[] =>
      flows.flatMap((flow) => [flow, ...all(flow.flows)]);
    const flows = all(this.flows());

    if (!flows.some((flow) => flow.parent.job === parent && (match === undefined || match(flow)))) {
      const parents = flows.map((flow) => `${flow.parent.job.name} ${JSON.stringify(flow.parent.payload)}`);

      throw new AssertionError({
        message: `Expected a flow with the parent ${parent.name} (${parent.job})${match ? ' matching the given test' : ''} to be dispatched. Flows: ${parents.length === 0 ? 'nothing' : parents.join('; ')}.`,
      });
    }

    return this;
  }

  // --- Running the jobs for real -------------------------------------------

  /**
   * Runs the queued jobs that are due, for real, in this process — until none is left that is due now (a released job
   * with a backoff waits: `app.travel({ seconds: 10 })`, then `work()` again). Jobs dispatched by jobs run too.
   */
  async work(options: Partial<Pick<WorkOptions, 'queues' | 'maxJobs' | 'stopTimeout'>> = {}): Promise<WorkResult> {
    const owner = this.#owner;
    const driver = owner.#memory();
    const container = owner.#container;
    const registry = container.make(JobRegistry);
    const connections = container.make(QueueConnections);
    const worker = new Worker({
      driver,
      connection: FAKE_CONNECTION,
      batchConnection: (id) => owner.#batchConnections.get(id),
      pausable: false,
      runner: new JobRunner(
        container,
        registry,
        () => connections.cipher(),
        () => connections.cache(),
      ),
      failed: owner.#failed,
      clock: container.make(Clock),
      logger: container.make(Logger).child({ channel: 'queue' }),
      events: connections.events,
      ...(container.has(ErrorReports) ? { errors: container.make(ErrorReports) } : {}),
      ...(container.has(Redactor) ? { redactor: container.make(Redactor) } : {}),
    });

    // Without `queues` every queue, fairly — like `queue:work` without --queue: the job that became due first runs first.
    return worker.run({
      ...(options.queues ? { queues: options.queues } : {}),
      stopWhenEmpty: true,
      stopTimeout: options.stopTimeout ?? 1,
      ...(options.maxJobs === undefined ? {} : { maxJobs: options.maxJobs }),
    });
  }

  /** Jobs `work()` recorded as failed, newest first. */
  failed(): Promise<FailedJob[]> {
    return this.#owner.#failed.all();
  }

  /** Jobs still waiting (or released for later). */
  pending(): readonly {
    readonly queue: string;
    readonly payload: string;
    readonly attempts: number;
    readonly availableAt: number;
  }[] {
    return this.#owner.#memory().entries();
  }

  get #owner(): QueueFake {
    return this.#root ?? this;
  }

  #memory(): MemoryQueueDriver {
    this.#driver ??= new MemoryQueueDriver({ clock: this.#container.make(Clock), retryAfterSeconds: 3600 });

    return this.#driver;
  }

  /**
   * The connection as configured in the app's queue config — read, never built: a provider's connection is known only to its driver
   * factory, which the fake runs only to check a priority (`#acceptsPriority`) and for a dispatch or read through `using(trx)` (`#acceptsTransactionWrite`), so it is `undefined` here.
   */
  #configured(name: string) {
    const { connections } = this.#owner.#container.make(QueueConfig);
    const options = Object.hasOwn(connections, name) ? connections[name] : undefined;

    return options?.driver === 'custom' ? undefined : options;
  }

  /** The queue of a dispatch that names none: the connection's configured queue (`'default'` where only a provider's factory knows it). */
  #defaultQueue(connection?: string): string {
    return this.#configured(connection ?? this.#owner.#container.make(QueueConnections).default)?.queue ?? 'default';
  }

  #defaultConnection(): string {
    return this.#owner.#container.make(QueueConnections).default;
  }

  #deps() {
    const container = this.#owner.#container;
    const connections = container.make(QueueConnections);

    return { registry: container.make(JobRegistry), cipher: () => connections.cipher(), clock: container.make(Clock) };
  }

  async #record(
    jobs: readonly PendingJob[],
    options: DispatchOptions | UniqueDispatchOptions,
    traceparent?: string,
  ): Promise<(string | undefined)[]> {
    const deps = this.#deps();

    this.#acceptsConnection(options);
    const unique =
      options.unique === undefined ? undefined : uniqueRecord(jobs[0]![0], options as UniqueDispatchOptions, deps.registry);

    // Before any lock, like the real queue: a refused dispatch holds nothing, also while the key is taken. `sync` ignores a delay.
    if (unique) {
      const delay = delaySeconds(options.delay);

      if (unique.until === 'expiry')
        refuseDelayedExpiry(
          unique,
          jobs[0]![0].job,
          this.#configured(options.connection ?? this.#defaultConnection())?.driver === 'sync' ? 0 : delay,
        );
    }

    await this.#acceptsPriority(options);
    const stored = unique && storedUnique(unique);
    // Checked like a real dispatch — registered, JSON, the schema — before any is recorded.
    const prepared = await Promise.all(
      jobs.map(([job, payload]) =>
        prepareRecord(deps, job, payload, {
          ...recordOptionsOf(options),
          priority: options.priority,
          ...(stored ? { unique: stored } : {}),
          ...(traceparent ? { traceparent } : {}),
        }),
      ),
    );
    // Each entry its own queue: the option, else its class's.
    const entries = prepared.map((record, index) => ({
      job: jobs[index]![0],
      payload: jobs[index]![1],
      prepared: record,
      chain: [],
      queue: options.queue ?? (jobs[index]![0] as JobClass).queue,
      ...(unique ? { unique } : {}),
    }));

    if (!unique) return this.#store(entries, options);

    // Like the real queue: the lock now (the app's cache), freed by a rollback; a duplicate is not recorded.
    const { record } = prepared[0]!;

    // The transaction is checked before the lock is taken, so a refused dispatch holds nothing.
    inTransaction();
    const lock = uniqueLock(await this.#owner.#container.make(QueueConnections).cache(), unique, record.uuid);
    let taken: boolean;

    try {
      taken = await lock.get();
    } catch (error) {
      await lock.release().catch(() => {});
      throw error;
    }

    if (!taken) return [undefined];
    try {
      await afterRollback(() => lock.release());

      return await this.#store(entries, options);
    } catch (error) {
      await lock.release().catch(() => {});
      throw error;
    }
  }

  /**
   * Like the real queue: the connection must be configured (`QueueError`, as when the real queue resolves it), a transaction nothing
   * reports on cannot carry a sync or unique job, and `using(trx)` needs a driver that can write into a transaction.
   */
  #acceptsConnection(options: DispatchOptions | UniqueDispatchOptions): void {
    const connections = this.#owner.#container.make(QueueConnections);
    const name = options.connection ?? connections.default;

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    if (this.#transaction !== undefined && !followsTransaction(this.#transaction)) {
      // The real queue asks for the unique lock first, so a unique sync job gets this refusal.
      if (options.unique !== undefined) throw new QueueError(UNIQUE_DETACHED);
      if (this.#configured(name)?.driver === 'sync') throw new QueueError(SYNC_DETACHED_JOB);
    }

    this.#acceptsTransactionWrite(name);
  }

  /**
   * Like the real queue's `#driver()`: through `using(trx)` the connection's driver must write into the transaction, for a dispatch and for a read alike.
   * `sync` never asks, as it keeps nothing. The provider's driver factory runs here, as it runs there.
   */
  #acceptsTransactionWrite(name: string): void {
    if (this.#transaction === undefined || this.#configured(name)?.driver === 'sync') return;
    const connections = this.#owner.#container.make(QueueConnections);

    if (!connections.has(name))
      throw new QueueError(`The queue connection "${name}" is not configured. Known: ${connections.names().join(', ')}.`);
    if (!connections.driver(name).using) throw new QueueError(noTransactionWrite(connections.options(name).driver, name));
  }

  /** Like the real queue: `sync` takes a batch or flow, but not for a transaction nothing reports on, as it could not tell when to run it. */
  #acceptsSyncComposition(name: string): void {
    if (this.#configured(name)?.driver === 'sync' && this.#transaction !== undefined && !followsTransaction(this.#transaction)) {
      throw new QueueError(SYNC_DETACHED_COMPOSITION);
    }
  }

  /** Like the real queue: a priority other than 0 needs a connection that orders by it — checked only then. */
  async #acceptsPriority(options: DispatchOptions | UniqueDispatchOptions): Promise<void> {
    const priority = priorityOf(options.priority);

    if (priority === 0) return;
    const connections = this.#owner.#container.make(QueueConnections);
    const name = options.connection ?? connections.default;
    const kind = connections.options(name).driver;

    if (kind === 'sync') return;
    // Like the real queue: through `using(trx)` the driver may answer differently (the database driver, writing into a transaction).
    const driver = connections.driver(name);

    await assertPriority(
      priority,
      kind,
      name,
      this.#transaction !== undefined && driver.using ? driver.using(this.#transaction) : driver,
    );
  }

  /**
   * Runs `record` with the commit of the transaction around this dispatch (ambient, or `using(trx)` of one the hooks follow), else now.
   * `record` is told whether the dispatch was made inside the ambient `connections.transaction()`.
   */
  async #whenCommitted(record: (ambient: boolean) => Promise<void>): Promise<void> {
    const ambient = !this.#inTransaction && inTransaction();

    if (ambient || (this.#transaction !== undefined && followsTransaction(this.#transaction)))
      await afterCommit(() => record(ambient));
    else await record(ambient);
  }

  async #store(
    entries: readonly {
      job: JobClass;
      payload: unknown;
      prepared: { record: JobRecord; serialized: string };
      chain: DispatchedJob['chain'];
      queue?: string | undefined;
      unique?: UniqueDispatch;
    }[],
    options: DispatchOptions | UniqueDispatchOptions,
  ): Promise<string[]> {
    const owner = this.#owner;
    const delay = delaySeconds(options.delay);
    // Like the database queue, whose row is inserted at the dispatch: the delay runs from then, not from the commit.
    const clock = this.#container.make(Clock);
    const availableAt = clock.now() + Math.round(delay * 1000);
    const record = async (ambient: boolean) => {
      for (const { job, payload, prepared, chain, queue = options.queue, unique: held } of entries) {
        const { record } = prepared;
        const unique = held ? { key: held.key, forSeconds: held.for, until: held.until } : undefined;

        owner.#dispatched.push({
          job,
          payload,
          id: record.uuid,
          queue,
          connection: options.connection,
          delaySeconds: delay,
          priority: record.priority ?? 0,
          inTransaction: this.#inTransaction || ambient,
          unique,
          chain,
        });
        // Stamped like the real queue's push: the time it can first be claimed.
        await owner
          .#memory()
          .push(
            queue ?? this.#defaultQueue(options.connection),
            JSON.stringify({ ...record, availableAt }),
            Math.max(0, availableAt - clock.now()) / 1000,
            record.priority === undefined ? undefined : { priority: record.priority },
          );
      }
    };

    // Like the database queue: a job dispatched inside a transaction exists once it commits, never after a rollback. A
    // transaction nothing reports on (one the app began itself with Kysely, or one of another connection) has no end to wait
    // for, so a dispatch through it is recorded at once.
    await this.#whenCommitted(record);

    return entries.map(({ prepared }) => prepared.record.uuid);
  }

  /**
   * The dispatches that also meet `queue`, `connection` and `delay`. A key the filter does not know, a connection nobody
   * configured, or an invalid `delay` throws (the error a dispatch with it would throw), so no typo is a quiet mismatch.
   */
  #filtered<J extends JobClass>(
    entries: DispatchedJob<J>[],
    filter: DispatchFilter,
    extra: readonly string[] = [],
  ): DispatchedJob<J>[] {
    for (const key of Object.keys(filter)) {
      if (!['queue', 'connection', 'delay', ...extra].includes(key))
        throw new TypeError(
          `Unknown option "${key}" — an assertion narrows by ${['queue', 'connection', 'delay', ...extra].join(', ')}.`,
        );
    }

    const delay = filter.delay === undefined ? undefined : delaySeconds(filter.delay);
    const connections = this.#owner.#container.make(QueueConnections);

    // Checked without building a provider's driver; options() only words the refusal.
    if (filter.connection !== undefined && !connections.has(filter.connection)) connections.options(filter.connection);

    return entries.filter(
      (entry) =>
        (filter.queue === undefined || this.#resolved(entry).queue === filter.queue) &&
        (filter.connection === undefined || this.#resolved(entry).connection === filter.connection) &&
        (delay === undefined || entry.delaySeconds === delay),
    );
  }

  /** The connection and queue a dispatch went to, as `#store()` picked them: the recorded names (statics applied), else the defaults. */
  #resolved(entry: DispatchedJob): { readonly connection: string; readonly queue: string } {
    return {
      connection: entry.connection ?? this.#defaultConnection(),
      queue: entry.queue ?? this.#defaultQueue(entry.connection),
    };
  }

  #describeFilter(filter: DispatchFilter): string {
    return [
      filter.queue === undefined ? '' : `on the queue "${filter.queue}"`,
      filter.connection === undefined ? '' : `on the connection "${filter.connection}"`,
      filter.delay === undefined ? '' : `with a delay of ${delaySeconds(filter.delay)} s`,
    ]
      .filter(Boolean)
      .join(' and ');
  }

  /** What the candidates (matching the payload) did have, for the values that did not match. */
  #describeActual(candidates: readonly DispatchedJob[], filter: DispatchFilter): string {
    if (candidates.length === 0 || (filter.queue === undefined && filter.connection === undefined && filter.delay === undefined))
      return '';
    const resolved = (entry: DispatchedJob) => this.#resolved(entry);
    const parts = candidates.map((entry) =>
      [
        filter.queue === undefined ? '' : `queue "${resolved(entry).queue}"`,
        filter.connection === undefined ? '' : `connection "${resolved(entry).connection}"`,
        filter.delay === undefined ? '' : `delay ${entry.delaySeconds} s`,
      ]
        .filter(Boolean)
        .join(', '),
    );

    return ` Found: ${parts.join('; ')}.`;
  }

  #describeBatches(): string {
    const batches = this.batches();

    if (batches.length === 0) return 'nothing';

    return batches
      .map(
        (batch) =>
          `${batch.name === undefined ? '' : `"${batch.name}" `}[${batch.jobs.map((entry) => `${entry.job.name} ${JSON.stringify(entry.payload)}`).join(', ')}]`,
      )
      .join('; ');
  }

  #summary(): string {
    const list = [
      ...this.#owner.#dispatched.map((entry) => `${entry.job.name} ${JSON.stringify(entry.payload)}`),
      ...this.#allQueued().map(({ entry, where }) => `${entry.job.name} ${JSON.stringify(entry.payload)} (queued ${where})`),
    ];

    return list.length === 0 ? 'nothing' : list.join('; ');
  }

  /** Every job a batch or flow of the fake queued, with how: its members, continuations, flow parents and children, nested flows included. */
  #allQueued(): { readonly entry: DispatchedJob; readonly where: string }[] {
    const queued: { entry: DispatchedJob; where: string }[] = [];

    for (const batch of this.#owner.#batchRecords) {
      for (const entry of batch.jobs) queued.push({ entry, where: `as a member of batch ${batch.id}` });
      for (const key of ['then', 'catch', 'finally'] as const) {
        const entry = batch[key];

        if (entry !== undefined) queued.push({ entry, where: `as the ${key} of batch ${batch.id}` });
      }
    }

    const walk = (flow: DispatchedFlowRecord): void => {
      queued.push({ entry: flow.parent, where: `as the parent of flow ${flow.id}` });
      for (const entry of flow.children) queued.push({ entry, where: `as a child of flow ${flow.id}` });
      flow.flows.forEach(walk);
    };

    this.#owner.#flowRecords.forEach(walk);

    return queued;
  }

  /** The queued jobs of `job` that match the payload part and the filter, as `assertNotDispatched()` reads dispatches. */
  #queuedAs<J extends JobClass>(
    job: J,
    match: DispatchMatch<J> | undefined,
    options: DispatchFilter,
  ): { readonly entry: DispatchedJob<J>; readonly where: string }[] {
    const own = this.#allQueued().filter(({ entry }) => entry.job === job && matches(entry as DispatchedJob<J>, match));
    const kept = new Set(
      this.#filtered(
        own.map(({ entry }) => entry as DispatchedJob<J>),
        options,
      ),
    );

    return own.filter(({ entry }) => kept.has(entry as DispatchedJob<J>)) as { entry: DispatchedJob<J>; where: string }[];
  }

  #describeQueued(queued: readonly { readonly entry: DispatchedJob; readonly where: string }[]): string {
    return queued.map(({ entry, where }) => `${JSON.stringify(entry.payload)} (queued ${where})`).join(', ');
  }
}

function matches<J extends JobClass>(entry: DispatchedJob<J>, match: DispatchMatch<J> | undefined): boolean {
  if (match === undefined) return true;
  if (typeof match === 'function') return match(entry.payload, entry);
  const payload = entry.payload as Record<string, unknown>;

  return Object.entries(match as Record<string, unknown>).every(([key, value]) => isDeepStrictEqual(payload?.[key], value));
}
