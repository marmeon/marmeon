import { durationToSeconds, type Duration } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import type { JobClass } from './job.ts';

/** The queue is set up wrongly: a job without a name, a name used twice, a timeout the connection cannot hold … — said at startup. */
export class QueueSetupError extends Error {
  override name = 'QueueSetupError';
}

/** A job could not be dispatched — its payload does not match its schema, or the job is not registered. */
export class QueueError extends Error {
  override name = 'QueueError';
}

/** `auth.send-welcome-mail`, `billing:invoice.send` — lower case, digits, and `.`, `-`, `_`, `:` between parts. */
const NAME = /^[a-z0-9]+(?:[.:_-][a-z0-9]+)*$/;

/**
 * @internal A per-job key that names the lock of another registered job: `job` is the job the key belongs to, `other` the job whose
 * lock it meets, `key` the key and `kind` where it came from (`unique` for a dispatch's unique key, `overlap` for the key of
 * `withoutOverlapping()`). A `QueueError`, so a caller that catches that class keeps working; the scheduler tells it apart by class, and by `kind`, `job` and `key` from a refusal raised inside a sync run.
 */
export class JobKeyLockError extends QueueError {
  override name = 'JobKeyLockError';
  readonly job: string;
  readonly other: string;
  /** Not enumerable: a key can carry user data (`daily:${email}`), and a failed job's record or a log line serializes the own properties of its error. */
  declare readonly key: string;
  readonly kind: 'unique' | 'overlap';
  constructor(message: string, job: string, other: string, key: string, kind: 'unique' | 'overlap') {
    super(message);
    this.job = job;
    this.other = other;
    Object.defineProperty(this, 'key', { value: key });
    this.kind = kind;
  }
}

/** Names under `marmeon.` belong to the framework's own jobs (queued mails and listeners). */
export const FRAMEWORK_PREFIX = 'marmeon.';

/**
 * @internal Registers the `static [providerJobs]` of a provider (`provider MediaServiceProvider`), never as framework jobs.
 * Listing a registered class here changes nothing (a module and a provider, a provider twice).
 */
export let addFromProvider: (registry: JobRegistry, jobs: readonly JobClass[], source: string) => JobRegistry;

/** @internal The source of `job` when it came from a provider's static, for the messages that name a source only then; `undefined` for any other registry. */
export let providerSourceOf: (registry: JobRegistry, job: JobClass) => string | undefined;

/**
 * Which job class has which name — from the modules' `jobs: [...]` and the providers' `static [providerJobs]`. The worker finds a
 * job's class here, so a job that is not registered cannot run: dispatching it is an error, and a name used twice fails the start.
 * See `docs/package-commands.md#jobs`.
 */
export class JobRegistry {
  readonly #jobs = new Map<string, { readonly job: JobClass; readonly source: string; readonly provider: boolean }>();

  /** @internal Registers job classes; `source` names where they come from in errors (`module auth`). */
  add(jobs: readonly JobClass[], source: string, options: { framework?: boolean } = {}): this {
    return this.#register(jobs, source, options.framework === true, false);
  }

  #register(jobs: readonly JobClass[], source: string, framework: boolean, provider: boolean): this {
    for (const job of jobs) {
      const name = checkJobClass(job, source, provider);

      if (name.startsWith(FRAMEWORK_PREFIX) && !framework) {
        throw new QueueSetupError(
          withCode(
            'Q4',
            `${provider ? nameOf(job) : job.name} (${source}) is named "${name}" — names under "${FRAMEWORK_PREFIX}" belong to the framework. Choose another static job.`,
          ),
        );
      }

      const existing = this.#jobs.get(name);

      if (existing && existing.job !== job) {
        const safe = provider || existing.provider;

        throw new QueueSetupError(
          withCode(
            'Q4',
            `Two jobs are named "${name}": ${safe ? nameOf(existing.job) : existing.job.name} (${existing.source}) and ${safe ? nameOf(job) : job.name} (${source}). A job's name is how the queue finds its class — give each its own static job.` +
              (safe ? ' Two classes with one name also come from an app that loads two copies of one package.' : ''),
          ),
        );
      }

      // A class listed again takes the new source (a duplicate names the last list), unless a provider's static is either of the two.
      if (!existing || (!provider && !existing.provider)) this.#jobs.set(name, { job, source, provider });
    }

    return this;
  }

  get(name: string): JobClass | undefined {
    return this.#jobs.get(name)?.job;
  }

  /** Whether exactly this class is registered under its name. */
  has(job: JobClass): boolean {
    return this.#jobs.get(job.job)?.job === job;
  }

  all(): JobClass[] {
    return [...this.#jobs.values()].map((entry) => entry.job);
  }

  // The two functions below read what only the class may: they are no members of it.
  static {
    addFromProvider = (registry, jobs, source) => registry.#register(jobs, source, false, true);
    providerSourceOf = (registry, job) => {
      // An object that is no JobRegistry (an app's own stand-in) has no origins: its messages say what they say for a module's job.
      if (typeof registry !== 'object' || registry === null || !(#jobs in registry)) return undefined;
      const entry = registry.#jobs.get(job.job);

      return entry?.job === job && entry.provider ? entry.source : undefined;
    };
  }
}

/** @internal A class's or provider's name for a message: a non-empty string `name`, else `fallback` — never a symbol, a method or its source. */
export function nameOf(value: object, fallback = '(unnamed class)'): string {
  const { name } = value as { readonly name?: unknown };

  return typeof name === 'string' && name !== '' ? name : fallback;
}

/** What a value is, for a message: never the value itself, which may be a secret or a class's source. */
export function kindOf(value: unknown): string {
  return value === null ? 'null' : typeof value;
}

/**
 * What a value is, in words for a message (`a list`, `an object`, `null`): never the value, which may hold personal data.
 * @internal
 */
export function describeKind(value: unknown): string {
  return Array.isArray(value)
    ? 'a list'
    : value === null
      ? 'null'
      : value === undefined
        ? 'undefined'
        : `${typeof value === 'object' ? 'an' : 'a'} ${typeof value}`;
}

/** What to say of a value that is no span above zero — never the value of an object, which may hold a secret. */
function notSpan(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object' && value !== null)
    return 'a duration with other parts than days, hours, minutes, seconds and milliseconds, or with a part that is no number, or that adds up to 0 or less';

  return `a value of type ${kindOf(value)}`;
}

/**
 * The longest job name the queue accepts, in characters (`failed_jobs.job`, `job_results.job` and the member rows of batches hold 255). A name has only ASCII letters, digits and `. - _ :`,
 * so a character, a UTF-16 unit and a byte are the same, and the count is exact for each column. @internal
 */
export const MAX_JOB_NAME_LENGTH = 255;

/** The job's name, after checking the class has what a job needs. */
export function checkJobClass(job: JobClass, source: string, provider = false): string {
  // Safe names and the source go to a provider's job only: any other job's messages have their own wording.
  if (provider && typeof job !== 'function')
    throw new QueueSetupError(withCode('Q4', `${source} lists a value of type ${kindOf(job)} as a job, but it is not a class.`));
  const label = provider ? nameOf(job) : typeof job === 'function' && job.name ? job.name : String(job);

  if (typeof job !== 'function')
    throw new QueueSetupError(withCode('Q4', `${source} lists ${label} as a job, but it is not a class.`));
  // Built only after `job.job` is known to be a string.
  const where = () => (provider ? ` (${job.job}, ${source})` : '');

  if (typeof job.job !== 'string' || !NAME.test(job.job)) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label} (${source}) needs a stable name: static job = 'module.what-it-does' (lower case; letters, digits and . - _ : between parts) — never the class name, which changes with refactoring.` +
          (typeof job.job === 'string' ? ` "${job.job}" is not one.` : ''),
      ),
    );
  }

  if (job.job.length > MAX_JOB_NAME_LENGTH) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label} (${source}) has a name that is too long: static job is at most ${MAX_JOB_NAME_LENGTH} characters, but this one has ${job.job.length} (the failed jobs and the results of a job keep its name in ${MAX_JOB_NAME_LENGTH}). Shorten it.`,
      ),
    );
  }

  if (typeof job.schema?.['~standard']?.validate !== 'function') {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label} (${job.job}, ${source}) needs static schema — a Standard Schema of its payload, e.g. v.object({ userId: v.number() }).`,
      ),
    );
  }

  if (typeof job.prototype?.handle !== 'function')
    throw new QueueSetupError(withCode('Q4', `${label} (${job.job}, ${source}) needs a handle(payload, job) method.`));
  const { queue, connection } = job;

  if (queue !== undefined && (typeof queue !== 'string' || queue === '')) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static queue of a job is the name of a queue, like 'mail', not ${typeof queue === 'string' ? 'an empty string' : `a value of type ${kindOf(queue)}`}. A queued listener's static queue is an object; a job class sets its retries in static tries and backoff.`,
      ),
    );
  }

  if (connection !== undefined && (typeof connection !== 'string' || connection === '')) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static connection of a job is the name of a queue connection, like 'redis', not ${typeof connection === 'string' ? 'an empty string' : `a value of type ${kindOf(connection)}`}.`,
      ),
    );
  }

  const { tries, timeout, backoff } = job;
  const timeoutValue = timeout === undefined ? undefined : spanSeconds(timeout);

  if (tries !== undefined && (!Number.isInteger(tries) || tries < 1))
    throw new QueueSetupError(
      withCode('Q4', `${label}${where()}: static tries must be a whole number ≥ 1, not ${String(tries)}.`),
    );
  if (timeout !== undefined && !(timeoutValue !== undefined && timeoutValue > 0))
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static timeout must be seconds > 0 or a duration like { minutes: 2 }, not ${notSpan(timeout)}.`,
      ),
    );
  if (backoff !== undefined && backoffSeconds(backoff) === undefined) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static backoff must be seconds ≥ 0 and at most ${MAX_DELAY_SECONDS} — a number, a duration like { minutes: 1 }, or a list like [10, { minutes: 1 }, 300].`,
      ),
    );
  }

  const { jitter, retryDelay } = job;

  if (jitter !== undefined && !(typeof jitter === 'number' && Number.isFinite(jitter) && jitter > 0 && jitter <= 1)) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static jitter must be a number above 0 and at most 1, not ${kindOf(jitter) === 'number' ? String(jitter) : `a value of type ${kindOf(jitter)}`}.`,
      ),
    );
  }

  if (retryDelay !== undefined && typeof retryDelay !== 'function') {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static retryDelay must be a function (attempt, error) returning seconds or a duration, not a value of type ${kindOf(retryDelay)}.`,
      ),
    );
  }

  const { retryFor, maxExceptions } = job;

  if (retryFor !== undefined && !((spanSeconds(retryFor) ?? 0) > 0)) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static retryFor must be seconds > 0 or a duration like { minutes: 10 }, not ${notSpan(retryFor)}.`,
      ),
    );
  }

  if (maxExceptions !== undefined && (!Number.isInteger(maxExceptions) || (maxExceptions as number) < 1)) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static maxExceptions must be a whole number ≥ 1, not ${typeof maxExceptions === 'number' ? String(maxExceptions) : `a value of type ${kindOf(maxExceptions)}`}.`,
      ),
    );
  }

  const { result, resultFor } = job;

  if (
    result !== undefined &&
    typeof (result as { '~standard'?: { validate?: unknown } } | null)?.['~standard']?.validate !== 'function'
  ) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static result must be a Standard Schema of what handle() returns, e.g. v.object({ url: v.string() }), not a value of type ${kindOf(result)}.`,
      ),
    );
  }

  if (resultFor !== undefined && result === undefined) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static resultFor sets how long a result is kept, but the class has no static result — add one or remove resultFor.`,
      ),
    );
  }

  if (resultFor !== undefined) {
    const seconds = spanSeconds(resultFor);

    if (!(seconds !== undefined && seconds > 0 && seconds <= MAX_DELAY_SECONDS)) {
      throw new QueueSetupError(
        withCode(
          'Q4',
          `${label}${where()}: static resultFor must be seconds > 0 and at most ${MAX_DELAY_SECONDS} or a duration like { hours: 6 }, not ${notSpan(resultFor)}.`,
        ),
      );
    }
  }

  const { middleware } = job;

  if (
    middleware !== undefined &&
    (!Array.isArray(middleware) ||
      middleware.some((layer) => typeof (layer as { handle?: unknown } | null)?.handle !== 'function'))
  ) {
    throw new QueueSetupError(
      withCode(
        'Q4',
        `${label}${where()}: static middleware must be a list of job middleware — objects with handle(context, next), like withoutOverlapping(…).`,
      ),
    );
  }

  return job.job;
}

/** Defaults of a job class's retry settings. */
export const DEFAULT_TIMEOUT = 60;

export function triesOf(job: JobClass): number {
  return job.tries ?? 1;
}

/** The seconds before each retry, normalised from numbers and durations — the unit the job record stores. */
export function backoffOf(job: JobClass): number[] {
  return job.backoff === undefined ? [] : (backoffSeconds(job.backoff) ?? []);
}

/** The seconds a job may keep retrying from its dispatch (`static retryFor`), or `undefined` for no limit. */
export function retryForOf(job: JobClass): number | undefined {
  return job.retryFor === undefined ? undefined : spanSeconds(job.retryFor);
}

export function timeoutOf(job: JobClass): number {
  return job.timeout === undefined ? DEFAULT_TIMEOUT : (spanSeconds(job.timeout) ?? DEFAULT_TIMEOUT);
}

/** The lowest and highest priority a job is dispatched with. */
export const PRIORITY_LIMIT = 1000;

/** The longest delay or wait a queue accepts, in seconds (about 68 years). @internal */
export const MAX_DELAY_SECONDS = 2_147_483_647;

/** The seconds of a span given as seconds or as a duration, or `undefined` when it is neither. */
export function spanSeconds(value: unknown): number | undefined {
  try {
    const seconds = durationToSeconds(value as Duration);

    return Number.isFinite(seconds) ? seconds : undefined;
  } catch {
    return undefined;
  }
}

/** The seconds before each retry, or `undefined` when `backoff` is not a duration or a list of them (or one is negative or above 2147483647). */
export function backoffSeconds(backoff: unknown): number[] | undefined {
  const list: unknown[] = Array.isArray(backoff) ? backoff : [backoff];
  const seconds = list.map(spanSeconds);

  return seconds.every((value) => value !== undefined && value >= 0 && value <= MAX_DELAY_SECONDS)
    ? (seconds as number[])
    : undefined;
}
