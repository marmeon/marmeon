import { tracingChannel } from 'node:diagnostics_channel';
import { runInNewContext } from 'node:vm';
import { CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  createApplication,
  ErrorReports,
  listen,
  Logger,
  type Application,
  type ErrorReport,
  type ErrorReporter,
} from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { showInstead, shownFor } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import {
  FlowFailedError,
  JobFailed,
  JobProcessed,
  Queue,
  QueueServiceProvider,
  type JobContext,
  type JobPayload,
} from './index.ts';
import { keepShown, shownError, showLike, timeoutError } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'payload-secret-77';

class TokenError extends Error {
  readonly issues = [{ message: `got ${SECRET}`, path: [{ key: 'token' }] }];
  constructor() {
    super(`bad token ${SECRET}`);
  }
}

/** What `handle()` threw, and what `failed()` and `JobFailed` were handed. */
const handed = { thrown: [] as Error[], failed: [] as Error[], events: [] as Error[] };

const raise = (error: Error): never => {
  handed.thrown.push(error);
  throw error;
};

class EncryptedJob {
  static readonly job = 'test.encrypted';
  static readonly schema = v.object({ plain: v.optional(v.boolean()) });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof EncryptedJob>): never {
    return raise(payload.plain ? new Error('refused') : new TokenError());
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({});
  handle(): never {
    return raise(new TokenError());
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class QuietJob {
  static readonly job = 'test.quiet';
  static readonly schema = v.object({});
  handle(): void {}
}

/** A thrown value that is no `Error`: `errorOf()` makes a new one of it, which quotes it. */
const thrownObject = () => ({
  issues: [{ message: `got ${SECRET}`, path: [{ key: 'token' }] }],
  toString: () => `bad token ${SECRET}`,
});

class ObjectJob {
  static readonly job = 'test.object';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly tries = 2;
  static readonly backoff = [0];
  static retryDelay(_attempt: number, error: Error): never {
    throw error;
  }

  handle(): never {
    throw thrownObject();
  }

  failed(_payload: unknown, error: Error): never {
    handed.failed.push(error);
    throw error;
  }
}

/** A plain job that dispatches an encrypted one and lets its error through. */
class OuterJob {
  static readonly job = 'test.outer';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {});
  }
}

/** A plain job that dispatches in every other way, each of which fails for an encrypted job. */
class ComposingJob {
  static readonly job = 'test.composing';
  static readonly schema = v.object({ way: v.picklist(['bulk', 'chain', 'batch', 'flow']) });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ way }: JobPayload<typeof ComposingJob>): Promise<void> {
    if (way === 'bulk') await this.#queue.bulk([[EncryptedJob, {}]]);
    if (way === 'chain')
      await this.#queue.chain([
        [QuietJob, {}],
        [EncryptedJob, {}],
      ]);
    // oxlint-disable-next-line unicorn/no-thenable -- the batch option's name
    if (way === 'batch') await this.#queue.batch([[QuietJob, {}]], { then: [EncryptedJob, {}] });
    if (way === 'flow') await this.#queue.flow(QuietJob, {}, [[EncryptedJob, {}]]);
  }
}

class StrictJob {
  static readonly job = 'test.strict';
  static readonly schema = v.object({ token: v.number() });
  handle(): void {}
}

/** An encrypted job that dispatches a plain one with what it should not say, in `handle()` or in `failed()`. */
class LeakingJob {
  static readonly job = 'test.leaking';
  static readonly schema = v.object({ inFailed: v.boolean() });
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ inFailed }: JobPayload<typeof LeakingJob>): Promise<void> {
    if (inFailed) throw new Error('refused');
    await this.#queue.dispatch(StrictJob, { token: SECRET } as never);
  }

  async failed({ inFailed }: JobPayload<typeof LeakingJob>): Promise<void> {
    if (inFailed) await this.#queue.dispatch(StrictJob, { token: SECRET } as never);
  }
}

/** An encrypted job that lets the error of another one through. */
class ForwardingJob {
  static readonly job = 'test.forwarding';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {});
  }
}

/** A plain job that lets the error of an encrypted `sync` job through, as it is or inside one of its own. */
class PlainOuterJob {
  static readonly job = 'test.plain-outer';
  static readonly schema = v.object({ wrap: v.optional(v.picklist(['quoting', 'unquoted'])) });
  static readonly tries = 2;
  static readonly backoff = [0];
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ wrap }: JobPayload<typeof PlainOuterJob>): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {}, { connection: 'sync' }).catch((error: Error) => {
      if (wrap === undefined) throw error;
      raise(new Error(wrap === 'quoting' ? `import failed: ${error.message}` : 'import failed', { cause: error }));
    });
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

/** What `AfterJob` threw of its own. */
const own: Error[] = [];

const ownErrors = {
  issues: () => new TokenError(),
  'unreadable cause': () =>
    Object.defineProperty(new Error(`bad token ${SECRET}`), 'cause', {
      get: () => {
        throw new Error('no');
      },
    }),
  'beyond the limits': () => {
    let error: Error = new TokenError();

    for (let level = 0; level < 12; level++) error = new Error(`level ${level}`, { cause: error });

    return error;
  },
};

/** A plain job that fails with an error of its own, after it caught the one of an encrypted job or without dispatching it. */
class AfterJob {
  static readonly job = 'test.after';
  static readonly schema = v.object({ dispatch: v.boolean(), kind: v.string() });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ dispatch, kind }: JobPayload<typeof AfterJob>): Promise<never> {
    const error = ownErrors[kind as keyof typeof ownErrors]();

    own.push(error);
    if (dispatch) await this.#queue.dispatch(EncryptedJob, {}, { connection: 'sync' }).catch(() => {});
    throw error;
  }
}

const OWN = 'own-secret-88';

/** A plain job that wraps the error of an encrypted `sync` job in one of its own, which has issues. */
class WrappingJob {
  static readonly job = 'test.wrapping';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {}, { connection: 'sync' }).catch((cause: unknown) => {
      const issues = [{ message: `got ${OWN}`, path: [{ key: 'own' }] }];

      throw Object.assign(new Error(`import failed: ${OWN}`, { cause }), { issues });
    });
  }
}

/** Lets the error of `WrappingJob` through: an encrypted job, or a plain one. */
class EncryptedAroundJob {
  static readonly job = 'test.encrypted-around';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(WrappingJob, {}, { connection: 'sync' });
  }
}

class PlainAroundJob {
  static readonly job = 'test.plain-around';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(WrappingJob, {}, { connection: 'sync' });
  }
}

class EncryptedCauseJob {
  static readonly job = 'test.encrypted-cause';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    throw new Error('enc failed', { cause: new TokenError() });
  }
}

class EncryptedSlowJob {
  static readonly job = 'test.encrypted-slow';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly timeout = 0.05;
  async handle(_payload: object, job: JobContext): Promise<never> {
    await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
    throw new TokenError();
  }
}

const inners = { cause: EncryptedCauseJob, timeout: EncryptedSlowJob };

/** A plain job that throws the cause of an encrypted job's error, as it is or inside an error of its own. */
class UnwrappingJob {
  static readonly job = 'test.unwrapping';
  static readonly schema = v.object({ from: v.picklist(['cause', 'timeout']), wrap: v.boolean() });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ from, wrap }: JobPayload<typeof UnwrappingJob>): Promise<void> {
    await this.#queue.dispatch(inners[from], {}, { connection: 'sync' }).catch(({ cause }: Error) => {
      raise(wrap ? new Error('again', { cause }) : (cause as Error));
    });
  }
}

/** A plain job whose `failed()` throws on the error it let through. */
class RethrowingFailedJob {
  static readonly job = 'test.rethrowing-failed';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {}, { connection: 'sync' });
  }

  failed(_payload: unknown, error: Error): never {
    throw error;
  }
}

class OtherError extends Error {
  readonly issues = [{ message: `got ${OWN}`, path: [{ key: 'own' }] }];
}

class EncryptedOtherJob {
  static readonly job = 'test.encrypted-other';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    throw new OtherError(`other ${OWN}`);
  }
}

const hidden = {
  'beyond the limits': (error: Error) => {
    let chain = error;

    for (let level = 0; level < 12; level++) chain = new Error(`level ${level}`, { cause: chain });

    return chain;
  },
  'behind a property that cannot be read': () =>
    Object.defineProperty(new Error('row'), 'cause', {
      get: () => {
        throw new Error('no');
      },
    }),
};

/** A plain job whose error has one encrypted job's error as `cause` and quotes a second one it holds out of sight. */
class HidingJob {
  static readonly job = 'test.hiding';
  static readonly schema = v.object({ where: v.string() });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ where }: JobPayload<typeof HidingJob>): Promise<void> {
    const failure = (job: typeof EncryptedJob | typeof EncryptedOtherJob) =>
      this.#queue.dispatch(job, {}, { connection: 'sync' }).then(
        () => undefined,
        (error: Error) => error,
      );
    const cause = await failure(EncryptedJob);
    const second = (await failure(EncryptedOtherJob))!;
    const errors = [hidden[where as keyof typeof hidden](second)];

    throw Object.assign(new Error(`import failed: ${second.message}`, { cause }), { errors });
  }
}

class EncryptedWrappingJob {
  static readonly job = 'test.encrypted-wrapping';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {}).catch((cause: unknown) => {
      throw new Error('the import failed', { cause });
    });
  }
}

const throwing = () => {
  throw new Error('no');
};

const unreadables = {
  issues: () => Object.defineProperty(new Error(`hidden ${SECRET}`), 'issues', { get: throwing }),
  path: () =>
    Object.assign(new Error(`hidden ${SECRET}`), {
      issues: [Object.defineProperty({ message: `got ${SECRET}` }, 'path', { get: throwing })],
    }),
};

/** An encrypted job whose error with issues holds, out of the way of the search, errors to be read and not. */
class EncryptedHoldingJob {
  static readonly job = 'test.encrypted-holding';
  static readonly schema = v.object({ what: v.picklist(['issues', 'path']) });
  static readonly encrypted = true;
  handle({ what }: JobPayload<typeof EncryptedHoldingJob>): never {
    const issues = [{ message: 'outer', path: [{ key: 'outer' }] }];
    const errors = [new TokenError()];

    throw Object.assign(new Error('outer', { cause: unreadables[what]() }), { issues, errors });
  }
}

/** A plain job that throws one of the errors the one of `EncryptedHoldingJob` holds. */
class TakingJob {
  static readonly job = 'test.taking';
  static readonly schema = v.object({ what: v.picklist(['issues', 'path']), held: v.picklist(['cause', 'errors']) });
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle({ what, held }: JobPayload<typeof TakingJob>): Promise<void> {
    await this.#queue.dispatch(EncryptedHoldingJob, { what }).catch((error: Error & { errors: Error[] }) => {
      raise(held === 'cause' ? (error.cause as Error) : error.errors[0]!);
    });
  }
}

/** An encrypted job that wraps the error of `WrappingJob` in one of its own. */
class EncryptedWrapsWrappingJob {
  static readonly job = 'test.encrypted-wraps-wrapping';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(WrappingJob, {}).catch((cause: unknown) => {
      throw new Error('o failed', { cause });
    });
  }
}

class TakingWrappingJob {
  static readonly job = 'test.taking-wrapping';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedWrapsWrappingJob, {}).catch(({ cause }: Error) => {
      raise(cause as Error);
    });
  }
}

/** An encrypted job that gives up through its context. */
class EncryptedFailJob {
  static readonly job = 'test.encrypted-fail';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(_payload: object, job: JobContext): void {
    job.fail(new TokenError());
  }
}

/** An error around one that quotes a third, which has issues. */
const between = (where: 'cause' | 'errors'): Error => {
  const token = new TokenError();
  const mid = new Error(`mid: ${token.message}`, { cause: token });

  return where === 'cause' ? new Error('outer', { cause: mid }) : new AggregateError([mid], 'outer');
};

class EncryptedBetweenJob {
  static readonly job = 'test.encrypted-between';
  static readonly schema = v.object({ where: v.picklist(['cause', 'errors']) });
  static readonly encrypted = true;
  handle({ where }: JobPayload<typeof EncryptedBetweenJob>): never {
    return raise(between(where));
  }
}

/** A plain job that wraps the error of an encrypted `sync` job twice, quoting it both times. */
class PlainBetweenJob {
  static readonly job = 'test.plain-between';
  static readonly schema = v.object({});
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(EncryptedJob, {}, { connection: 'sync' }).catch((error: Error) => {
      const mid = new Error(`mid: ${error.message}`, { cause: error });

      raise(new Error(`import failed: ${error.message}`, { cause: mid }));
    });
  }
}

/** One error object that an encrypted job and then a plain one throw. */
let shared: Error;

class EncryptedSharedJob {
  static readonly job = 'test.encrypted-shared';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    throw shared;
  }
}

class PlainSharedJob {
  static readonly job = 'test.plain-shared';
  static readonly schema = v.object({});
  handle(): never {
    throw shared;
  }
}

class EncryptedRefusedJob {
  static readonly job = 'test.encrypted-refused';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    return raise(new Error(`refused ${SECRET}`));
  }
}

/** Thousands of rows that failed: more than the walk reads, none with issues. */
const rows = (count: number): Error[] => Array.from({ length: count }, (_, index) => new Error(`row ${index}`));

class EncryptedSlowRowsJob {
  static readonly job = 'test.encrypted-slow-rows';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly timeout = 0.05;
  async handle(_payload: object, job: JobContext): Promise<never> {
    await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
    throw new AggregateError(rows(1200), 'import failed');
  }
}

/** Queued encrypted; a test takes `encrypted` from the class before the job runs. */
class ToggledJob {
  static readonly job = 'test.toggled';
  static readonly schema = v.object({});
  static encrypted = true;
  handle(): never {
    throw new TokenError();
  }
}

/** Gives up with an error of another realm, which is no `Error` here. */
class EncryptedForeignJob {
  static readonly job = 'test.encrypted-foreign';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(_payload: object, job: JobContext): void {
    job.fail(
      runInNewContext(`Object.assign(new Error('bad ' + secret), { issues: [{ message: secret, path: [{ key: 'token' }] }] })`, {
        secret: SECRET,
      }) as Error,
    );
  }
}

const marked = (): Error => {
  const error = new Error(`listener got ${SECRET}`);

  showInstead(error, new Error('left out'));

  return error;
};
/** Set: the listeners of `JobProcessed` and `JobFailed` throw an error the framework shows another way. */
let leaking = false;

class ProcessedListener {
  handle(): void {
    if (leaking) throw marked();
  }
}

class LeakingFailedListener {
  handle(): void {
    if (leaking) throw marked();
  }
}

const reports: ErrorReport[] = [];
const logged: string[] = [];
const captureWith = (bindings: Record<string, unknown>): Logger => {
  const write = (message: string, context?: Record<string, unknown>) =>
    void logged.push(`${message} ${JSON.stringify({ ...bindings, ...context })}`);

  return { debug: write, info: write, warn: write, error: write, child: (more) => captureWith({ ...bindings, ...more }) };
};

class Collecting implements ErrorReporter {
  report(report: ErrorReport): void {
    reports.push(report);
  }
}

class ReportingProvider {
  static errorReporters = [Collecting];
}

/** The `JobFailed` events, and whether their listener throws their error on. */
const failedEvents: JobFailed[] = [];
let rethrowing = false;

class FailedRecorder {
  handle(event: JobFailed): void {
    handed.events.push(event.error);
    failedEvents.push(event);
    if (rethrowing) throw event.error;
  }
}

async function boot(env: Record<string, string> = {}): Promise<Application> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-shown-'),
      discover: false,
      providers: [
        DatabaseServiceProvider,
        EncryptionServiceProvider,
        CacheServiceProvider,
        QueueServiceProvider,
        ReportingProvider,
      ],
      modules: [
        {
          name: 'test',
          jobs: [
            EncryptedJob,
            PlainJob,
            QuietJob,
            OuterJob,
            ObjectJob,
            ComposingJob,
            StrictJob,
            LeakingJob,
            ForwardingJob,
            PlainOuterJob,
            AfterJob,
            WrappingJob,
            EncryptedAroundJob,
            PlainAroundJob,
            EncryptedCauseJob,
            EncryptedSlowJob,
            UnwrappingJob,
            RethrowingFailedJob,
            EncryptedOtherJob,
            HidingJob,
            EncryptedWrappingJob,
            EncryptedHoldingJob,
            TakingJob,
            EncryptedWrapsWrappingJob,
            TakingWrappingJob,
            EncryptedFailJob,
            EncryptedBetweenJob,
            PlainBetweenJob,
            EncryptedSharedJob,
            PlainSharedJob,
            EncryptedRefusedJob,
            EncryptedSlowRowsJob,
            ToggledJob,
            EncryptedForeignJob,
          ],
          listeners: [
            listen(JobFailed, FailedRecorder),
            listen(JobFailed, LeakingFailedListener),
            listen(JobProcessed, ProcessedListener),
          ],
        },
      ],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test', ...env },
      override: (container) => void (container.instance(Clock, clock), container.instance(Logger, captureWith({}))),
    },
  );

  await migrate(application.container.make(Connections));

  return application;
}

async function work(application: Application): Promise<void> {
  await application.container
    .make(QueueConnections)
    .worker('database', 10)
    .run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 4 });
}

/** All a reader can see of an error and its causes. */
const text = (error: unknown): string =>
  error instanceof Error ? `${error.name} ${error.message} ${error.stack} ${text(error.cause)}` : String(error ?? '');

/** The errors the subscribers of `channel` are told. Taken off with the test: a channel with a subscriber is traced for every app. */
function errorsOf(application: Application, channel: 'queue.job' | 'queue.dispatch'): unknown[] {
  const errors: unknown[] = [];

  const error = (message: { readonly error: unknown }) => void errors.push(message.error);

  onTestFinished(
    channel === 'queue.job'
      ? channels.subscribe(application, channel, { error })
      : channels.subscribe(application, channel, { error }),
  );

  return errors;
}

afterEach(() => {
  rethrowing = false;
  leaking = false;
  failedEvents.length = 0;
  reports.length = 0;
  logged.length = 0;
  handed.thrown.length = 0;
  handed.failed.length = 0;
  handed.events.length = 0;
  own.length = 0;
});

describe('what the channels carry of a failed job', () => {
  it('is a reduced error for an encrypted job, while failed() and JobFailed get the original', async () => {
    await using application = await boot();
    const errors = errorsOf(application, 'queue.job');

    await application.container.make(Queue).dispatch(EncryptedJob, {});
    await work(application);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(text(errors[0])).toContain('fields: token');
    expect(text(errors[0])).not.toContain(SECRET);
    expect(handed.failed[0]).toBe(handed.thrown[0]);
    expect(handed.events[0]).toBe(handed.thrown[0]);
    expect(handed.thrown[0]!.message).toBe(`bad token ${SECRET}`);
  });

  it.each([
    ['an encrypted job whose error has no issues', 'encrypted'],
    ['a plain job', 'plain'],
  ])('is the same object for %s', async (_name, kind) => {
    await using application = await boot();
    const errors = errorsOf(application, 'queue.job');
    const queue = application.container.make(Queue);

    await (kind === 'plain' ? queue.dispatch(PlainJob, {}) : queue.dispatch(EncryptedJob, { plain: true }));
    await work(application);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(handed.thrown[0]);
    expect(handed.events[0]).toBe(handed.thrown[0]);
  });
});

describe('an encrypted job that fails on sync', () => {
  const ways = {
    'a dispatch': (queue: Queue) => queue.dispatch(EncryptedJob, {}),
    // oxlint-disable-next-line unicorn/no-thenable -- the batch option's name
    'a batch continuation': (queue: Queue) => queue.batch([[QuietJob, {}]], { then: [EncryptedJob, {}] }),
    'a chain': (queue: Queue) =>
      queue.chain([
        [QuietJob, {}],
        [EncryptedJob, {}],
      ]),
    'a flow with an encrypted parent': (queue: Queue) => queue.flow(EncryptedJob, {}, [[QuietJob, {}]]),
    'a flow with an encrypted child': (queue: Queue) => queue.flow(QuietJob, {}, [[EncryptedJob, {}]]),
  };

  it.each(Object.keys(ways) as (keyof typeof ways)[])(
    'names fields only in the channel, the report and its log line, through %s',
    async (way) => {
      await using application = await boot({ QUEUE_DRIVER: 'sync' });
      const errors = errorsOf(application, 'queue.dispatch');
      const caught = (await ways[way](application.container.make(Queue)).then(
        () => undefined,
        (error: unknown) => error,
      )) as Error;

      if (way === 'a flow with an encrypted child') {
        expect(caught).toBeInstanceOf(FlowFailedError);
        expect(caught.cause).toBe(handed.thrown[0]);
      } else expect(caught).toBe(handed.thrown[0]);

      expect(errors).toHaveLength(1);
      expect(text(errors[0])).toContain('fields: token');
      expect(text(errors[0])).not.toContain(SECRET);

      logged.length = 0;
      application.container.make(ErrorReports).report(caught, { source: 'request' });
      await application.container.make(ErrorReports).flush();
      expect(reports).toHaveLength(1);
      expect(JSON.stringify(reports)).toContain('fields: token');
      expect(logged).toHaveLength(1);
      expect(JSON.stringify({ reports, logged })).not.toContain(SECRET);
    },
  );

  it("is reduced in the dispatch entry inside a plain job, and in that job's entry when it lets the error through", async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const dispatches = errorsOf(application, 'queue.dispatch');
    const jobs = errorsOf(application, 'queue.job');
    const caught = await application.container
      .make(Queue)
      .dispatch(OuterJob, {})
      .catch((error: unknown) => error);

    expect(caught).toBe(handed.thrown[0]);
    // The dispatch of the encrypted job, then the one of the plain job around it.
    expect(text(dispatches[0])).not.toContain(SECRET);
    expect(text(jobs[0])).not.toContain(SECRET);
    expect(text(jobs[1])).toContain('fields: token');
  });
});

describe('a thrown value that is no Error, from an encrypted job', () => {
  it.each(['database', 'sync'])('stays out of the lines, the event and the reports, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);
    const reporting = application.container.make(ErrorReports);

    rethrowing = true;
    await queue.dispatch(ObjectJob, {}).catch(() => {});
    if (connection === 'database') await work(application);
    expect(handed.events).toHaveLength(1);
    // The listener and `failed()` still get what `errorOf()` makes of the value.
    expect(handed.events[0]!.message).toContain(SECRET);
    expect(handed.failed[0]!.message).toContain(SECRET);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(text(shownFor(handed.events[0]))).toContain('fields: token');
    expect(text((shownFor(failedEvents[0]) as JobFailed).error)).not.toContain(SECRET);

    reports.length = 0;
    reporting.report(handed.events[0], { source: 'request' });
    await reporting.flush();
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(JSON.stringify(reports)).not.toContain(SECRET);
  });
});

describe('a listener that lets an error through which the framework shows another way', () => {
  it.each(['database', 'sync'])('is logged as shown for every event, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);

    leaking = true;
    await queue.dispatch(QuietJob, {});
    await queue.dispatch(PlainJob, {}).catch(() => {});
    if (connection === 'database') await work(application);
    expect(logged.filter((line) => line.startsWith('A listener of'))).toEqual([
      expect.stringContaining('A listener of JobProcessed failed: left out'),
      expect.stringContaining('A listener of JobFailed failed: left out'),
    ]);
    expect(JSON.stringify(logged.filter((line) => line.startsWith('A listener of')))).not.toContain(SECRET);
  });
});

describe('dispatches from inside a job on sync', () => {
  it.each(['bulk', 'chain', 'batch', 'flow'] as const)('are reduced in their entry inside a plain job: %s', async (way) => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const errors = errorsOf(application, 'queue.dispatch');

    await application.container
      .make(Queue)
      .dispatch(ComposingJob, { way })
      .catch(() => {});
    // The inner dispatch ends first.
    expect(text(errors[0])).toContain('fields: token');
    expect(text(errors[0])).not.toContain(SECRET);
  });

  it.each([false, true])(
    'are reduced for a plain job with a wrong payload inside an encrypted one (in failed(): %s)',
    async (inFailed) => {
      await using application = await boot({ QUEUE_DRIVER: 'sync' });
      const errors = errorsOf(application, 'queue.dispatch');

      await application.container
        .make(Queue)
        .dispatch(LeakingJob, { inFailed })
        .catch(() => {});
      expect(text(errors[0])).toContain('fields: token');
      expect(text(errors[0])).not.toContain(SECRET);
    },
  );

  it('keep the name of the job that threw, through an encrypted job around it', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const caught = await application.container
      .make(Queue)
      .dispatch(ForwardingJob, {})
      .catch((error: unknown) => error);

    expect((shownFor(caught) as Error).message).toBe('The data of test.encrypted does not match its schema (fields: token).');
  });

  it('show the JobFailed of a plain flow parent with the reduced cause', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container
      .make(Queue)
      .flow(QuietJob, {}, [[EncryptedJob, {}]])
      .catch(() => {});
    const event = failedEvents.find((entry) => entry.job === QuietJob.job)!;
    const { error } = shownFor(event) as JobFailed;

    expect(text(error)).toContain('fields: token');
    expect(text(error)).not.toContain(SECRET);
    expect((event.error.cause as Error).message).toBe(`bad token ${SECRET}`);
  });
});

const failedJobs = async (application: Application): Promise<string[]> =>
  (await application.container.make(QueueConnections).failed().all()).map((job) => job.exception);

describe('a plain job that lets the error of an encrypted sync job through', () => {
  it.each(
    (['database', 'sync'] as const).flatMap((connection) =>
      ([undefined, 'quoting', 'unquoted'] as const).map((wrap) => ({ connection, wrap })),
    ),
  )('shows no value, on $connection (wrapper: $wrap)', async ({ connection, wrap }) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const errors = errorsOf(application, 'queue.job');
    const reporting = application.container.make(ErrorReports);

    rethrowing = connection === 'database' && wrap === 'quoting';
    const caught = await application.container
      .make(Queue)
      .dispatch(PlainOuterJob, { wrap })
      .catch((error: unknown) => error);

    if (connection === 'database') await work(application);
    else {
      expect(caught).toBe(handed.thrown.at(-1));
      reporting.report(caught, { source: 'request' });
    }

    await reporting.flush();
    expect(text(errors.at(-1))).toContain('fields: token');
    expect(errors.map(text).join()).not.toContain(SECRET);
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(JSON.stringify({ reports, logged })).not.toContain(SECRET);
    expect(handed.failed.at(-1)).toBe(handed.thrown.at(-1));
    expect(handed.events.at(-1)).toBe(handed.thrown.at(-1));
    expect(text((shownFor(failedEvents.at(-1)) as JobFailed).error)).toContain('fields: token');

    if (wrap === 'quoting' && connection === 'database') {
      const listener = logged.filter((line) => line.startsWith('A listener of JobFailed') && line.includes('test.plain-outer'));

      expect(listener).toHaveLength(1);
    }

    if (connection === 'database') {
      const [exception] = await failedJobs(application);

      expect(exception).toContain('fields: token');
      expect(exception).not.toContain(SECRET);
      expect(logged.filter((line) => line.startsWith('Attempt 1 of 2 of test.plain-outer failed'))).toHaveLength(1);
    }
  });
});

describe('a plain job that fails with its own error after it caught the one of an encrypted sync job', () => {
  it.each(Object.keys(ownErrors))('is recorded as without that dispatch: %s', async (kind) => {
    const run = async (dispatch: boolean) => {
      await using application = await boot();
      const errors = errorsOf(application, 'queue.job');

      logged.length = 0;
      own.length = 0;
      await application.container.make(Queue).dispatch(AfterJob, { dispatch, kind });
      await work(application);
      expect(errors.at(-1)).toBe(own[0]);
      // The encrypted job ran and its error was registered, or it did not run at all.
      expect(handed.thrown).toHaveLength(dispatch ? 1 : 0);
      if (dispatch) expect(shownFor(handed.thrown[0])).toBeDefined();

      return {
        exceptions: await failedJobs(application),
        lines: logged.filter((line) => line.startsWith('Failed test.after')).map((line) => line.split(' {"')[0]),
      };
    };
    const without = await run(false);

    expect(without.lines).toHaveLength(1);
    expect(without.exceptions).toHaveLength(1);
    expect(await run(true)).toEqual(without);
  });
});

describe("a plain job's error around an encrypted one, where an encrypted job or a report of fields asks", () => {
  const reported = async (application: Application, error: unknown): Promise<void> => {
    const reporting = application.container.make(ErrorReports);

    reports.length = 0;
    reporting.report(error, { source: 'request' });
    await reporting.flush();
  };

  it('names its fields for an encrypted job around it, and keeps its own text for the plain job', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const errors = errorsOf(application, 'queue.job');
    const caught = await application.container
      .make(Queue)
      .dispatch(EncryptedAroundJob, {})
      .catch((error: unknown) => error);

    // The encrypted job inside, the plain one, the encrypted one around it.
    expect(errors).toHaveLength(3);
    expect(text(errors[1])).toContain(OWN);
    expect(text(errors[2])).toContain('fields: own');
    expect(text(errors[2])).not.toContain(OWN);
    await reported(application, caught);
    expect(JSON.stringify(reports)).toContain('fields: own');
    expect(JSON.stringify(reports)).not.toContain(OWN);
  });

  it('names its fields in the report of an encrypted flow parent', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const caught = await application.container
      .make(Queue)
      .flow(EncryptedJob, {}, [[WrappingJob, {}]])
      .catch((error: unknown) => error);

    await reported(application, caught);
    expect(JSON.stringify(reports)).toContain('fields: own');
    expect(JSON.stringify(reports)).not.toContain(OWN);
  });

  it('names its fields in the line of a failed sync batch member', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container.make(Queue).batch([[WrappingJob, {}]]);
    const lines = logged.filter((line) => line.startsWith('Failed test.wrapping'));

    expect(lines).toEqual([expect.stringContaining('fields: own')]);
    expect(lines.join()).not.toContain(OWN);
  });

  it('names its fields in the reports of a plain worker job that lets it through', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(PlainAroundJob, {});
    await work(application);
    await application.container.make(ErrorReports).flush();
    expect(JSON.stringify(reports)).toContain('fields: own');
    expect(JSON.stringify(reports)).not.toContain(OWN);
  });
});

describe('an error held by the one of an encrypted sync job', () => {
  it.each(
    (['database', 'sync'] as const).flatMap((connection) =>
      (['cause', 'timeout'] as const).flatMap((from) => [false, true].map((wrap) => ({ connection, from, wrap }))),
    ),
  )('stays reduced in a plain job that throws it, on $connection ($from, wrapped: $wrap)', async (way) => {
    await using application = await boot({ QUEUE_DRIVER: way.connection });
    const errors = errorsOf(application, 'queue.job');
    const reporting = application.container.make(ErrorReports);
    const caught = await application.container
      .make(Queue)
      .dispatch(UnwrappingJob, { from: way.from, wrap: way.wrap })
      .catch((error: unknown) => error);

    if (way.connection === 'database') await work(application);
    else reporting.report(caught, { source: 'request' });

    await reporting.flush();
    expect(handed.thrown).toHaveLength(1);
    expect(text(errors.at(-1))).toContain('fields: token');
    expect(errors.map(text).join()).not.toContain(SECRET);
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(JSON.stringify({ reports, logged })).not.toContain(SECRET);

    if (way.connection === 'database') {
      const [exception] = await failedJobs(application);

      expect(exception).toContain('fields: token');
      expect(exception).not.toContain(SECRET);
      expect(logged.filter((line) => line.startsWith('Failed test.unwrapping'))).toHaveLength(1);
    }
  });
});

describe('a plain job around the errors of encrypted sync jobs', () => {
  it.each(['database', 'sync'])('logs what its failed() threw reduced, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });

    await application.container
      .make(Queue)
      .dispatch(RethrowingFailedJob, {})
      .catch(() => {});
    if (connection === 'database') await work(application);
    const lines = logged.filter((line) => line.startsWith('failed() of test.rethrowing-failed threw'));

    expect(lines).toEqual([expect.stringContaining('fields: token')]);
    expect(lines.join()).not.toContain(SECRET);
  });

  it.each(Object.keys(hidden))('leaves out a text that may quote an error %s', async (where) => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(HidingJob, { where });
    await work(application);
    const [exception] = await failedJobs(application);
    const lines = logged.filter((line) => line.startsWith('Failed test.hiding'));

    expect(lines).toHaveLength(1);
    expect(exception).toContain('fields: token');
    expect(`${exception} ${lines.join()}`).not.toContain(OWN);
  });

  it('keeps the name of the job that threw for an error that an encrypted job wraps', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const errors = errorsOf(application, 'queue.job');

    await application.container
      .make(Queue)
      .dispatch(EncryptedWrappingJob, {})
      .catch(() => {});
    const shown = errors.at(-1) as Error;

    expect(shown.message).toBe('the import failed');
    expect((shown.cause as Error).message).toBe('The data of test.encrypted does not match its schema (fields: token).');
  });
});

describe('an error held by the one of an encrypted sync job, thrown on by a plain job', () => {
  const thrownOn = async (dispatch: (queue: Queue) => Promise<unknown>) => {
    const application = await boot({ QUEUE_DRIVER: 'sync' });
    const errors = errorsOf(application, 'queue.job');
    const reporting = application.container.make(ErrorReports);
    const caught = await dispatch(application.container.make(Queue)).catch((error: unknown) => error);

    reporting.report(caught, { source: 'request' });
    await reporting.flush();
    await application.shutdown();

    return errors;
  };

  it.each(['issues', 'path'] as const)('is named by job and class when its %s cannot be read', async (what) => {
    const errors = await thrownOn(async (queue) => queue.dispatch(TakingJob, { what, held: 'cause' }));

    // The encrypted job's own error keeps its fields.
    expect(text(errors[0])).toContain('fields: outer');
    expect(text(errors.at(-1))).toContain('test.encrypted-holding threw (Error)');
    expect(JSON.stringify(reports)).toContain('its issues cannot be read');
    expect(`${errors.map(text).join()} ${JSON.stringify({ reports, logged })}`).not.toContain(SECRET);
  });

  it('is named by its fields though another one next to it cannot be read', async () => {
    const errors = await thrownOn(async (queue) => queue.dispatch(TakingJob, { what: 'path', held: 'errors' }));

    expect(text(errors.at(-1))).toContain('fields: token');
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(`${errors.map(text).join()} ${JSON.stringify({ reports, logged })}`).not.toContain(SECRET);
  });

  it('is named by its fields when a plain job had wrapped it before', async () => {
    const errors = await thrownOn(async (queue) => queue.dispatch(TakingWrappingJob, {}));

    expect(text(errors.at(-1))).toContain('fields: own');
    expect(text(errors.at(-1))).not.toContain(OWN);
    expect(JSON.stringify(reports)).toContain('fields: own');
    expect(JSON.stringify(reports)).not.toContain(OWN);
  });
});

describe("an encrypted job's error that leaves the job", () => {
  const connections = ['database', 'sync'] as const;

  type Pick = (error: Error) => unknown;

  /** The process warnings about diagnostics, from now until the test ends. */
  const warnings = (): string[] => {
    const seen: string[] = [];
    const keep = (warning: Error): void => {
      if (warning.name === 'MarmeonDiagnosticsWarning') seen.push(warning.message);
    };

    process.on('warning', keep);
    onTestFinished(() => void process.off('warning', keep));

    return seen;
  };

  const fail = async (
    application: Application,
    job: Parameters<Queue['dispatch']>[0],
    payload: object = {},
  ): Promise<unknown> => {
    const queue = application.container.make(Queue);
    const caught = await queue.dispatch(job, payload as never).catch((error: unknown) => error);

    // Nothing is queued for a `sync` connection.
    await work(application);
    await new Promise((resolve) => setImmediate(resolve));

    return caught;
  };

  const rethrowFromEvent = (application: Application, job: string, pick: Pick): void => {
    onTestFinished(
      channels.subscribe(application, 'event', ({ event }) => {
        if (event instanceof JobFailed && event.job === job) throw pick(event.error);
      }),
    );
  };

  /** A wrapper of `queue.job`, which runs only while the channel has a subscriber. */
  const wrap = (application: Application, around: (run: () => unknown) => Promise<void>): { calls: number } => {
    const wrapper = { calls: 0 };

    onTestFinished(channels.subscribe(application, 'queue.job', { end() {} }));
    onTestFinished(
      channels.around(application, 'queue.job', (_message, run) => {
        wrapper.calls++;

        return around(run);
      }),
    );

    return wrapper;
  };

  const throwsCause = (run: () => unknown, job: string, pick: Pick): Promise<void> =>
    (run() as Promise<unknown>).then(
      () => {},
      (error: unknown) => {
        throw pick(error as Error);
      },
    );

  const expectWarning = (seen: string[], from: 'subscriber of marmeon:event' | 'wrapper of marmeon:queue.job', says: string) => {
    const lines = seen.filter((warning) => warning.startsWith(`A ${from} failed`));

    expect(lines).toEqual([expect.stringContaining(says)]);
    expect(lines.join()).not.toContain(SECRET);
  };

  it.each(connections)('is named by its fields when an event subscriber throws JobFailed.error, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const seen = warnings();

    rethrowFromEvent(application, EncryptedJob.job, (error) => error);
    // No subscriber of `queue.job`: the attempt runs untraced.
    expect(tracingChannel('marmeon:queue.job').hasSubscribers).toBe(false);
    await fail(application, EncryptedJob);
    expectWarning(seen, 'subscriber of marmeon:event', 'fields: token');
  });

  it.each(connections)('is named by its fields when a subscriber throws the reason of job.fail(), on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const seen = warnings();

    rethrowFromEvent(application, EncryptedFailJob.job, (error) => error);
    await fail(application, EncryptedFailJob);
    expectWarning(seen, 'subscriber of marmeon:event', 'fields: token');
  });

  it.each(
    connections.flatMap((connection) => [EncryptedCauseJob, EncryptedSlowJob].map((job) => ({ connection, job, name: job.job }))),
  )('is named by its fields when a subscriber throws the cause of $name, on $connection', async ({ connection, job }) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const seen = warnings();

    rethrowFromEvent(application, job.job, (error) => error.cause);
    await fail(application, job);
    expectWarning(seen, 'subscriber of marmeon:event', 'fields: token');
  });

  const inBetween: Record<'cause' | 'errors', Pick> = {
    cause: (error) => error.cause,
    errors: (error) => (error as AggregateError).errors[0],
  };

  it.each(connections.flatMap((connection) => (['cause', 'errors'] as const).map((where) => ({ connection, where }))))(
    'leaves out the text of an error between the two that quotes it, on $connection ($where)',
    async ({ connection, where }) => {
      await using application = await boot({ QUEUE_DRIVER: connection });
      const seen = warnings();

      rethrowFromEvent(application, EncryptedBetweenJob.job, inBetween[where]);
      await fail(application, EncryptedBetweenJob, { where });
      expectWarning(seen, 'subscriber of marmeon:event', 'it may quote an error');
    },
  );

  it.each(
    connections.flatMap((connection) => [
      { connection, job: EncryptedCauseJob, payload: {}, says: 'fields: token', name: 'the error with issues' },
      {
        connection,
        job: EncryptedBetweenJob,
        payload: { where: 'cause' },
        says: 'it may quote an error',
        name: 'one that quotes',
      },
    ]),
  )('stays out when a wrapper of queue.job throws its cause, $name, on $connection', async (way) => {
    await using application = await boot({ QUEUE_DRIVER: way.connection });
    const seen = warnings();
    const wrapper = wrap(application, (run) => throwsCause(run, way.job.job, (error) => error.cause));

    await fail(application, way.job, way.payload);
    expect(wrapper.calls).toBe(1);
    expectWarning(seen, 'wrapper of marmeon:queue.job', way.says);
  });

  it.each(connections)('is named by its fields when a wrapper throws the reason of job.fail(), on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const seen = warnings();
    const wrapper = wrap(application, async (run) => {
      const { requested } = (await run()) as { requested?: { kind: string; reason?: unknown } };

      if (requested?.kind === 'fail') throw requested.reason;
    });

    await fail(application, EncryptedFailJob);
    expect(wrapper.calls).toBe(1);
    expectWarning(seen, 'wrapper of marmeon:queue.job', 'fields: token');
  });

  it('is named by its fields in a report a JobFailed listener makes of it', async () => {
    await using application = await boot();
    const reporting = application.container.make(ErrorReports);

    await fail(application, EncryptedJob);
    reports.length = 0;
    logged.length = 0;
    reporting.report(handed.events[0], { source: 'request' });
    await reporting.flush();
    expect(logged).toEqual([expect.stringContaining('fields: token')]);
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(JSON.stringify({ reports, logged })).not.toContain(SECRET);
  });

  const quoting: Record<'it' | 'the one between', Pick> = {
    it: (error) => error,
    'the one between': (error) => error.cause,
  };

  it.each(connections.flatMap((connection) => (['it', 'the one between'] as const).map((what) => ({ connection, what }))))(
    "leaves out what a plain job's error quotes of an encrypted one, when a subscriber throws $what, on $connection",
    async ({ connection, what }) => {
      await using application = await boot({ QUEUE_DRIVER: connection });
      const seen = warnings();

      rethrowFromEvent(application, PlainBetweenJob.job, quoting[what]);
      await fail(application, PlainBetweenJob);
      expectWarning(seen, 'subscriber of marmeon:event', 'it may quote an error');
    },
  );

  it('names the encrypted job when a plain job in a worker throws the same object later', async () => {
    await using application = await boot();
    const queue = application.container.make(Queue);

    shared = new TokenError();
    await queue.dispatch(EncryptedSharedJob, {});
    await queue.dispatch(PlainSharedJob, {});
    await work(application);
    const stored = await application.container.make(QueueConnections).failed().all();
    const exception = stored.find((job) => job.payload.includes(PlainSharedJob.job))?.exception;
    const lines = logged.filter((line) => line.startsWith('Failed test.plain-shared'));
    const named = 'The data of test.encrypted-shared does not match its schema';

    expect(exception).toContain(named);
    expect(exception).not.toContain(SECRET);
    expect(lines).toEqual([expect.stringContaining(named)]);
    expect(lines.join()).not.toContain(SECRET);
  });

  it.each(connections)(
    "a plain job's own error keeps its text in the warning and is the same object, on %s",
    async (connection) => {
      await using application = await boot({ QUEUE_DRIVER: connection });
      const seen = warnings();
      const thrown: unknown[] = [];

      rethrowFromEvent(application, PlainJob.job, (error) => {
        thrown.push(error);

        return error;
      });
      await fail(application, PlainJob);
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBe(handed.thrown[0]);
      expect(seen).toEqual([expect.stringContaining(`bad token ${SECRET}`)]);
    },
  );

  it.each(connections)("an encrypted job's error without issues keeps its text in the warning, on %s", async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const seen = warnings();

    rethrowFromEvent(application, EncryptedRefusedJob.job, (error) => error);
    await fail(application, EncryptedRefusedJob);
    expect(seen).toEqual([expect.stringContaining(`refused ${SECRET}`)]);
  });

  it('hands failed(), JobFailed and the caller on sync the thrown object itself', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const caught = await fail(application, EncryptedJob);

    expect(handed.thrown).toHaveLength(1);
    expect(caught).toBe(handed.thrown[0]);
    expect(handed.failed[0]).toBe(handed.thrown[0]);
    expect(handed.events[0]).toBe(handed.thrown[0]);
    expect(handed.thrown[0]!.message).toBe(`bad token ${SECRET}`);
  });

  it.each(connections)('says that the job timed out though its error holds more than is read, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const reporting = application.container.make(ErrorReports);
    const caught = await fail(application, EncryptedSlowRowsJob);

    if (connection === 'sync') {
      reporting.report(caught, { source: 'request' });
      await reporting.flush();
      expect(JSON.stringify(reports)).toContain('timed out after 0.05s');
      expect(logged.join()).toContain('timed out after 0.05s');
    } else {
      const [exception] = await failedJobs(application);

      expect(exception).toContain('JobTimeoutError: test.encrypted-slow-rows timed out after 0.05s');
      expect(logged.filter((line) => line.startsWith('Failed test.encrypted-slow-rows'))).toEqual([
        expect.stringContaining('timed out after 0.05s'),
      ]);
    }
  });

  it('is named by its fields for a job queued encrypted whose class no longer is', async () => {
    await using application = await boot();
    const seen = warnings();

    onTestFinished(() => void (ToggledJob.encrypted = true));
    rethrowFromEvent(application, ToggledJob.job, (error) => error);
    await application.container.make(Queue).dispatch(ToggledJob, {});
    ToggledJob.encrypted = false;
    await work(application);
    await new Promise((resolve) => setImmediate(resolve));
    expectWarning(seen, 'subscriber of marmeon:event', 'fields: token');
  });

  it('stays out of what job.fail() makes of an error of another realm on sync', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const reporting = application.container.make(ErrorReports);
    const errors = errorsOf(application, 'queue.dispatch');
    const caught = await fail(application, EncryptedForeignJob);

    // The caller's error says what the job gave.
    expect((caught as Error).message).toContain(SECRET);
    reporting.report(caught, { source: 'request' });
    await reporting.flush();
    expect(JSON.stringify(reports)).toContain('fields: token');
    expect(errors.map(text).join()).toContain('fields: token');
    expect(`${errors.map(text).join()} ${JSON.stringify({ reports, logged })}`).not.toContain(SECRET);
  });
});

describe('what keepShown registers', () => {
  const withIssues = (value: string, key: string) =>
    Object.assign(new Error(`bad ${value}`), { issues: [{ message: value, path: [{ key }] }] });

  it("does not answer an encrypted job with a plain job's stand-in of an error between", () => {
    const token = withIssues(SECRET, 'token');

    keepShown('test.encrypted', true, token);
    const mid = Object.assign(new Error(`mid ${token.message}`, { cause: withIssues(OWN, 'own') }), { errors: [token] });

    keepShown('test.plain', false, new Error('outer', { cause: mid }));
    expect(text(shownError('test.plain', false, mid))).toContain(OWN);
    const asked = text(shownError('test.other', true, mid));

    expect(asked).toContain('fields: own');
    expect(asked).not.toContain(OWN);
    expect(asked).not.toContain(SECRET);
  });

  it('gives no stand-in to an error that quotes nothing', () => {
    const quiet = new Error('quiet');
    const found = Object.assign(new Error('outer', { cause: new TokenError() }), { errors: [quiet] });

    keepShown('test.encrypted', true, found);
    expect(shownFor(found)).toBeDefined();
    expect(shownFor(quiet)).toBeUndefined();

    // Nothing is left out here, though no text can be checked either.
    const unread = Object.defineProperty(new Error('row'), 'cause', {
      get: () => {
        throw new Error('no');
      },
    });
    const neighbour = new Error('neighbour');

    keepShown('test.plain', false, new AggregateError([unread, neighbour], 'group'));
    expect(shownFor(neighbour)).toBeUndefined();
  });

  it.each([false, true])('never throws an error of its own (encrypted: %s)', (encrypted) => {
    const revoked = Proxy.revocable(new Error('gone'), {});
    const trap = () => {
      throw new Error('trap');
    };
    const hostile = new Proxy(new Error('hostile'), new Proxy({}, { get: () => trap }) as ProxyHandler<Error>);

    revoked.revoke();

    for (const value of [revoked.proxy, hostile, Object.freeze(new TokenError()), 'text', NaN, null, Symbol('thrown')])
      expect(() => keepShown('test.job', encrypted, value)).not.toThrow();
  });

  type Field = 'message' | 'stack' | 'code' | 'status' | 'name' | 'cause' | 'detail';

  /**
   * An error around one with issues, which quotes it in `field` alone. Each field but `detail`, one of its own, is read from
   * the prototype, as a class with a getter has it: not found among the own properties.
   */
  const quotingIn = (field: Field) => {
    const token = new TokenError();
    const mid = Object.assign(new Error('import failed'), { errors: [token] });

    // The stack was made with the clean message and stays so.
    mid.stack = 'Error: import failed';

    if (field === 'detail') return Object.assign(mid, { detail: token.message });
    delete (mid as unknown as Record<string, unknown>)[field];
    Object.setPrototypeOf(mid, Object.create(Error.prototype, { [field]: { value: token.message } }) as object);

    return mid;
  };

  it.each(['message', 'stack', 'code', 'status', 'name', 'cause', 'detail'] as const)(
    'gives a stand-in to an error in between that quotes in its %s alone',
    (field) => {
      const mid = quotingIn(field);

      keepShown('test.encrypted', true, new Error('outer', { cause: mid }));
      const stand = shownFor(mid) as Error & { code?: unknown; status?: unknown; detail?: unknown };

      expect(stand).toBeDefined();
      // What does not quote stays.
      if (field === 'code') expect(stand.message).toBe('import failed');
      expect([text(stand), stand.cause, stand.code, stand.status, stand.detail].map(String).join()).not.toContain(SECRET);
    },
  );

  it("keeps a plain job's stand-in for plain jobs and replaces it once for an encrypted one", () => {
    const token = new TokenError();

    keepShown('test.encrypted', true, token);
    const held = Object.assign(new Error('plain failed'), { errors: [token] });

    keepShown('test.plain', false, held);
    const plain = shownFor(held);

    expect(plain).toBeDefined();
    keepShown('test.other-plain', false, new Error('outer', { cause: held }));
    expect(shownFor(held)).toBe(plain);

    keepShown('test.around', true, new Error('outer', { cause: held }));
    const asked = shownError('test.later', true, held);

    expect(asked).not.toBe(plain);
    expect(shownError('test.last', true, held)).toBe(asked);
  });

  it("leaves a plain job's stand-in where another plain job meets the error inside a marked one", () => {
    const errors: Error[] = [];
    const marked = Object.assign(new TokenError(), { errors });

    keepShown('test.encrypted', true, marked);
    const held = Object.assign(new Error('plain failed'), {
      issues: [{ message: OWN, path: [{ key: 'own' }] }],
      errors: [marked],
    });

    keepShown('test.plain', false, held);
    const plain = shownFor(held);

    // Added after the marked error was registered, so no encrypted job has met it.
    errors.push(held);
    keepShown('test.other-plain', false, new Error('outer', { cause: marked }));
    expect(plain).toBeDefined();
    expect(shownFor(held)).toBe(plain);
  });

  const invalid = (message: string, key = 'token') =>
    Object.assign(new Error(message), { issues: [{ message, path: [{ key }] }] });

  /** An error with issues that an encrypted job failed with. */
  const kept = (): TokenError => {
    const token = new TokenError();

    keepShown('test.encrypted', true, token);

    return token;
  };

  it('takes thousands of long messages that differ only at their end', { timeout: 5_000 }, () => {
    // Kept whole, each would be compared with the others to its last character, which takes far longer than the timeout.
    const query = 'select 1, '.repeat(1_800);
    const failed = Array.from({ length: 4_000 }, (_, index) => new Error(`${query}params: ${String(index).padStart(6, '0')}`));
    const error = new AggregateError([new TokenError(), ...failed], 'import failed');

    expect(text(shownError('test.encrypted', true, error))).toContain('import failed');
  });

  it('counts a long message as quoted where its start appears, without searching for all of it', () => {
    // Searching a text for all of this message takes seconds: the run matches long, everywhere.
    const message = `${'a'.repeat(20_000)}b${'a'.repeat(20_000)}`;
    const error = new Error('a'.repeat(440_000), { cause: invalid(message) });

    expect((shownError('test.encrypted', true, error) as Error).message).toContain('it may quote an error');
    const start = new Error(`row ${message.slice(0, 250)}`, { cause: invalid(message) });

    expect((shownError('test.encrypted', true, start) as Error).message).toContain('it may quote an error');
  });

  it("does not answer an encrypted job with an error that a plain job's registration found quoting", () => {
    const token = kept();
    const quoting = new Error(`mid ${token.message}`);

    keepShown('test.plain', false, new AggregateError([token, quoting], 'group'));
    expect(shownFor(quoting)).toBeDefined();
    const asked = text(shownError('test.other', true, quoting));

    expect(asked).toContain('it may quote an error');
    expect(asked).not.toContain(SECRET);
    const late = text(shownError('test.other', true, timeoutError('test.other timed out', quoting)));

    expect(late).toContain('test.other timed out');
    expect(late).toContain('it may quote an error');
    expect(late).not.toContain(SECRET);

    // An error around it that quotes its message.
    const around = new Error(`around: ${quoting.message}`, { cause: quoting });

    expect(text(shownError('test.other', true, around))).not.toContain(SECRET);

    // What is made of it and quotes it, without holding it.
    const made = new Error(`failed: ${quoting.message}`);

    showLike(made, quoting, (shown) => shown);
    expect(text(shownError('test.other', true, made))).not.toContain(SECRET);
  });

  it('leaves out every text of such an error, also where it quotes in its code alone', () => {
    const token = kept();
    const quoting = Object.assign(new Error('import failed'), { code: token.message });

    keepShown('test.plain', false, new AggregateError([token, quoting], 'group'));
    // The plain job's stand-in drops what quotes, and no more.
    expect((shownFor(quoting) as Error).message).toBe('import failed');
    const asked = shownError('test.other', true, quoting) as Error & { code?: unknown };

    expect([text(asked), asked.code].map(String).join()).not.toContain(SECRET);
  });

  it('names the fields of such an error that has issues of its own', () => {
    const token = kept();
    const quoting = invalid(`${token.message} ${OWN}`, 'own');

    keepShown('test.plain', false, new AggregateError([token, quoting], 'group'));
    expect(text(shownError('test.other', true, quoting))).toContain('fields: own');
  });

  it("keeps the text of a plain job's error that only holds one with issues", () => {
    const holding = new Error('plain failed', { cause: kept() });

    keepShown('test.plain', false, holding);
    const asked = shownError('test.other', true, holding) as Error;

    expect(asked.message).toBe('plain failed');
    expect(text(asked)).not.toContain(SECRET);
    const made = new Error('made');

    // The stand-in that `showLike` takes over from a plain job's is marked as such.
    showLike(made, holding, (shown) => shown);
    expect(shownFor(made)).toBeDefined();
    expect(shownError('test.other', true, made)).toBe(made);
  });

  it('gives a stand-in to an error without issues that a left-out error holds', () => {
    const row = new Error(`row ${SECRET}`);
    const token = Object.assign(new TokenError(), { cause: row });

    keepShown('test.encrypted', true, new Error('outer', { cause: token }));
    expect(shownFor(row)).toBeDefined();
    expect(text(shownError('test.other', true, row))).not.toContain(SECRET);
  });

  it('leaves out a text that quotes an error of another realm which a left-out error holds', () => {
    const row = runInNewContext(`new Error('row ' + secret)`, { secret: SECRET }) as Error;
    const token = Object.assign(new TokenError(), { cause: row });

    keepShown('test.encrypted', true, new Error(`outer: ${row.message}`, { cause: token }));
    expect(shownFor(row)).toBeDefined();
    const outer = new Error(`outer: ${row.message}`, { cause: token });

    expect(text(shownError('test.encrypted', true, outer))).not.toContain(SECRET);
  });

  it.each([
    ['quotes', (message: string) => message],
    [
      'throws',
      () => {
        throw new Error('no');
      },
    ],
  ])('gives a stand-in to an error in between whose enumerable getter %s', (_name, get) => {
    const token = new TokenError();
    const mid = Object.defineProperty(new Error('import failed', { cause: token }), 'detail', {
      enumerable: true,
      get: () => get(token.message),
    });

    keepShown('test.encrypted', true, new Error('outer', { cause: mid }));
    expect(shownFor(mid)).toBeDefined();
  });

  it('gives a stand-in to an error in between whose code cannot be read', () => {
    const mid = Object.defineProperty(new Error('import failed', { cause: new TokenError() }), 'code', {
      get: () => {
        throw new Error('no');
      },
    });

    keepShown('test.encrypted', true, new Error('outer', { cause: mid }));
    expect(shownFor(mid)).toBeDefined();
  });

  it('gives a stand-in to an error of another realm in between that quotes', () => {
    const token = new TokenError();
    const mid = runInNewContext(`new Error('mid ' + message)`, { message: token.message }) as Error;

    keepShown('test.encrypted', true, new Error('outer', { cause: Object.assign(mid, { cause: token }) }));
    expect(shownFor(mid)).toBeDefined();
    expect(text(shownError('test.other', true, mid))).not.toContain(SECRET);
  });

  it('keeps the texts of hundreds of errors beside dozens with issues', () => {
    const failed = Array.from({ length: 50 }, (_, index) => invalid(`bad row ${index}`));
    const others = rows(500);

    keepShown('test.encrypted', true, new AggregateError([...failed, ...others], 'import failed'));
    expect(shownFor(others.at(-1))).toBeUndefined();
  });

  it('stops comparing texts after a bounded amount of work, and then leaves them out', () => {
    const held = rows(10_000);
    const error = new AggregateError(held, 'import failed');

    keepShown('test.encrypted', true, error);
    // The text of the error itself is judged first.
    expect((shownFor(error) as Error).message).toBe('import failed');
    expect((shownFor(held[900]) as Error).message).toContain('it may quote an error');
  });
});
