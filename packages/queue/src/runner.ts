import {
  Application,
  Clock,
  durationToSeconds,
  outsideTransaction,
  type Container,
  type Duration,
  type StandardIssue,
  type StandardSchemaV1,
} from '@marmeon/core';
import {
  errorOf,
  isThrown,
  messageBase,
  messageOf,
  runWithJob,
  showInstead,
  thrownName,
  trace,
  withCode,
  withoutCode,
} from '@marmeon/core/internal';
import { channels, type QueueJobMessage } from '@marmeon/core/diagnostics';
import type { JobRecord, ResultWrite, UniqueRecord } from './driver.ts';
import type { Batch, ChildOutcome, JobClass, JobContext, JobMiddleware, JobMiddlewareContext, PendingJob } from './job.ts';
import {
  JOB_LOCKS,
  JOB_REGISTRY,
  JOB_ATTEMPT_STATE,
  JOB_RELEASE_UNCOUNTED,
  runOnce,
  type AttemptLocks,
  type AttemptState,
  type CacheSource,
} from './locks.ts';
import { MAX_DELAY_SECONDS, PRIORITY_LIMIT, QueueError, QueueSetupError, timeoutOf, type JobRegistry } from './registry.ts';
import { JobResultError, writeResult } from './results.ts';
import { keepShown, shownError } from './worker.ts';

/** Encrypts and decrypts encrypted payloads (`static encrypted`) — the app's `Encrypter`. */
export interface PayloadCipher {
  encrypt(plaintext: string, context: string): Promise<string>;
  decrypt(ciphertext: string, context: string): Promise<string>;
}

/**
 * What a job's payload is bound to when encrypted: the record's version and the job's name — a ciphertext cannot be moved to
 * another job, nor read under a meaning a later version gives `data`. From version 2 on it is bound to the job's own id as well (`queue:v2:<job>:<id>`),
 * so that the ciphertext of one record of a class does not open in the slot of another record of the same class (the children of a flow, say). Version 1 binds the name only.
 */
export function cipherContext(name: string, version: number = RECORD_VERSION, uuid?: string): string {
  if (version === RECORD_VERSION) return `queue:v${version}:${name}`;
  if (uuid === undefined) throw new Error(`The context of a payload of version ${version} needs the id of its job.`);

  return `queue:v${version}:${name}:${uuid}`;
}

/**
 * @internal A static method a framework job can have: `(container, payload)` → why this app cannot run the payload's target
 * (a queued listener or a notification it has no name for, an event or notification whose data its schema rejects), or
 * `undefined`; it may be async. The record is then foreign, not failed. The payload is validated twice (here and by the
 * runner); a schema that throws makes the record foreign too. `@marmeon/notifications` attaches its hook when it registers its job.
 */
export const TARGET_UNKNOWN: unique symbol = Symbol('marmeon.queue.targetUnknown');

/** The payload does not match the job's schema — at dispatch (a bug) or before it runs (a deploy changed the schema). */
export class JobPayloadError extends QueueError {
  override name = 'JobPayloadError';
  declare readonly issues: readonly StandardIssue[];

  constructor(message: string, issues: readonly StandardIssue[] = []) {
    super(message);
    // Not enumerable: `describeError` writes an error's own properties into `failed_jobs`, and an issue carries the value it rejected.
    Object.defineProperty(this, 'issues', { value: issues, enumerable: false });
  }
}

/** `userId: Invalid type: Expected number but received "x"` — issues as one line. */
export function describeIssues(issues: readonly StandardIssue[]): string {
  return issues
    .map((issue) => {
      const path = (issue.path ?? []).map((segment) => String(typeof segment === 'object' ? segment.key : segment)).join('.');

      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('; ');
}

/**
 * What an error reporter may be told about a payload that does not match a schema: the fields, never the values. The issues' text
 * quotes what was received (`Expected number but received "x"`), which for an encrypted job is the decrypted payload.
 */
export function schemaMismatch(job: string, issues: readonly StandardIssue[], what: 'data' | 'result' = 'data'): Error {
  // A key of a record is data (an email address): only what looks like a declared field name stays, else `*`.
  const segment = (key: unknown) =>
    typeof key === 'number' ? String(key) : /^[A-Za-z_$][\w$]{0,31}$/.test(String(key)) ? String(key) : '*';
  const paths = [
    ...new Set(
      issues.map(
        (issue) => (issue.path ?? []).map((part) => segment(typeof part === 'object' ? part.key : part)).join('.') || '(root)',
      ),
    ),
  ];

  return new Error(`The ${what} of ${job} does not match its schema (fields: ${paths.join(', ')}).`);
}

/** Whether a job's payload is encrypted: any truthy `static encrypted`, as the queue encrypts it. @internal */
export function isEncryptedJob(job: unknown): boolean {
  // Fails closed: anything with a truthy `encrypted` counts, whatever a JS caller passed; only null and primitives do not.
  return (
    job !== null && (typeof job === 'object' || typeof job === 'function') && Boolean((job as { encrypted?: unknown }).encrypted)
  );
}

/** What is said of a schema that threw on encrypted data: whose schema and the class of the error. Its text, stack and own properties can quote the data. */
export function schemaThrew(what: string, error: unknown): string {
  return `${what} threw (${thrownName(error)}). The error's text is left out: it can quote encrypted data.`;
}

/** Every rejection {@link checkEncrypted} made: `true` for issues, `false` for a schema that threw. Only issues are final. */
const refusals = new WeakMap<object, boolean>();

/** @internal Whether {@link checkEncrypted} rejected with this because the schema reported issues. */
export const isMismatch = (error: unknown): error is JobPayloadError => refusals.get(error as object) === true;

/** @internal Whether {@link checkEncrypted} made this error, so that its text shows no value. */
export const isRefusal = (error: unknown): error is JobPayloadError => refusals.has(error as object);

/**
 * Runs a schema on encrypted data and gives the checked value; rejects with a {@link JobPayloadError} for issues (`mismatch` words
 * them) and for a throw, then without the thrown error's text or a `cause`. The answer is read in here too: a getter or a path key of
 * it can throw with the value in its text.
 */
export async function checkEncrypted(
  schema: StandardSchemaV1,
  value: unknown,
  subject: string,
  mismatch: (issues: readonly StandardIssue[]) => string = (issues) => schemaMismatch(subject, issues).message,
): Promise<unknown> {
  let refused: JobPayloadError;

  try {
    const result = await schema['~standard'].validate(value);
    const { issues } = result;

    // Awaited in here: a promise or a `then` that the answer carries would else reject after the guard, with its own text.
    if (!issues) return await (result as { value: unknown }).value;
    refused = new JobPayloadError(mismatch(issues), issues);
    refusals.set(refused, true);
  } catch (error) {
    refused = new JobPayloadError(schemaThrew(`The static schema of ${subject}`, error));
    refusals.set(refused, false);
  }

  throw refused;
}

/** Validates a payload against a job's schema; the schema's output, or a {@link JobPayloadError}. */
export async function validatePayload(
  job: JobClass,
  payload: unknown,
  when: 'dispatch' | 'run',
  encrypted: boolean = isEncryptedJob(job),
): Promise<unknown> {
  // The issues quote the values, and the message reaches retries, `failed_jobs` and reporters (a dispatch often runs inside another
  // job): for an encrypted payload — as stored, or as the class declares it — the message names the fields only.
  if (encrypted) return checkEncrypted(job.schema, payload, job.job);
  const result = await job.schema['~standard'].validate(payload);

  if (result.issues) {
    const detail = describeIssues(result.issues);

    throw new JobPayloadError(
      when === 'dispatch'
        ? `The payload of ${job.job} does not match its schema: ${detail}`
        : `The payload no longer matches the schema of ${job.job}: ${detail}`,
      result.issues,
    );
  }

  return result.value;
}

/** The payload as the queue stores it: JSON — what a worker will see is checked now, at dispatch. */
export function toJson(job: JobClass, payload: unknown): unknown {
  return JSON.parse(toJsonText(job, payload));
}

/** The text of {@link toJson}; a `JobPayloadError` for a payload without a JSON form. */
export function toJsonText(job: JobClass, payload: unknown): string {
  let json: string | undefined;

  try {
    json = JSON.stringify(payload);
  } catch (error) {
    // What a `toJSON()` or a getter threw, and the property names of a cycle, are data.
    throw new JobPayloadError(
      isEncryptedJob(job)
        ? `The payload of ${job.job} cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).`
        : `The payload of ${job.job} cannot be stored as JSON: ${messageOf(error)}`,
    );
  }

  if (json === undefined)
    throw new JobPayloadError(`The payload of ${job.job} cannot be stored as JSON (it is ${typeof payload}).`);

  return json;
}

/** Seconds of a delay given as seconds or as a duration, at most 2147483647. */
export function delaySeconds(delay: Duration | undefined): number {
  if (delay === undefined) return 0;
  const seconds = durationToSeconds(delay);

  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_DELAY_SECONDS) {
    throw new QueueError(
      `A delay must be seconds from 0 to ${MAX_DELAY_SECONDS} (or a duration), not ${typeof delay === 'number' ? String(delay) : `a duration of ${seconds} seconds`}.`,
    );
  }

  return seconds;
}

export { PRIORITY_LIMIT };

/** A priority as dispatched: a whole number from -1000 to 1000, 0 when none is given. Throws a {@link QueueError} for anything else. */
export function priorityOf(priority: unknown): number {
  if (priority === undefined) return 0;
  if (typeof priority !== 'number' || !Number.isInteger(priority) || Math.abs(priority) > PRIORITY_LIMIT) {
    throw new QueueError(
      `A priority must be a whole number from -${PRIORITY_LIMIT} to ${PRIORITY_LIMIT}, not ${typeof priority === 'number' ? String(priority) : `a value of type ${priority === null ? 'null' : typeof priority}`}.`,
    );
  }

  return priority;
}

/** The priority a stored record carries: a whole number from -1000 to 1000 but 0; anything else is no priority. */
export function storedPriority(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value !== 0 && Math.abs(value) <= PRIORITY_LIMIT
    ? value
    : undefined;
}

/** A queued job, ready to run — or why it cannot. */
export type Prepared =
  | { readonly kind: 'ready'; readonly record: JobRecord; readonly job: JobClass; readonly payload: unknown }
  /**
   * Never runnable, by any worker: no job record, no version, a broken chain, an unreadable or forged payload — failed at once.
   * `identity`: what a payload that is no record still says about itself, to label the failure.
   */
  | {
      readonly kind: 'poison';
      readonly record: JobRecord | undefined;
      readonly reason: string;
      readonly identity?: RecordIdentity;
    }
  /**
   * Not runnable by this worker, perhaps by another: a newer record version, no class for this name in this app, a payload the
   * schema rejects (a rolling deploy). Put back untouched until a worker can read it — see {@link FOREIGN_LIMIT_SECONDS}.
   */
  | {
      readonly kind: 'foreign';
      readonly reason: string;
      readonly envelope: RecordEnvelope;
      readonly record: JobRecord | undefined;
      readonly issues?: readonly StandardIssue[];
    };

/** What every version of the record keeps in place: the fields a worker may read of a record it does not understand. */
export interface RecordEnvelope {
  readonly v: number;
  readonly uuid: string | undefined;
  readonly job: string | undefined;
  /** Epoch ms; undefined when the record carries none a worker can trust. */
  readonly dispatchedAt: number | undefined;
  /** Epoch ms from which it could be claimed (its delay, a chain's turn, a retry); undefined when it carries none. */
  readonly availableAt: number | undefined;
}

/** What a payload that is no readable record says about itself — read only to label its failure, never to run it. */
export interface RecordIdentity {
  readonly uuid?: string;
  readonly job?: string;
  /** Its unique lock, if it names a readable one: freed when the record fails. */
  readonly unique?: UniqueRecord;
}

const attempts = channels.tracing('queue.job');

/** In the context of a job: what the channels show of its errors and of what it does. */
function shownBy(record: JobRecord, job: unknown): { readonly shown: (error: unknown) => unknown } {
  const encrypted = record.encrypted === true || isEncryptedJob(job);

  return { shown: (error) => shownError(record.job, encrypted, error) };
}

/**
 * What the app's code is handed for `thrown`. Where `errorOf()` makes a new error of it, that one quotes what `thrown` holds, so
 * the framework shows it as it shows `thrown`. @internal
 */
export function handedError(record: JobRecord, job: unknown, thrown: unknown): Error {
  const error = errorOf(thrown);
  const reduce = shownBy(record, job).shown;

  if (error !== thrown) {
    const reduced = reduce(thrown);

    if (reduced !== thrown) showInstead(error, reduced as object);
  }

  return error;
}

/** What the worker or the `sync` connection tells the runner about one attempt. */
export interface RunAttempt {
  readonly attempt: number;
  readonly queue: string;
  readonly connection: string;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly retryAfterSeconds?: number;
  readonly holdSeconds?: number;
  readonly locks?: AttemptLocks;
  readonly started?: () => Promise<void>;
  readonly interruption?: (reason: unknown) => boolean;
  /** Where a failure of the cache after the work ran goes (the worker and the `sync` connection log it as a warning): required, so a lock that cannot be freed never goes unseen. */
  readonly bookkeeping: (error: unknown) => void;
  /** Reads a batch for `job.batch.get()`. Without it the job's batch reads as gone: a connection that keeps no batches has none to read. */
  readonly readBatch?: (id: string) => Promise<Batch | undefined>;
  /**
   * Reads whether the batch is cancelled for `job.batch.cancelled()`, from the state the gate reads: `true` or `false`, and `undefined` for a batch that is gone. A member of a batch that is gone counts as
   * cancelled (its gate would drop it), a continuation does not (it has no batch to be dropped from). Without it, as on a connection that keeps no batches, the answer is `false`.
   */
  readonly readCancelled?: (id: string) => Promise<boolean | undefined>;
  /** Queues jobs into the batch `id` for `job.batch.add()`, resolving with their ids. Without it the batch takes none: a connection that keeps no batches has nothing to add to. */
  readonly addToBatch?: (
    id: string,
    jobs: readonly PendingJob[],
    inherit: { readonly priority: number | undefined },
  ) => Promise<string[]>;
  /** Reads the children of the flow `id` for `job.children()`. Without it `children()` of a parent throws a `QueueError`: a connection that keeps no flows. */
  readonly readChildren?: (id: string) => Promise<readonly ChildOutcome[]>;
  /** Reads the results of the children of the flow `id` that ran `job`, in the order of the children, for `job.childResults()`. Without it `childResults()` of a parent throws a `QueueError`. */
  readonly readChildResults?: (id: string, job: JobClass) => Promise<unknown[]>;
}

/** What an attempt came to: the outcome the job chose through its `JobContext` (if any), and what became of its result. */
export interface Attempted {
  readonly requested: Requested | undefined;
  /** Whether `handle()` ran to its end: a middleware that returns without calling `next()` leaves it `false`. */
  readonly finished: boolean;
  /** The checked, enveloped result of a class with a `static result` whose `handle()` finished and chose no outcome. */
  readonly result: ResultWrite | undefined;
  /** Why the result cannot be kept: the job fails at once, with no retry. */
  readonly resultError: JobResultError | undefined;
}

/** The outcome a job chose through its `JobContext`, if any. */
export type Requested =
  | { readonly kind: 'discard'; readonly reason: string | undefined }
  | {
      readonly kind: 'release';
      readonly delay: number;
      readonly uncounted?: true;
      readonly reason?: 'rate-limited' | 'throttled';
    }
  | { readonly kind: 'fail'; readonly reason: string | Error };

/**
 * Turns a queued payload into a job to run, and runs it — shared by the worker and the `sync` connection: the class from
 * the registry, the payload decrypted (`static encrypted`) and checked against the schema again, then a fresh
 * container scope per attempt (like a request) with the job's log context.
 */
export class JobRunner {
  readonly #container: Container;
  readonly #registry: JobRegistry;
  readonly #cipher: () => Promise<PayloadCipher>;
  readonly #cache: CacheSource;

  /** `cache`: the app's cache, for `job.once` and middleware like `withoutOverlapping` (asked for only when used). */
  constructor(container: Container, registry: JobRegistry, cipher: () => Promise<PayloadCipher>, cache?: CacheSource) {
    this.#container = container;
    this.#registry = registry;
    this.#cipher = cipher;
    this.#cache =
      cache ??
      (() =>
        Promise.reject(
          new QueueSetupError("job.once() and job middleware need the app's cache — this runner was built without one."),
        ));
  }

  /** The app's cipher, for the results of encrypted jobs. */
  get cipher(): () => Promise<PayloadCipher> {
    return this.#cipher;
  }

  /** The jobs this runner knows, for the records of the jobs a member adds to its batch. */
  get registry(): JobRegistry {
    return this.#registry;
  }

  /** The cache this runner gives jobs (`job.once`, middleware). */
  get cache(): CacheSource {
    return this.#cache;
  }

  async prepare(payload: string): Promise<Prepared> {
    const parsed = parseRecord(payload);

    if (parsed.kind === 'invalid')
      return {
        kind: 'poison',
        record: undefined,
        reason: parsed.reason,
        ...(parsed.identity ? { identity: parsed.identity } : {}),
      };
    if (parsed.kind === 'foreign') {
      return {
        kind: 'foreign',
        reason: `The record is version ${parsed.envelope.v}, newer than this worker reads (${supportedVersions()}).`,
        envelope: parsed.envelope,
        record: undefined,
      };
    }

    const { record } = parsed;
    const job = this.#registry.get(record.job);

    if (!job) {
      return {
        kind: 'foreign',
        reason: `No job named "${record.job}" is registered in this app (a deploy in progress, or a module's jobs: [...] is missing it).`,
        envelope: envelopeOf(record),
        record,
      };
    }

    let data: unknown = record.data;

    if (isEncryptedJob(job) && !record.encrypted) {
      return {
        kind: 'poison',
        record,
        reason: `${record.job} takes an encrypted payload (static encrypted), but this one is plain — not queued by this app.`,
      };
    }

    if (record.encrypted) {
      if (typeof data !== 'string')
        return { kind: 'poison', record, reason: `The encrypted payload of ${record.job} is not a ciphertext.` };
      let plain: string;

      try {
        plain = await (await this.#cipher()).decrypt(data, cipherContext(record.job, record.v, record.uuid));
      } catch (error) {
        // Only a failed decryption is held; any other error is a fault of this worker and fails the record at once.
        const DecryptError = await import('@marmeon/encryption').then(
          (module) => module.DecryptError,
          () => undefined,
        );

        // The text is the Encrypter's own, which must not quote the plaintext; a missing key or provider has no other clue.
        if (DecryptError === undefined || !(error instanceof DecryptError))
          return {
            kind: 'poison',
            record,
            reason: `The encrypted payload of ${record.job} could not be read: ${messageOf(error)}`,
          };

        return {
          kind: 'foreign',
          reason: `The encrypted payload of ${record.job} cannot be decrypted with APP_KEY or APP_PREVIOUS_KEYS: a key this worker does not know yet (a rotation in progress), or not this app's.`,
          envelope: envelopeOf(record),
          record,
        };
      }

      try {
        data = JSON.parse(plain);
      } catch {
        // The parse error is left out: V8 quotes the plaintext in it.
        return { kind: 'poison', record, reason: `The encrypted payload of ${record.job} is not JSON after decryption.` };
      }
    }

    // `isEncryptedJob(job)` is defensive: a plain record for an encrypted class is poisoned above.
    const encrypted = isEncryptedJob(job) || record.encrypted === true;
    let checked: unknown;

    try {
      checked = await validatePayload(job, data, 'run', encrypted);
    } catch (error) {
      // For an encrypted payload only an error that is known to show no value passes with its text.
      const shown = !encrypted || isRefusal(error);

      // A newer release may have widened the schema (a new enum member): another worker may accept what this one rejects.
      return {
        kind: 'foreign',
        reason: shown ? messageOf(error) : schemaThrew(`The static schema of ${record.job}`, error),
        envelope: envelopeOf(record),
        record,
        ...(shown && isThrown(error, JobPayloadError) && error.issues.length > 0 ? { issues: error.issues } : {}),
      };
    }

    try {
      const unknown = await (
        job as { [TARGET_UNKNOWN]?: (container: Container, payload: unknown) => string | undefined | Promise<string | undefined> }
      )[TARGET_UNKNOWN]?.(this.#container, checked);

      if (unknown) return { kind: 'foreign', reason: unknown, envelope: envelopeOf(record), record };

      return { kind: 'ready', record, job, payload: checked };
    } catch (error) {
      // The hook runs schemas on the payload too: for an encrypted job even a JobPayloadError from it is replaced.
      return {
        kind: 'foreign',
        reason: encrypted ? schemaThrew(`The check whether this worker can run ${record.job}`, error) : messageOf(error),
        envelope: envelopeOf(record),
        record,
      };
    }
  }

  /**
   * Runs one attempt in its own container scope, with `{ job, jobId, attempt }` as the log context. Resolves with what
   * the job asked for through its context (`discard`, `release`, `fail`), if anything, and what became of its result; rejects with what it threw.
   * Traced on the `queue.job` channel while something listens.
   */
  run(prepared: Extract<Prepared, { kind: 'ready' }>, attempt: RunAttempt): Promise<Attempted> {
    if (!attempts.hasSubscribers || !this.#container.has(Application)) return this.#kept(prepared, attempt);
    const { record } = prepared;
    const message: QueueJobMessage = {
      ...messageBase(this.#container.make(Application)),
      job: record.job,
      jobId: record.uuid,
      queue: attempt.queue,
      connection: attempt.connection,
      attempt: attempt.attempt,
      ...(record.requestId === undefined ? {} : { originRequestId: record.requestId }),
      ...(record.traceparent === undefined ? {} : { traceparent: record.traceparent }),
      payload: prepared.payload,
      // `isEncryptedJob(prepared.job)` is defensive: a plain record for an encrypted class is poisoned before a job is prepared.
      encrypted: isEncryptedJob(prepared.job) || prepared.record.encrypted === true,
    };

    return trace(
      attempts,
      message,
      () => this.#kept(prepared, attempt),
      (ended, { requested, resultError }) => {
        if (resultError) {
          // A result that cannot be kept fails the job like a throw does.
          ended.outcome = 'failed';
          ended.error = resultError;

          return;
        }

        ended.outcome =
          requested === undefined
            ? 'done'
            : requested.kind === 'discard'
              ? 'discarded'
              : requested.kind === 'release'
                ? 'released'
                : 'failed';
      },
      shownBy(record, prepared.job).shown,
    );
  }

  /**
   * An attempt that cannot run — no class for its name (`unknown`), a payload that is not its job's (`poison`): `then` (the
   * worker's release or failure, with its log line) runs in the job's log context and, while something listens, as an attempt
   * on the `queue.job` channel that ends with `error` — so the devtools show it like any failed attempt, not only `failed_jobs`.
   */
  async unrunnable<T>(
    record: JobRecord,
    attempt: { readonly attempt: number; readonly queue: string; readonly connection: string },
    error: Error,
    then: () => Promise<T>,
  ): Promise<T> {
    const info = {
      job: record.job,
      jobId: record.uuid,
      attempt: attempt.attempt,
      ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
      ...(record.fromReporter ? { fromReporter: true as const } : {}),
      // By the class registered now too: a plain record for a class that took `static encrypted` since.
      ...shownBy(record, this.#registry.get(record.job)),
    };

    if (!attempts.hasSubscribers || !this.#container.has(Application)) return runWithJob(info, then);
    // Encrypted as queued, or by the class registered now (a plain record for a class that took `static encrypted` since).
    const encrypted = record.encrypted === true || isEncryptedJob(this.#registry.get(record.job));
    const message: QueueJobMessage = {
      ...messageBase(this.#container.make(Application)),
      job: record.job,
      jobId: record.uuid,
      queue: attempt.queue,
      connection: attempt.connection,
      attempt: attempt.attempt,
      ...(record.requestId === undefined ? {} : { originRequestId: record.requestId }),
      ...(record.traceparent === undefined ? {} : { traceparent: record.traceparent }),
      // As queued — not checked against any schema: shown only through the redactor, a ciphertext never.
      ...(encrypted ? { encrypted: true } : { payload: record.data }),
    };
    let result: { value: T } | undefined;

    try {
      await trace(
        attempts,
        message,
        () =>
          runWithJob(info, async () => {
            result = { value: await then() };
            throw error;
          }),
        undefined,
        info.shown,
      );
    } catch (thrown) {
      if (thrown !== error || !result) throw thrown;
    }

    return result!.value;
  }

  /** The context of one attempt; `request` takes what the job asks for through it (`discard`, `release`, `fail`). */
  #context(
    { record, job }: Extract<Prepared, { kind: 'ready' }>,
    attempt: RunAttempt,
    request: (requested: Requested) => void,
    running: () => boolean = () => false,
    asked: () => boolean = () => false,
  ): JobContext {
    const context: JobContext = {
      id: record.uuid,
      name: record.job,
      attempt: attempt.attempt,
      tries: record.tries,
      queue: attempt.queue,
      connection: attempt.connection,
      signal: attempt.signal,
      batch: batchOf(record, attempt),
      children: async () => (record.parentOf === undefined ? [] : childrenOf(record, attempt)),
      childResults: (async (results: JobClass) => {
        refuseWithoutResult(results);

        return record.parentOf === undefined ? [] : childResultsOf(record, attempt, results);
      }) as JobContext['childResults'],
      discard: (reason) => request({ kind: 'discard', reason }),
      release: (delay) => request({ kind: 'release', delay: delaySeconds(delay) }),
      fail: (reason) => request({ kind: 'fail', reason }),
      once: (key, fn, options = {}) =>
        runOnce(this.#cache, key, fn, {
          ...(options.for === undefined ? {} : { for: options.for }),
          lockSeconds: attempt.retryAfterSeconds ?? timeoutOf(job) + 60,
          ...(attempt.locks ? { locks: attempt.locks } : {}),
          warn: attempt.bookkeeping,
        }),
    };

    // Not in the public type; enumerable, so a middleware's `{ ...context.job }` keeps it.
    return Object.assign(context, {
      [JOB_REGISTRY]: this.#registry,
      [JOB_RELEASE_UNCOUNTED]: (delay: number, reason: 'rate-limited' | 'throttled') => {
        // Only a middleware that holds the job back may give the attempt back: not the job (it ran), and no other reason than the two the events name.
        if (running())
          throw new QueueError(
            'An attempt that has started its job cannot be given back without using it up: release it with job.release().',
          );
        if (reason !== 'rate-limited' && reason !== 'throttled')
          throw new QueueError(
            `An attempt is given back for the reason 'rate-limited' or 'throttled' only, not ${JSON.stringify(reason)}.`,
          );
        request({ kind: 'release', delay: delaySeconds(delay), uncounted: true, reason });
      },
      [JOB_ATTEMPT_STATE]: {
        token: {},
        ranClean: () => running() && !asked(),
        interrupted: () => attempt.signal.aborted && attempt.interruption?.(attempt.signal.reason) === true,
        warn: (error: unknown) => attempt.bookkeeping(error),
      } satisfies AttemptState,
      ...(attempt.locks ? { [JOB_LOCKS]: attempt.locks } : {}),
    });
  }

  /**
   * Calls the job's `failed(payload, error, job)` once the job has failed for good — in a fresh scope, outside any transaction, in the
   * job's log context. `discard`, `release` and `fail` of its context do nothing; `attempt.signal` is its `job.signal`. Rejects with what `failed()` (or building the job) throws:
   * the caller logs it, the failure itself is already recorded.
   */
  async failed(
    prepared: Extract<Prepared, { kind: 'ready' }>,
    attempt: Pick<
      RunAttempt,
      | 'attempt'
      | 'queue'
      | 'connection'
      | 'signal'
      | 'bookkeeping'
      | 'readBatch'
      | 'readCancelled'
      | 'readChildren'
      | 'readChildResults'
    >,
    error: unknown,
  ): Promise<void> {
    const { record, job, payload } = prepared;

    if (typeof (job.prototype as { failed?: unknown }).failed !== 'function') return;
    const context = this.#context(prepared, attempt, () => {});
    const cause = handedError(record, job, error);

    await outsideTransaction(() =>
      runWithJob(
        {
          job: record.job,
          jobId: record.uuid,
          attempt: attempt.attempt,
          ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
          ...(record.fromReporter ? { fromReporter: true as const } : {}),
          ...shownBy(record, job),
        },
        async () => {
          const instance = this.#container.createScope().make(job as never) as {
            failed(payload: unknown, error: Error, job: JobContext): unknown;
          };

          await instance.failed(payload, cause, context);
        },
      ),
    );
  }

  /**
   * {@link #run}, with the stand-in of what the job failed with registered before anyone outside the job gets hold of it: a wrapper of
   * `queue.job` gets it first, then listeners and subscribers, where no job says what may be shown. Never throws an error of its own.
   */
  async #kept(prepared: Extract<Prepared, { kind: 'ready' }>, attempt: RunAttempt): Promise<Attempted> {
    const { record, job } = prepared;
    // Both ways through `run()` come here, and the stand-in exists before the promise settles.
    // `isEncryptedJob(job)` is defensive: a plain record for an encrypted class is poisoned before a job is prepared.
    const keep = (error: unknown) => keepShown(record.job, record.encrypted === true || isEncryptedJob(job), error);

    try {
      const attempted = await this.#run(prepared, attempt);

      // A wrapper reads the reason in what the run resolves with.
      if (attempted.requested?.kind === 'fail') keep(attempted.requested.reason);

      return attempted;
    } catch (error) {
      keep(error);
      // The same object: `trace` and the wrappers tell the job's error by it.
      throw error;
    }
  }

  async #run(prepared: Extract<Prepared, { kind: 'ready' }>, attempt: RunAttempt): Promise<Attempted> {
    const { record, job, payload } = prepared;
    let requested: Requested | undefined;
    let returned: unknown;
    let finished = false;
    let result: ResultWrite | undefined;
    let resultError: JobResultError | undefined;
    let handling = false;
    const context = this.#context(
      prepared,
      attempt,
      (request) => {
        requested ??= request;
      },
      () => handling,
      () => requested !== undefined,
    );
    const middleware: readonly JobMiddleware[] = job.middleware ?? [];

    // A job is a boundary: it never runs inside a transaction that was open where it was dispatched or worked on.
    await outsideTransaction(() =>
      runWithJob(
        {
          job: record.job,
          jobId: record.uuid,
          attempt: attempt.attempt,
          ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
          ...(record.fromReporter ? { fromReporter: true as const } : {}),
          ...shownBy(record, job),
        },
        async () => {
          // One scope per attempt, like a request: scoped services (a Translator, a unit of work) start fresh each time.
          const scope = this.#container.createScope();
          const instance = scope.make(job as never) as { handle(payload: unknown, job: JobContext): unknown };
          // The job's middleware, first to last, around handle(): each may run the rest (`next()`) or end the attempt.
          const step = async (index: number): Promise<void> => {
            // The attempt may have ended meanwhile (its timeout, a stop, a claim lost during the await of a middleware): the next layer, and the
            // job, never start then. The worker gets this as the attempt's error.
            if (attempt.signal.aborted) throw attempt.signal.reason;
            const layer = middleware[index];

            if (!layer) {
              // The job starts here, after every middleware let it through: what a unique job waits for until `processing`.
              await attempt.started?.();
              // The claim may have been lost, or the timeout passed, while `started` waited for the cache: the job never starts then.
              if (attempt.signal.aborted) throw attempt.signal.reason;
              handling = true;
              returned = await instance.handle(payload, context);
              finished = true;

              return;
            }

            let called = false;
            const middlewareContext: JobMiddlewareContext = {
              payload,
              job: context,
              timeoutSeconds: timeoutOf(job),
              retryAfterSeconds: attempt.retryAfterSeconds,
              ...(attempt.holdSeconds === undefined ? {} : { holdSeconds: attempt.holdSeconds }),
              cache: this.#cache,
            };

            // `timeout` is `timeoutSeconds`: reading it throws instead of giving undefined.
            Object.defineProperty(middlewareContext, 'timeout', {
              get() {
                throw new QueueError('context.timeout is context.timeoutSeconds: a middleware reads the job timeout in seconds.');
              },
            });
            await layer.handle(middlewareContext, () => {
              if (called) throw new QueueError(`A middleware of ${record.job} called next() twice — the job would run twice.`);
              called = true;

              return step(index + 1);
            });
          };

          await step(0);
          // Still inside the attempt, so its timeout bounds a schema or a cipher that does not answer.
          if (finished && requested === undefined && job.result !== undefined) {
            try {
              result = await writeResult(
                prepared,
                returned,
                this.#cipher,
                (attempt.now ?? (() => this.#container.make(Clock).now()))(),
              );
            } catch (error) {
              if (!(error instanceof JobResultError)) throw error;
              resultError = error;
            }

            // A discard, release or failure that the job asked for while the result was checked ends the attempt: nothing is kept, nothing fails.
            if (requested !== undefined) {
              result = undefined;
              resultError = undefined;
            }
          }
        },
      ),
    );

    return { requested, finished, result, resultError };
  }
}

/** The version of the job record this release writes for an ordinary job. */
export const RECORD_VERSION = 1;

/** The version of a record that belongs to a batch or a flow (`batch`, `follows`, `parentOf`) — and of every link of its chain. */
export const COMPOSED_RECORD_VERSION = 2;

/** What `job.batch` is for a record: the batch it counts to, or the one it follows; `undefined` for any other job. */
function batchOf(
  record: JobRecord,
  attempt: Pick<RunAttempt, 'readBatch' | 'readCancelled' | 'addToBatch'>,
): JobContext['batch'] {
  const id = record.batch?.id ?? record.follows;

  if (id === undefined) return undefined;

  return {
    id,
    get: async () => attempt.readBatch?.(id),
    cancelled: async () => {
      if (attempt.readCancelled === undefined) return false;
      const cancelled = await attempt.readCancelled(id);

      // Gone: the gate drops a member of a batch that is gone, so a member that still runs stops; a continuation follows its batch, it does not count to it.
      return cancelled ?? record.batch !== undefined;
    },
    add: async (jobs) => {
      // A continuation runs once the jobs of its batch ran: adding then would reopen a batch whose `then` or `finally` is out already.
      if (record.batch === undefined)
        throw new QueueError(
          'Only a job that counts to a batch adds jobs to it: a then, catch or finally follows its batch and cannot.',
        );
      if (attempt.addToBatch === undefined)
        throw new QueueError('Jobs are added to a batch while its job runs, not from failed().');

      return attempt.addToBatch(record.batch.id, jobs as readonly PendingJob[], { priority: record.priority });
    },
  };
}

/** The class `childResults()` reads must keep a result: a `QueueError` for a class without `static result` and for a value that is no class, before anything is read. @internal */
export function refuseWithoutResult(job: unknown): void {
  if (typeof job !== 'function' || (job as Partial<JobClass>).result === undefined) {
    throw new QueueError(
      `${typeof job === 'function' ? job.name : 'This value'} keeps no result: add static result (a Standard Schema of what handle() returns) to its class.`,
    );
  }
}

/** What `job.children()` is for the parent of a flow: its connection's store reads them. */
async function childrenOf(record: JobRecord, attempt: Pick<RunAttempt, 'readChildren'>): Promise<readonly ChildOutcome[]> {
  if (attempt.readChildren === undefined)
    throw new QueueError('The children of a flow are read on a connection that keeps flows.');

  return attempt.readChildren(record.parentOf!);
}

/** What `job.childResults(Job)` is for the parent of a flow. */
async function childResultsOf(
  record: JobRecord,
  attempt: Pick<RunAttempt, 'readChildResults'>,
  job: JobClass,
): Promise<unknown[]> {
  if (attempt.readChildResults === undefined)
    throw new QueueError('The results of the children of a flow are read on a connection that keeps flows.');

  return attempt.readChildResults(record.parentOf!, job);
}

const QUEUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether a value is a lower-case UUID, as the queue writes ids. The ids of batches and flows are read only in this form. */
export function isQueueId(value: unknown): value is string {
  return typeof value === 'string' && QUEUE_ID.test(value);
}

/** How long a worker holds a record it cannot run before it gives up, measured from `dispatchedAt`. */
export const FOREIGN_LIMIT_SECONDS = 6 * 3600;

/** What a stored payload is to this worker. */
export type ParsedRecord =
  | { readonly kind: 'record'; readonly record: JobRecord }
  /** A version newer than any reader here: only the envelope was read. */
  | { readonly kind: 'foreign'; readonly envelope: RecordEnvelope }
  | { readonly kind: 'invalid'; readonly reason: string; readonly identity?: RecordIdentity };

type ReadResult = Extract<ParsedRecord, { kind: 'record' | 'invalid' }>;

/**
 * One reader per record version, each returning the record in the shape this release works with. A reader sees only objects
 * with a positive integer `v` equal to its key. A reader that maps a later version onto the v1 shape keeps the original `v` on
 * the record it returns: `cipherContext` binds an encrypted payload to it. @internal
 */
export const RECORD_READERS: Record<number, (value: Record<string, unknown>, depth?: number) => ReadResult> = {
  1: (record, depth = 0) => readCore(record, depth, 1),
  [COMPOSED_RECORD_VERSION]: readV2,
};

const NOT_A_RECORD = 'The payload is not a job record (expected JSON with "job" and "data").';
const NO_VERSION = withCode(
  'Q1',
  'The record was queued by a release before job records carried a version — it cannot run; see docs/queues.md#deploying-while-jobs-wait.',
);

function supportedVersions(): string {
  return Object.keys(RECORD_READERS).join(', ');
}

function newestVersion(): number {
  return Math.max(...Object.keys(RECORD_READERS).map(Number));
}

/**
 * A stored payload as a job record, or why it is none: `foreign` when its version is newer than any reader here (never
 * interpreted — a newer release may have added a field that restricts the job), `invalid` when it has no version, one
 * that is no longer read, or cannot be read at all (a broken link of its chain included).
 */
export function parseRecord(payload: string): ParsedRecord {
  let value: unknown;

  try {
    value = JSON.parse(payload);
  } catch {
    return { kind: 'invalid', reason: NOT_A_RECORD };
  }

  const read = readRecord(value, 0);

  if (read.kind !== 'invalid' || typeof value !== 'object' || value === null || Array.isArray(value)) return read;
  const identity = identityOf(value as Record<string, unknown>);

  return identity ? { ...read, identity } : read;
}

/** The id, name and unique lock a payload claims, as far as they are plainly readable. */
function identityOf(object: Record<string, unknown>): RecordIdentity | undefined {
  const unique = uniqueOf(object.unique);
  const identity = {
    ...(typeof object.uuid === 'string' && object.uuid ? { uuid: object.uuid } : {}),
    ...(typeof object.job === 'string' ? { job: object.job } : {}),
    ...(unique ? { unique } : {}),
  };

  return Object.keys(identity).length > 0 ? identity : undefined;
}

/** The deepest chain nesting a record may have — a bound on the recursion, far above anything the queue writes. */
const MAX_CHAIN_DEPTH = 1000;

/** The longest a record may be held: a dispatch time further ahead than this is a wrong clock or a forged record. */
export const CLOCK_SKEW_MS = 5 * 60_000;

function readRecord(value: unknown, depth: number): ParsedRecord {
  if (depth > MAX_CHAIN_DEPTH)
    return { kind: 'invalid', reason: `The record's chain is nested deeper than ${MAX_CHAIN_DEPTH} links.` };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { kind: 'invalid', reason: NOT_A_RECORD };
  const object = value as Record<string, unknown>;
  const version = object.v;

  if (version === undefined)
    return typeof object.job === 'string' && 'data' in object
      ? { kind: 'invalid', reason: NO_VERSION }
      : { kind: 'invalid', reason: NOT_A_RECORD };
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    return {
      kind: 'invalid',
      reason: `The record's version (v) is ${JSON.stringify(version)}, not a positive integer — it cannot run.`,
    };
  }

  const reader = Object.hasOwn(RECORD_READERS, version) ? RECORD_READERS[version] : undefined;

  if (reader) return reader(object, depth);
  if (version > newestVersion()) {
    return {
      kind: 'foreign',
      envelope: {
        v: version,
        uuid: typeof object.uuid === 'string' && object.uuid ? object.uuid : undefined,
        job: typeof object.job === 'string' ? object.job : undefined,
        dispatchedAt: timeOf(object.dispatchedAt),
        availableAt: timeOf(object.availableAt),
      },
    };
  }

  return {
    kind: 'invalid',
    reason: `The record's version (${version}) is older than this release reads (${supportedVersions()}) — it cannot run.`,
  };
}

function timeOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function envelopeOf(record: JobRecord): RecordEnvelope {
  return {
    v: record.v,
    uuid: record.uuid,
    job: record.job,
    dispatchedAt: timeOf(record.dispatchedAt),
    availableAt: timeOf(record.availableAt),
  };
}

/** The fields of a batch or a flow as a record carries them, checked: the one rule the reader and the writer share. */
export function checkComposition(fields: { readonly batch?: unknown; readonly follows?: unknown; readonly parentOf?: unknown }):
  | {
      readonly ok: true;
      readonly batch?: { readonly id: string; readonly member: string };
      readonly follows?: string;
      readonly parentOf?: string;
    }
  | { readonly ok: false; readonly reason: string } {
  const { batch, follows, parentOf } = fields;
  let member: { readonly id: string; readonly member: string } | undefined;

  if (batch !== undefined) {
    const value =
      typeof batch === 'object' && batch !== null && !Array.isArray(batch) ? (batch as Record<string, unknown>) : undefined;

    if (!value || !isQueueId(value.id))
      return { ok: false, reason: 'The record\'s "batch" has no readable id — it would run outside its batch.' };
    if (!isQueueId(value.member))
      return { ok: false, reason: 'The record\'s "batch" has no readable member — it would run outside its batch.' };
    member = { id: value.id, member: value.member };
  }

  if (follows !== undefined && !isQueueId(follows)) return { ok: false, reason: 'The record\'s "follows" is not a batch id.' };
  if (parentOf !== undefined && !isQueueId(parentOf)) return { ok: false, reason: 'The record\'s "parentOf" is not a flow id.' };
  if (follows !== undefined && parentOf !== undefined)
    return {
      ok: false,
      reason: 'The record names both "follows" and "parentOf" — it cannot follow a batch and be the parent of a flow.',
    };

  return {
    ok: true,
    ...(member ? { batch: member } : {}),
    ...(follows === undefined ? {} : { follows: follows as string }),
    ...(parentOf === undefined ? {} : { parentOf: parentOf as string }),
  };
}

/** Version 2: version 1 and the fields of a batch or a flow. A field that is there and unreadable makes the record invalid — it would run outside its batch. */
function readV2(record: Record<string, unknown>, depth = 0): ReadResult {
  // An encrypted payload of version 2 is bound to the record's id: one that is missing or unreadable is never replaced by an invented one.
  if (!isQueueId(record.uuid))
    return { kind: 'invalid', reason: 'The record has no id that is a lowercase UUID — its payload is bound to it.' };
  const read = readCore(record, depth, COMPOSED_RECORD_VERSION);

  if (read.kind !== 'record') return read;
  const checked = checkComposition(record);

  if (!checked.ok) return { kind: 'invalid', reason: checked.reason };
  const { ok: _ok, ...fields } = checked;

  return { kind: 'record', record: { ...read.record, ...fields } };
}

function readCore(record: Record<string, unknown>, depth: number, version: number): ReadResult {
  if (typeof record.job !== 'string' || !('data' in record)) return { kind: 'invalid', reason: NOT_A_RECORD };
  const tries = Number.isInteger(record.tries) && (record.tries as number) >= 1 ? (record.tries as number) : 1;
  const backoff =
    Array.isArray(record.backoff) && record.backoff.every((delay) => typeof delay === 'number' && delay >= 0)
      ? (record.backoff as number[])
      : [];
  let chain: JobRecord[] | undefined;

  if (Array.isArray(record.chain) && record.chain.length > 0) {
    chain = [];
    // A link is read with its own version, also a version 2 link under a version 1 head: the writer keeps one version per chain, and
    // refusing a mix would turn a record that is held into one that fails.
    for (const [index, link] of record.chain.entries()) {
      const read = readRecord(link, depth + 1);

      if (read.kind !== 'record') {
        // A chain that silently lost a link would run the rest without it.
        return {
          kind: 'invalid',
          reason: `Link ${index + 1} of the record's chain cannot be read — ${read.kind === 'invalid' ? withoutCode(read.reason) : `it is version ${read.envelope.v}`}`,
        };
      }

      chain.push(read.record);
    }
  }

  const unique = uniqueOf(record.unique);
  const { exceptions } = record;
  const priority = storedPriority(record.priority);

  return {
    kind: 'record',
    record: {
      v: version,
      uuid: typeof record.uuid === 'string' && record.uuid ? record.uuid : crypto.randomUUID(),
      job: record.job,
      data: record.data,
      ...(record.encrypted === true ? { encrypted: true as const } : {}),
      tries,
      backoff,
      dispatchedAt: typeof record.dispatchedAt === 'number' ? record.dispatchedAt : 0,
      ...(timeOf(record.availableAt) === undefined ? {} : { availableAt: timeOf(record.availableAt)! }),
      ...(typeof exceptions === 'number' && Number.isSafeInteger(exceptions) && exceptions >= 0 ? { exceptions } : {}),
      // Anything but a whole number in range is dropped: the job then queues with no priority, never at a made-up place.
      ...(priority === undefined ? {} : { priority }),
      ...(unique ? { unique } : {}),
      ...(chain ? { chain } : {}),
      ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
      ...(typeof record.traceparent === 'string' ? { traceparent: record.traceparent } : {}),
      ...(record.fromReporter === true ? { fromReporter: true as const } : {}),
      // An outcome this release does not know counts as a failure: the gate then keeps the entry instead of skipping a job that may never have succeeded.
      ...(record.outcome === undefined
        ? {}
        : { outcome: record.outcome === 'succeeded' ? ('succeeded' as const) : ('failed' as const) }),
    },
  };
}

/** The unique lock of a record. An `until` this release does not know counts as `done`: the lock then holds longer, never shorter. */
function uniqueOf(value: unknown): UniqueRecord | undefined {
  const unique = value as Partial<UniqueRecord> | undefined;

  if (
    typeof unique !== 'object' ||
    unique === null ||
    typeof unique.lock !== 'string' ||
    typeof unique.key !== 'string' ||
    typeof unique.for !== 'number' ||
    !(unique.for > 0)
  )
    return undefined;

  return { lock: unique.lock, key: unique.key, for: unique.for, until: unique.until === 'processing' ? 'processing' : 'done' };
}

/** The next job of a record's chain, as the queue stores it — carrying the rest of the chain; undefined at its end. */
export function nextInChain(record: JobRecord, now: number): string | undefined {
  const [next, ...rest] = record.chain ?? [];

  if (!next) return undefined;
  const { chain: _ignored, ...link } = next;

  // It becomes claimable now — a worker that cannot read it counts its time held from here, not from the chain's dispatch.
  return JSON.stringify(rest.length > 0 ? { ...link, availableAt: now, chain: rest } : { ...link, availableAt: now });
}
