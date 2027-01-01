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
import { shownFor } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { FlowFailedError, JobFailed, Queue, QueueServiceProvider, type JobPayload } from './index.ts';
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
          jobs: [EncryptedJob, PlainJob, QuietJob, OuterJob, ObjectJob],
          listeners: [listen(JobFailed, FailedRecorder)],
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
