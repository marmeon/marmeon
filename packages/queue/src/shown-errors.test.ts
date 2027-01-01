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
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { FlowFailedError, JobFailed, JobProcessed, Queue, QueueServiceProvider, type JobPayload } from './index.ts';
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
          jobs: [EncryptedJob, PlainJob, QuietJob, OuterJob, ObjectJob, ComposingJob, StrictJob, LeakingJob, ForwardingJob],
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

/** The errors the subscribers of `channel` are told. */
function errorsOf(application: Application, channel: 'queue.job' | 'queue.dispatch'): unknown[] {
  const errors: unknown[] = [];

  const error = (message: { readonly error: unknown }) => void errors.push(message.error);

  if (channel === 'queue.job') channels.subscribe(application, channel, { error });
  else channels.subscribe(application, channel, { error });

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

  it('is reduced in the dispatch entry inside a plain job, whose own error stays as it was', async () => {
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
    expect(jobs[1]).toBe(handed.thrown[0]);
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
