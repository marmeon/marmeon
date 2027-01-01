import type { Duration, StandardIssue } from '@marmeon/core';
import { messageOf } from '@marmeon/core/internal';
import { isCompositionId } from './composition.ts';
import type { QueueComposition, ResultWrite, StoredResult } from './driver.ts';
import type { JobClass } from './job.ts';
import { MAX_DELAY_SECONDS, QueueError, spanSeconds } from './registry.ts';
import { describeIssues, isEncryptedJob, schemaMismatch, schemaThrew, type PayloadCipher, type Prepared } from './runner.ts';
import { longTimeout, sleep } from './timers.ts';

/** The version of the envelope a stored result is wrapped in; written by this release. */
export const RESULT_VERSION = 1;

/** The most a stored result may take: the UTF-8 bytes of its envelope (the ciphertext, for an encrypted class). */
export const MAX_RESULT_BYTES = 65_536;

/** How long a result can be read when the class sets no `resultFor`: a day. */
export const DEFAULT_RESULT_SECONDS = 86_400;

/** A result that cannot be kept, or no longer matches what is read: more than 64 KiB, no JSON, or rejected by the job's `static result` — or a stored result of a flow's child that cannot be read. See `docs/queues.md#job-results`. */
export class JobResultError extends QueueError {
  override name = 'JobResultError';
  declare readonly issues: readonly StandardIssue[];

  constructor(message: string, issues: readonly StandardIssue[] = []) {
    super(message);
    // Not enumerable: a failed job's record serializes the own properties of its error, and an issue carries the value it rejected.
    Object.defineProperty(this, 'issues', { value: issues, enumerable: false });
  }
}

/** What an encrypted result is bound to: the job's name, its id and the envelope's version — a ciphertext cannot be moved to another job or to another run of the same class, nor read under another meaning. */
export const resultContext = (name: string, id: string, version: number = RESULT_VERSION) =>
  `queue-result:v${version}:${name}:${id}`;

/** What a reader needs besides the stored envelope. */
interface ReadDeps {
  readonly cipher: () => Promise<PayloadCipher>;
  /** A line for the log: never a value of the result. */
  readonly warn: (message: string) => void;
}

/** What a reader gives back: the value, or `undefined` for an envelope that is no result of this job. */
type Read = { readonly value: unknown } | undefined;

/**
 * One reader per envelope version, each given an object whose `v` is its key. A version without a reader (a later release's) is never read.
 * @internal
 */
export const RESULT_READERS: Record<
  number,
  (envelope: Record<string, unknown>, job: JobClass, id: string, deps: ReadDeps) => Promise<Read>
> = {
  1: readV1,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The check a result passes before it is written and after it is read: the job's `static result`. `encrypted` is whether the value was
 * encrypted — as stored, or as the class declares it: then neither an issue's values nor a thrown error's text are shown. @internal
 */
export async function validateResult(job: JobClass, json: unknown, encrypted: boolean = isEncryptedJob(job)): Promise<unknown> {
  if (encrypted) return checkEncryptedResult(job, json);
  const outcome = await job.result!['~standard'].validate(json);

  if (outcome.issues) {
    throw new JobResultError(
      `The result of ${job.job} does not match its static result: ${describeIssues(outcome.issues)}`,
      outcome.issues,
    );
  }

  return outcome.value;
}

/**
 * The same for a result that is encrypted — as stored, or as the class declares it (a class may have dropped `static encrypted` since
 * the result was written). The answer is read inside the guard: a getter or a path key of it can throw with the value in its text.
 */
async function checkEncryptedResult(job: JobClass, json: unknown): Promise<unknown> {
  let refused: QueueError;

  try {
    const outcome = await job.result!['~standard'].validate(json);
    const { issues } = outcome;

    // Awaited in here: a promise or a `then` that the answer carries would else reject after the guard, with its own text.
    if (!issues) return await (outcome as { value: unknown }).value;
    // The issues quote the values: the message names the fields only.
    refused = new JobResultError(schemaMismatch(job.job, issues, 'result').message, issues);
  } catch (error) {
    // Not a `JobResultError`, which would end the retries: a check that lost its database keeps them.
    refused = new QueueError(schemaThrew(`The static result of ${job.job}`, error));
  }

  throw refused;
}

/** The JSON a result is stored as: a {@link JobResultError} for a value that has none (a cycle, a BigInt, `undefined`). `quiet` keeps the engine's message, which quotes property paths, out of the error. @internal */
export function resultToJson(job: JobClass, returned: unknown, quiet: boolean): string {
  let json: string | undefined;

  try {
    json = JSON.stringify(returned);
  } catch (error) {
    // The engine's message quotes property paths, which are data; an encrypted job keeps them out of errors and logs.
    throw new JobResultError(
      `The result of ${job.job} cannot be stored as JSON${quiet ? ' (a cycle, a BigInt or a throwing toJSON())' : `: ${messageOf(error)}`}.`,
    );
  }

  if (json === undefined)
    throw new JobResultError(`The result of ${job.job} cannot be stored as JSON (handle() returned ${typeof returned}).`);

  return json;
}

/** Refuses a stored text of more than {@link MAX_RESULT_BYTES} UTF-8 bytes with a {@link JobResultError}. @internal */
/** @internal The stored envelope of a result that is not encrypted, around its JSON. */
export function plainEnvelope(json: string): string {
  return `{"v":${RESULT_VERSION},"data":${json}}`;
}

export function checkResultSize(job: JobClass, text: string): void {
  const bytes = Buffer.byteLength(text, 'utf8');

  if (bytes > MAX_RESULT_BYTES)
    throw new JobResultError(
      `The result of ${job.job} takes ${bytes} bytes; a result may take at most ${MAX_RESULT_BYTES}. Keep an id or a link and store the rest elsewhere.`,
    );
}

/**
 * What `handle()` returned, as the store keeps it: checked against the job's `static result`, as JSON, within {@link MAX_RESULT_BYTES}, wrapped in a
 * versioned envelope (encrypted with `static encrypted`). Throws a {@link JobResultError} for what a retry would not change. The class must have a `static result`.
 * @internal
 */
export async function writeResult(
  prepared: Pick<Extract<Prepared, { kind: 'ready' }>, 'record' | 'job'>,
  returned: unknown,
  cipher: () => Promise<PayloadCipher>,
  now: number,
): Promise<ResultWrite> {
  const { record, job } = prepared;
  // Errors name no values when the job was queued encrypted or its class is: a deploy may have dropped `static encrypted` while it waited.
  // Whether the result is stored encrypted follows the class alone.
  const quiet = isEncryptedJob(job) || record.encrypted === true;
  const json = resultToJson(job, returned, quiet);

  // A value that is too big is refused before it is checked or encrypted.
  checkResultSize(job, json);
  // What a reader will see: the JSON, not the value as it was returned.
  await validateResult(job, JSON.parse(json), quiet);
  let value: string;

  if (isEncryptedJob(job)) {
    let ciphertext: string;

    try {
      ciphertext = await (await cipher()).encrypt(json, resultContext(job.job, record.uuid));
    } catch (error) {
      throw new JobResultError(`The result of ${job.job} could not be encrypted: ${messageOf(error)}`);
    }

    value = JSON.stringify({ v: RESULT_VERSION, encrypted: true, data: ciphertext });
  } else {
    value = plainEnvelope(json);
  }

  checkResultSize(job, value);
  const seconds = job.resultFor === undefined ? DEFAULT_RESULT_SECONDS : (spanSeconds(job.resultFor) ?? DEFAULT_RESULT_SECONDS);

  return { id: record.uuid, job: job.job, value, expiresAt: now + Math.round(seconds * 1000) };
}

async function readV1(envelope: Record<string, unknown>, job: JobClass, id: string, { cipher, warn }: ReadDeps): Promise<Read> {
  if (!Object.hasOwn(envelope, 'data')) return undefined;
  let data = envelope.data;

  if (envelope.encrypted === true) {
    if (typeof data !== 'string') return undefined;
    let plain: string;

    try {
      plain = await (await cipher()).decrypt(data, resultContext(job.job, id, 1));
    } catch (error) {
      // Only a ciphertext that does not belong here is no result; any other error (no key, no Encrypter) is the app's to see.
      const DecryptError = await import('@marmeon/encryption').then(
        (module) => module.DecryptError,
        () => undefined,
      );

      if (DecryptError !== undefined && error instanceof DecryptError) return undefined;
      throw error;
    }

    try {
      data = JSON.parse(plain);
    } catch {
      return undefined;
    }
  } else if (isEncryptedJob(job)) {
    warn(`The stored result of ${job.job} is not encrypted, but the class is (static encrypted): it is not returned.`);

    return undefined;
  }

  return { value: await validateResult(job, data, envelope.encrypted === true || isEncryptedJob(job)) };
}

/**
 * A stored result as `queue.result()` gives it: `undefined` when it belongs to another job, is of a later envelope version, is plain for an encrypted
 * class (with a warning), or cannot be decrypted under this job's context. Throws a {@link JobResultError} when what it holds no longer matches the schema.
 * @internal
 */
export async function readResult(job: JobClass, id: string, stored: StoredResult, deps: ReadDeps): Promise<Read> {
  // The id is checked first: an envelope of another run is never decrypted under this id.
  if (
    stored.id !== id ||
    stored.job !== job.job ||
    typeof stored.value !== 'string' ||
    Buffer.byteLength(stored.value, 'utf8') > MAX_RESULT_BYTES
  )
    return undefined;
  let envelope: unknown;

  try {
    envelope = JSON.parse(stored.value);
  } catch {
    return undefined;
  }

  if (!isObject(envelope) || !Number.isInteger(envelope.v) || !Object.hasOwn(RESULT_READERS, envelope.v as number))
    return undefined;

  return RESULT_READERS[envelope.v as number]!(envelope, job, id, deps);
}

/** Reads the result of the job `id` from a store: an id that is no UUID never reaches it. @internal */
export async function fetchResult(store: QueueComposition, job: JobClass, id: string, deps: ReadDeps): Promise<Read> {
  if (!isCompositionId(id)) return undefined;
  const stored = await store.result(id);

  return stored === undefined ? undefined : readResult(job, id, stored, deps);
}

/** How `queue.result()` is asked: `wait` polls for a result a job has yet to write, at most that long or until `signal` aborts. */
export interface JobResultOptions {
  /** The connection to read from: this, else the job class's `static connection`, else the default. */
  readonly connection?: string;
  /** How long to look for a result that is not there yet (seconds above 0, or a duration). Default: look once. */
  readonly wait?: Duration;
  /** Ends a `wait` early: the call resolves with `undefined`. */
  readonly signal?: AbortSignal;
}

/** The seconds of `wait`: a span above 0, at most 2147483647; anything else is a `QueueError`. @internal */
export function waitSeconds(wait: Duration | undefined): number | undefined {
  if (wait === undefined) return undefined;
  const seconds = spanSeconds(wait);

  if (seconds === undefined || seconds <= 0 || seconds > MAX_DELAY_SECONDS) {
    throw new QueueError(
      `wait must be seconds above 0 and at most ${MAX_DELAY_SECONDS} (or a duration like { seconds: 5 }), not ${typeof wait === 'number' ? String(wait) : 'another value'}.`,
    );
  }

  return seconds;
}

/**
 * `promise`, or `undefined` as soon as `ms` pass or `signal` aborts — whichever comes first; the timer and the listener end with it. What the
 * promise brings after that, a value or an error, is dropped.
 */
function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<{ readonly value: T } | undefined> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      // The look runs on: what it brings is dropped, a rejection too (unhandled, it would end the process).
      promise.catch(() => {});

      return resolve(undefined);
    }

    let settled = false;
    const finish = (end: () => void): void => {
      if (settled) return;
      settled = true;
      timer.clear();
      signal?.removeEventListener('abort', stop);
      end();
    };
    const stop = (): void => finish(() => resolve(undefined));
    const timer = longTimeout(stop, ms);

    signal?.addEventListener('abort', stop, { once: true });
    promise.then(
      (value) => finish(() => resolve({ value })),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** The least time a look gets, also when the wait is nearly over: a look at its very end still reads a result that is there. */
const LOOK_MS = 50;

/**
 * The first look, and again after 50 ms, 100 ms, 200 ms … up to a second, until `seconds` have passed or `signal` aborts. With `seconds`, a look
 * that has not answered by then (or within {@link LOOK_MS}, when less is left) ends the call too: a store or a schema that is slow or never
 * settles cannot hold it past its wait. @internal
 */
export async function pollResult(
  look: () => Promise<Read>,
  seconds: number | undefined,
  signal: AbortSignal | undefined,
): Promise<Read> {
  if (seconds === undefined) return look();
  const end = performance.now() + seconds * 1000;
  let pause = 50;

  for (;;) {
    if (signal?.aborted) return undefined;
    const looked = await within(look(), Math.max(LOOK_MS, end - performance.now()), signal);

    if (looked === undefined) return undefined;
    if (looked.value !== undefined) return looked.value;
    const left = end - performance.now();

    if (left <= 0) return undefined;
    await sleep(Math.min(pause, left), signal);
    pause = Math.min(pause * 2, 1000);
  }
}
