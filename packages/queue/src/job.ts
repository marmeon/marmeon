import type { Cache } from '@marmeon/cache';
import type { Duration, IsJson, StandardSchemaV1 } from '@marmeon/core';
import type { PendingJobs } from './queue.ts';

/**
 * What a job's `handle(payload, job)` gets besides its payload: who it is, which attempt this is, a signal that aborts
 * at the job's timeout, and how to end the attempt other than by returning or throwing.
 *
 * Delivery is at-least-once: a job can run more than once — a worker may die after the work and before the
 * acknowledgement. `id` stays the same across every attempt and retry, so a job can recognize work it already did.
 */
export interface JobContext {
  /** The job's id — stable over retries (also after `marmeon queue:retry`). */
  readonly id: string;
  /** The job's stable name, `static job`. */
  readonly name: string;
  /** This attempt, from 1. */
  readonly attempt: number;
  /** How many attempts the job has in all (`static tries`, as dispatched). */
  readonly tries: number;
  readonly queue: string;
  readonly connection: string;
  /**
   * Aborts when the job's `timeout` is over; its reason is a `JobTimeoutError`. A stop request does not abort it: a worker
   * that is asked to stop aborts it after `--stop-timeout` seconds, when the attempt is given back, or at the timeout if that comes first.
   * It aborts with a `JobClaimLostError` when the worker can no longer vouch for the job's claim (see `docs/queues.md#timeouts-and-retryafterseconds`). Pass it on —
   * `fetch(url, { signal })`, `db.execute(…, { signal })` — or check `signal.aborted` between steps: Node cannot stop a
   * promise from outside.
   */
  readonly signal: AbortSignal;
  /** Ends the job without retrying and without a failed entry — e.g. its record is gone: `return job.discard('user no longer exists')`. */
  discard(reason?: string): void;
  /** Puts the job back, to run again after `delay` (seconds or a duration, at most 2147483647 seconds, about 68 years; default: now). The attempt counts. On the `sync` connection nothing runs a job again: `release()` still returns, and the job fails with a `QueueError` once `handle()` returns. Write `return job.release()` to stop there. */
  release(delay?: Duration): void;
  /** Fails the job now — no more attempts, it goes to the failed jobs. */
  fail(reason: string | Error): void;
  /**
   * Runs `fn` — a side effect that must not repeat, like sending a mail — unless it already ran for `key`: after it
   * succeeds, a marker for `key` goes into the app's cache (kept for `options.for`, seconds or a duration, at most 2147483647 seconds, about 68 years; default a day; more throws a `QueueError`). Resolves true when `fn`
   * ran now, false when it was skipped. The marker is written after `fn`, so a worker that dies between the two runs `fn`
   * again: repeats get rare, not impossible. If the cache cannot free the lock afterwards, `once()` still resolves and the lock expires; the worker or the `sync` connection logs a warning. Needs @marmeon/cache. On `sync` a busy key fails the job with a `JobOnceBusyError`. See `docs/queues.md#at-least-once`.
   */
  once(key: string, fn: () => unknown, options?: { readonly for?: Duration }): Promise<boolean>;
  /**
   * The batch this job counts to, or follows as its `then`, `catch` or `finally`; `undefined` for any other job. See `docs/queues.md#batches`.
   *
   * ```ts
   * if (await job.batch?.cancelled()) return;
   * ```
   */
  readonly batch: JobBatch | undefined;
  /**
   * The children of the flow this job is the parent of, in the order they were given, each with its `status`; `[]` for any other job. `processed` means that the child has ended,
   * a skipped one included — not that it has run: a parent that fails when its flow is cancelled can see children that never started as `pending`, and one that was skipped as `processed`.
   * A `QueueError` when the flow is gone (deleted or pruned) or cannot be read. See `docs/queues.md#flows`.
   *
   * ```ts
   * const failed = (await job.children()).filter((child) => child.status === 'failed');
   * ```
   */
  children(): Promise<readonly ChildOutcome[]>;
  /**
   * The results of the children of this flow that ran `job`, in the order the children were given, each checked against that class's `static result`;
   * `[]` for a job that is no parent. A child that stored no result (it failed, was skipped or has not ended) is left out. A `JobResultError` when a stored result cannot be read
   * or no longer matches the schema (a later envelope, a broken or undecryptable value), a `QueueError` when `job` has no `static result` or the flow is gone. See `docs/queues.md#flows`.
   *
   * ```ts
   * const sizes = await job.childResults(ResizeImageJob);   // { url: string }[]
   * ```
   */
  childResults<J extends JobClass>(job: J & CheckResult<J>): Promise<JobResult<J>[]>;
}

/** One child of a flow, seen from its parent: the child's id, its job name (`static job`) and where it stands. */
export interface ChildOutcome {
  readonly id: string;
  readonly job: string;
  /**
   * `failed` for a child that failed for good and has not been retried successfully; `pending` for a child that has not ended (it waits, is delayed or runs);
   * `processed` for a child that has ended — it succeeded, discarded itself or was skipped, so `processed` does not mean that it ran.
   */
  readonly status: 'processed' | 'failed' | 'pending';
}

/** The batch a job belongs to, seen from the job: its id, and a read of its counters. */
export interface JobBatch {
  /** The batch's id. */
  readonly id: string;
  /**
   * Reads the batch now: `undefined` once it is gone (deleted or pruned). A batch of a format this release does not read throws a `QueueError`. On `database` and `redis` it costs work in proportion
   * to the failed jobs (and a flow's children); for a batch of many jobs ask {@link JobBatch.cancelled} when that is all you need. See `docs/queues.md#reading-a-batch`.
   */
  get(): Promise<Batch | undefined>;
  /**
   * Whether the batch is cancelled now (`queue.cancelBatch()`, or a failure without `allowFailures`): the check a long-running job makes between steps. It reads the batch's state alone, the one the worker reads before each
   * member runs, so on a store that offers `state()` (the built-in drivers do) it costs the same for a batch of ten jobs and of a million. A member of a batch that is gone (deleted or pruned) is told `true`: the worker would drop it
   * when it came up, so one that still runs should stop; a `then`, `catch` or `finally` gets `false`, and so does any job on a connection that keeps no batches. A batch of a format this release does not read throws a `BatchRefusedError`.
   * Also in `failed()`. See `docs/queues.md#reading-a-batch`.
   */
  cancelled(): Promise<boolean>;
  /**
   * Adds jobs to this batch from one of its jobs: they count to it, run on this job's connection — on their own `static queue`, else this job's queue —
   * with the priority of this job (the batch's) and no delay, and `then` waits for them. Resolves with their ids. Queues at once, so a `QueueError` inside `connections.transaction()`; also when this job is a
   * `then`, `catch` or `finally`, when it is called from `failed()`, when a class names another connection, and when the batch is cancelled, finished, a flow or gone.
   * A job that runs again adds again: guard it with `job.once`. See `docs/queues.md#adding-jobs-to-a-batch`.
   *
   * ```ts
   * await job.once(`more:${job.id}`, () => job.batch?.add([[SendDigestJob, { userId: next }]]));
   * ```
   */
  add<const J extends readonly JobClass[]>(jobs: PendingJobs<J>): Promise<string[]>;
}

/** What a job middleware gets: the attempt's context and payload, and the app's cache (for locks and counters). */
export interface JobMiddlewareContext<P = unknown> {
  readonly payload: P;
  readonly job: JobContext;
  /** The job's `timeout`, in seconds. */
  readonly timeoutSeconds: number;
  /** Seconds a claim holds before another worker may take the job again (`retryAfterSeconds`), counted from the claim or — when the worker renews claims — from its last renewal. Undefined on the sync connection. */
  readonly retryAfterSeconds: number | undefined;
  /**
   * How long a lock of your own that guards one attempt should hold, since the worker does not renew it: `retryAfterSeconds`, or with renewals the
   * job's `timeout` plus the worker's `--stop-timeout` plus `retryAfterSeconds`, because an attempt may then run longer than a claim. The
   * framework's locks (`withoutOverlapping`, `job.once`) take `retryAfterSeconds` and are renewed with the claim instead. Undefined where
   * `retryAfterSeconds` is. See `docs/queues.md#timeouts-and-retryafterseconds`.
   */
  readonly holdSeconds?: number;
  /** The app's `Cache` (@marmeon/cache) — for locks and counters across workers. */
  cache(): Promise<Cache>;
}

/**
 * Runs around a job's `handle()` (`static middleware = [...]`) — like HTTP middleware: call `next()` to run the job, or
 * end the attempt without it (`job.release(…)`, `job.discard(…)`). `withoutOverlapping(…)` is one.
 */
export interface JobMiddleware<P = any> {
  handle(context: JobMiddlewareContext<P>, next: () => Promise<void>): Promise<void>;
}

/** The input type of a Standard Schema — what a job is dispatched with. */
export type SchemaInput<S> = S extends StandardSchemaV1 ? NonNullable<S['~standard']['types']>['input'] : never;
/** The output type of a Standard Schema — what `handle()` gets. */
export type SchemaOutput<S> = S extends StandardSchemaV1 ? NonNullable<S['~standard']['types']>['output'] : never;

/** The static side of a job class: a stable name, the payload's schema, and how it retries. */
export interface JobStatics {
  /** The job's stable name — what the queue stores, never the class name: `'auth.send-welcome-mail'`. */
  readonly job: string;
  /**
   * The payload's schema (Standard Schema — `r.object()` of @marmeon/validation) — checked when the job is dispatched *and* before it runs.
   * It returns its changes and leaves its input alone, see `docs/queues.md#a-payload-the-schema-changes`.
   */
  readonly schema: StandardSchemaV1;
  /** The queue this job's dispatches use when they name none, like `'mail'` (a `queue` option of the dispatch wins; default none: the connection's default queue; a later job of a `chain()` runs on the queue of the first). Not the settings object of a queued listener. See `docs/queues.md#the-job-class`. */
  readonly queue?: string;
  /** The queue connection this job's dispatches use when they name none (a `connection` option of the dispatch wins; default none: `QUEUE_DRIVER`). A name no connection has throws a `QueueError` at the dispatch, and so do jobs of one `bulk()` or `chain()` that name different ones. See `docs/queues.md#the-job-class`. */
  readonly connection?: string;
  /** Attempts in all (default 1: no retry). */
  readonly tries?: number;
  /** The wait before the next attempt — one value, or one per retry (the last repeats): `[10, { minutes: 1 }, 300]`. Seconds or a duration, at most 2147483647 seconds (about 68 years): more stops the start with Q4. Default 0. */
  readonly backoff?: Duration | readonly Duration[];
  /** Take off up to this share (0 < j ≤ 1) of each wait after a failed attempt, at random, so retries do not come all at once: `0.2` waits 80 to 100 %. A value outside (0, 1] stops the start with Q4. Not for `job.release()`. See `docs/queues.md#backoff`. */
  readonly jitter?: number;
  /**
   * The wait after a failed attempt, from your code — in seconds or a duration; `undefined` leaves it to `backoff`. A throw or a value that is no span
   * falls back to `backoff` and logs a warning. Workers of an older release ignore it. See `docs/queues.md#backoff`.
   */
  readonly retryDelay?: (attempt: number, error: Error) => Duration | undefined;
  /**
   * The longest a job may keep retrying (seconds or a duration), counted from its dispatch (a delay and the time in the queue count; for a chain link, from the chain's dispatch): a retry, `job.release()`, `rateLimited()` or `throttleExceptions()` wait whose next attempt would
   * start at or after its end fails the job. Default none; a wrong value stops the start (Q4). See `docs/queues.md#limits-by-time-and-by-errors`.
   */
  readonly retryFor?: Duration;
  /**
   * The most attempts that may end with a thrown error (a timeout the job stops at included; `job.release()`, a busy `job.once()`, a `rateLimited()` or `throttleExceptions()` wait and a stop do not count) before the job fails — a whole number ≥ 1.
   * Default none; a wrong value stops the start (Q4); a driver that keeps no count limits only the value 1. See `docs/queues.md#limits-by-time-and-by-errors`.
   */
  readonly maxExceptions?: number;
  /** How long an attempt may take (seconds or a duration, default 60): then `job.signal` aborts; a job that does not stop ends the worker. On `sync` the signal only aborts: the dispatch waits for the job. */
  readonly timeout?: Duration;
  /** Encrypt the payload in the queue — for payloads with secrets (tokens, signed links) — and, with `result`, the stored result. Needs APP_KEY. */
  readonly encrypted?: boolean;
  /**
   * The schema (Standard Schema) of what `handle()` returns: with it the queue keeps the returned value for `queue.result(Job, id)`; without it nothing is kept.
   * The value must be JSON and at most 64 KiB, else the job fails for good. See `docs/queues.md#job-results`.
   */
  readonly result?: StandardSchemaV1;
  /** How long a stored result can be read (seconds or a duration above 0, at most 2147483647 seconds; default a day). Needs `result`; anything else stops the start (Q4). */
  readonly resultFor?: Duration;
  /**
   * Runs around each attempt's `handle()`, first to last:
   *
   * ```ts
   * static readonly middleware = [withoutOverlapping<typeof RebuildStatsJob>((p) => `stats:${p.userId}`)];
   * ```
   */
  readonly middleware?: readonly JobMiddleware[];
}

/** An instance of a job: built per attempt through the container (constructor injection), then `handle(payload, job)`. */
export interface JobInstance {
  /** What it returns is kept only when the class has a `static result` (see `docs/queues.md#job-results`); a class without one returns nothing. */
  handle(payload: any, job: JobContext): unknown;
  /**
   * Runs at most once when the job fails for good: its last attempt fails or times out, it calls `job.fail()`, it is released on its last
   * attempt, or it came back more often than its `tries` because its worker died during each. Gets the decrypted payload, the error and the
   * final attempt's context, with `job.signal` aborting at the job's `timeout`. Built like for `handle()` (constructor injection). Not called
   * for a payload that cannot be read or by a worker that lost its claim; a throw is logged and changes nothing else.
   * See `docs/queues.md#when-a-job-fails-for-good`.
   */
  failed?(payload: any, error: Error, job: JobContext): void | Promise<void>;
}

/** A job class — a class with `static job`, `static schema` and `handle()`, like a controller. */
export type JobClass = JobStatics & (new (...args: any[]) => JobInstance);

/** What `handle()` of a job gets: the output of its `static schema`. `handle(payload: JobPayload<typeof SendWelcomeMailJob>, …)`. */
export type JobPayload<J extends JobStatics> = SchemaOutput<J['schema']>;

/** What a job is dispatched with: the input of its `static schema`. */
export type JobInput<J extends JobStatics> = SchemaInput<J['schema']>;

/** What `queue.result(Job, id)` gives back: the output of the job's `static result`. */
export type JobResult<J extends JobStatics> = J extends { readonly result: infer S } ? SchemaOutput<S> : never;

/** What `handle()` of a job resolves with. */
type Returned<J extends JobClass> = Awaited<ReturnType<InstanceType<J>['handle']>>;

/**
 * What is wrong with `handle()`'s return type, per class of a union: `never` when nothing is. Collapsed by {@link CheckReturn}, so one valid member
 * of a union never lets the others pass.
 */
type ReturnFailure<J extends JobClass> = J extends { readonly result: StandardSchemaV1 }
  ? IsJson<Returned<J>> extends false
    ? {
        readonly 'A job result is stored as JSON — return strings, numbers, booleans, null, arrays, plain objects (null, not undefined)': Returned<J>;
      }
    : [Returned<J>] extends [SchemaInput<J['result']>]
      ? never
      : {
          readonly 'handle() returns another value than static result accepts': {
            result: SchemaInput<J['result']>;
            handle: Returned<J>;
          };
        }
  : [Returned<J>] extends [void | undefined]
    ? never
    : { readonly 'handle() returns a value, but the class keeps none — add static result or return nothing': Returned<J> };

/** `handle()` returns JSON that `static result` accepts — or, without one, nothing. */
type CheckReturn<J extends JobClass> = [ReturnFailure<J>] extends [never] ? unknown : ReturnFailure<J>;

type ResultFailure<J extends JobClass> = J extends { readonly result: StandardSchemaV1 }
  ? never
  : { readonly 'This job keeps no result — add static result to its class': J };

/** Checks where a job's result is read: the class must have a `static result`. */
export type CheckResult<J extends JobClass> = [ResultFailure<J>] extends [never] ? unknown : ResultFailure<J>;

/**
 * Checks a job class where it is dispatched: its payload must be JSON, `handle()` must take what the schema yields and return what `static result` accepts (nothing without one).
 * A failed check is a type whose name says what is wrong (message-as-type).
 */
export type CheckJob<J extends JobClass> =
  // Not a job class at all (no schema types to check): the parameter's own type says what is missing.
  unknown extends JobInput<J>
    ? // Only the wide `JobClass` itself has nothing to check; a class whose schema takes anything is still checked.
      JobClass extends J
      ? unknown
      : CheckReturn<J>
    : IsJson<JobInput<J>> extends false
      ? {
          readonly 'A job payload is stored as JSON — its schema must describe JSON (strings, numbers, booleans, null, arrays, plain objects); pass IDs, not records, Dates or Maps': JobInput<J>;
        }
      : Parameters<InstanceType<J>['handle']> extends []
        ? CheckReturn<J>
        : JobPayload<J> extends Parameters<InstanceType<J>['handle']>[0]
          ? CheckReturn<J>
          : {
              readonly 'handle() expects another payload than static schema yields — type it as JobPayload<typeof YourJob>': {
                schema: JobPayload<J>;
                handle: Parameters<InstanceType<J>['handle']>[0];
              };
            };

/** One job of `queue.bulk([...])`: the class and its payload. */
export type PendingJob<J extends JobClass = JobClass> = readonly [job: J, payload: JobInput<J>];

/** Where and when a job is queued. */
export interface DispatchOptions {
  /** Run no earlier than this — seconds, or a duration (`{ minutes: 5 }`), at most 2147483647 seconds (about 68 years): more is a `QueueError`. The `sync` connection runs the job without the delay and logs a warning, once per app, connection and job. */
  readonly delay?: Duration;
  /** The queue (default: the job class's `static queue` — of the first job for `chain()`, of each job for `bulk()` — else the connection's, usually `default`). A worker without `--queue` takes every queue; `--queue=mail,default` takes only these, in this order. */
  readonly queue?: string;
  /** The queue connection (default: the job class's `static connection`, else `QUEUE_DRIVER`; jobs of one `bulk()` or `chain()` that name different ones throw a `QueueError`). */
  readonly connection?: string;
  /** Where the job stands among the jobs of its queue: a whole number from -1000 to 1000, default 0, lower runs first. Needs a driver that orders by priority, else a `QueueError`; `sync` ignores a valid one and refuses one that is not. See `docs/queues.md#priorities`. */
  readonly priority?: number;
  /** Only with `dispatch()`: see {@link UniqueDispatchOptions}. */
  readonly unique?: undefined;
}

/** Options of `bulk()` and `chain()`: where and when — never a unique key. */
export interface BatchOptions extends Omit<DispatchOptions, 'unique'> {
  readonly unique?: 'bulk() and chain() queue no unique jobs — dispatch them one by one';
}

/** A `then`, `catch` or `finally` of a batch: the job class and its payload, checked like any dispatch. */
type Continuation<J extends JobClass> = readonly [job: J & CheckJob<J>, payload: JobInput<J>];

/**
 * Options of `batch()`: where and when the jobs run (never a unique key), a name, and the jobs that follow the batch. `then` runs once every job has
 * succeeded, `catch` at the first failure, `finally` once every job has run. See `docs/queues.md#batches`.
 */
export interface BatchDispatchOptions<
  T extends JobClass = never,
  C extends JobClass = never,
  F extends JobClass = never,
> extends Omit<BatchOptions, 'unique'> {
  /** A batch queues no unique jobs: any value is refused, by the type and with a `QueueError` at run time. */
  readonly unique?: 'batch() queues no unique jobs — dispatch them one by one';
  /** A label for the batch, at most 255 characters. */
  readonly name?: string;
  /** Whether the batch goes on after a job failed (default `false`: the first failure cancels it, and the jobs that have not started are skipped). */
  readonly allowFailures?: boolean;
  /** Runs once, when every job has succeeded (a batch that was cancelled never runs it). */
  readonly then?: Continuation<T>;
  /** Runs once, at the first failure of a job. */
  readonly catch?: Continuation<C>;
  /** Runs once, when every job has run: it ended or failed. */
  readonly finally?: Continuation<F>;
}

/**
 * Options of `flow()`: where and when the children run (never a unique key), a name, what a failed child does and the flows nested in it. Without `onChildFailure: 'continue'` the first failed child
 * cancels the flow and the parent fails without running. See `docs/queues.md#flows`.
 */
export interface FlowOptions extends Omit<BatchOptions, 'unique'> {
  /** A flow queues no unique jobs: any value is refused, by the type and with a `QueueError` at run time. */
  readonly unique?: 'flow() queues no unique jobs — dispatch them one by one';
  /** A label for the flow, at most 255 characters. */
  readonly name?: string;
  /** `fail` (default): the first failed child cancels the flow, the children that have not started are skipped and the parent fails without running. `continue`: the parent runs once every child ran and reads the failed ones with `job.children()`. */
  readonly onChildFailure?: 'fail' | 'continue';
  /**
   * Flows that are children of this one, made with `queue.flowNode()`: the parent of each counts as a child of this flow, and runs once its own children have run. All levels together have at most 10 levels and
   * 10 000 jobs, and a node at most 1000 children, nested flows included. See `docs/queues.md#nested-flows`.
   */
  readonly flows?: readonly FlowNode[];
}

declare const flowNodeBrand: unique symbol;

/**
 * A flow that is a child of another flow, made with `queue.flowNode()` and given in the `flows` option of `flow()` or of another node. It is opaque: only `flowNode()` makes one, and `flow()` refuses
 * anything else — a copy, a proxy or an object with the same fields included. See `docs/queues.md#nested-flows`.
 */
export interface FlowNode {
  readonly [flowNodeBrand]: true;
}

/** Options of a nested flow: `name`, `onChildFailure` and `flows`. It takes no `queue`, `connection`, `delay` or `priority`; the flow it is nested in decides those. See `docs/queues.md#nested-flows`. */
export type FlowNodeOptions = Omit<FlowOptions, 'queue' | 'connection' | 'delay' | 'priority'> & {
  readonly queue?: undefined;
  readonly connection?: undefined;
  readonly delay?: undefined;
  readonly priority?: undefined;
};

/** What `flow()` resolves with: the id of the flow, the id of its parent job, the ids of its children in the order given and the flows nested in it. */
export interface DispatchedFlow {
  /** The flow's id — what `queue.findBatch()` and `queue.cancelBatch()` take. */
  readonly id: string;
  /** The parent job's id. */
  readonly jobId: string;
  /** The ids of the children given as jobs, in the order given; the parent of a nested flow is a child as well, and its id is the `jobId` of the entry in `flows`. */
  readonly childIds: readonly string[];
  /** The flows nested in this one, in the order of the `flows` option — each as `flow()` resolves, with its own `flows`; `[]` for a flow with none. See `docs/queues.md#nested-flows`. */
  readonly flows: readonly DispatchedFlow[];
}

/** A batch as the queue reports it: counters, times (epoch ms) and ids — never a payload. */
export interface Batch {
  readonly id: string;
  readonly name: string | undefined;
  /** `batch`, or `flow` for the id of a flow. */
  readonly kind: 'batch' | 'flow';
  readonly totalJobs: number;
  /** The jobs that have not succeeded or been skipped: a failed job counts as pending until a retry succeeds. */
  readonly pendingJobs: number;
  /** The jobs that succeeded or were skipped. */
  readonly processedJobs: number;
  readonly failedJobs: number;
  /** The ids of the jobs that failed, in no promised order. */
  readonly failedJobIds: readonly string[];
  /** 0 to 100, a whole number; 100 only when every job is processed. */
  readonly progress: number;
  readonly allowFailures: boolean;
  readonly createdAt: number;
  readonly cancelledAt: number | undefined;
  /** Set once every job ran: the others succeeded and the failed ones are all that is left. */
  readonly finishedAt: number | undefined;
  readonly finished: boolean;
  readonly cancelled: boolean;
}

/** What `batch()` resolves with: the batch as it was when queued — on `sync` outside a transaction, as it ended — and the ids of its jobs in the order given. */
export interface DispatchedBatch extends Batch {
  readonly jobIds: readonly string[];
}

/** What `dispatch()` resolves with: the job's id — or, for a unique dispatch, undefined when one with its key is queued already. */
export type DispatchResult<O> = O extends { readonly unique: string } ? string | undefined : string;

/**
 * A unique job: while one with this key waits (or runs), dispatching another is a no-op — `dispatch()` resolves
 * `undefined` instead of an id. The key is held by a lock in the app's cache (`cache.lock`, @marmeon/cache), taken
 * at the dispatch — outside any transaction, so other processes see it at once — and freed again when a transaction
 * around the dispatch rolls back (`afterRollback`), when the job's `handle()` is about to run (`uniqueUntil: 'processing'`: an attempt that a middleware holds back keeps the key) or
 * when the job leaves the queue (`'done'`, the default: processed, failed, discarded). With `'expiry'` the key holds for `uniqueFor` from the dispatch, whatever the job does. See `docs/queues.md#unique-jobs`.
 *
 * ```ts
 * await queue.dispatch(RebuildStatsJob, { userId }, { unique: `stats:${userId}`, uniqueFor: 600 });   // a second one: no-op
 * ```
 */
export interface UniqueDispatchOptions extends Omit<DispatchOptions, 'unique'> {
  /** The key (per job class): `stats:${userId}`. A key that would name the lock of another job — `reports` with `daily:7` while `reports:daily` exists — is refused with a `QueueError`. */
  readonly unique: string;
  /** Seconds (or a duration, at most 2147483647 seconds, about 68 years; more is a `QueueError` at dispatch) the lock holds at most — then a lost or stuck job no longer blocks new ones. Default 3600; required with `uniqueUntil: 'expiry'`. */
  readonly uniqueFor?: Duration;
  /** When the lock is freed: when the job really starts, right before its `handle()` runs, after every middleware let it through (`processing`), or when the job is done (`done`, default). `expiry` holds it for the whole of `uniqueFor`: at most one queued job per window. See `docs/queues.md#unique-jobs`. */
  readonly uniqueUntil?: 'processing' | 'done' | 'expiry';
}
