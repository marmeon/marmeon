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
  type ReportedError,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { JobFailed, Queue, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'payload-secret-77';
/** A value that passes for a class name and a code, which a reporter keeps as they are. */
const WORD = 'payload_secret_77';
const FIELDS = (job: string) => `The data of ${job} does not match its schema (fields: token).`;
const QUOTES = (job: string, name: string) =>
  `${job} threw (${name}). The error's text is left out: it may quote an error that is left out.`;

/** An error of an app's own validation: its text and its enumerable `issues` quote the value. */
const invalid = () =>
  Object.assign(new Error(`bad token ${SECRET}`), {
    issues: [{ message: `got ${SECRET}`, path: [{ key: 'token' }] }],
  });

const wrapped = (cause: unknown, message = 'the import failed') => new Error(message, { cause });

/** An error that quotes another one whole. */
const quoting = (quoted: Error, options?: ErrorOptions) => new Error(`the row failed: ${quoted.message}`, options);

/** An error that holds `held` under `key`; its own text shows nothing. */
const holding = (key: 'cause' | 'errors' | 'error', held: unknown) =>
  Object.assign(new Error('the import failed'), { [key]: held });

/** An `Error` of another realm: `instanceof Error` says no here, and its `cause` is not enumerable. */
const foreign = (cause: unknown): Error => runInNewContext(`new Error('the other realm failed', { cause })`, { cause }) as Error;

/** What `handle()` throws, by name. `visible`: what the reporter and the failed jobs still say. */
const shapes = {
  'the error itself': { error: invalid, visible: ['fields: token'] },
  'a cause that quotes a member': {
    error: () => {
      const leaf = invalid();

      return Object.assign(wrapped(quoting(leaf)), { errors: [leaf] });
    },
    visible: ['the import failed', 'it may quote an error that is left out'],
  },
  'a string cause one level deeper': {
    error: () => {
      const leaf = invalid();

      return Object.assign(wrapped(wrapped(`got: ${leaf.message}`, 'the row failed')), { errors: [leaf] });
    },
    visible: ['the import failed', 'the row failed'],
  },
  'a cycle whose inner error quotes the member': {
    error: () => {
      const leaf = invalid();
      const outer = new Error('the import failed');

      outer.cause = quoting(leaf, { cause: outer });

      return Object.assign(outer, { errors: [leaf] });
    },
    visible: ['the import failed', 'it may quote an error that is left out'],
  },
  'an error of another realm': { error: () => foreign(invalid()), visible: ['the other realm failed', 'fields: token'] },
  'an error of another realm inside a wrapper': {
    error: () => wrapped(foreign(invalid())),
    visible: ['the import failed'],
  },
  'an object that gives the value as its text, quoted': {
    error: () => {
      const leaf = { issues: invalid().issues, toString: () => `got ${SECRET}` };

      return wrapped(leaf, `the row failed: ${String(leaf)}`);
    },
    visible: ['it may quote an error that is left out', 'fields: token'],
  },
  'a cause that is a new error on each read': {
    error: () => {
      let reads = 0;

      return Object.defineProperty(new Error('the import failed'), 'cause', {
        get: () => Object.assign(invalid(), { message: `bad token ${SECRET}-${reads++}` }),
      });
    },
    visible: ['the import failed'],
  },
  'an array as cause': { error: () => holding('cause', [invalid()]), visible: ['the import failed'] },
  'allSettled results as cause': {
    error: () => holding('cause', [{ status: 'rejected', reason: invalid() }]),
    visible: ['the import failed'],
  },
  'a Set of errors': { error: () => holding('errors', new Set([invalid()])), visible: ['the import failed'] },
  'a record of errors': { error: () => holding('errors', { row: invalid() }), visible: ['the import failed'] },
  'a nested array of errors': { error: () => holding('errors', [[invalid()]]), visible: ['the import failed'] },
  'an array as error': { error: () => holding('error', [invalid()]), visible: ['the import failed'] },
  'an app wrapper with a cause': {
    error: () => wrapped(invalid()),
    visible: ['the import failed', 'fields: token'],
  },
  'two levels of wrappers': {
    error: () => wrapped(wrapped(invalid(), 'the row failed')),
    visible: ['the import failed', 'the row failed', 'fields: token'],
  },
  'a cycle that reaches the values past its members': {
    error: () => {
      const outer = new Error('the import failed');
      const inner = new Error('the row failed', { cause: outer });

      outer.cause = inner;

      return Object.assign(outer, { errors: [invalid()] });
    },
    visible: ['the import failed', 'the row failed'],
  },
  'an AggregateError': {
    error: () => {
      const leaf = invalid();

      return new AggregateError([new Error('fine'), leaf], `two rows failed: ${leaf.message}`);
    },
    visible: [QUOTES('test.shape', 'AggregateError')],
  },
  'a SuppressedError that quotes what it suppressed': {
    error: () => {
      const leaf = invalid();

      return new SuppressedError(new Error('disposal'), leaf, `disposing failed after: ${leaf.message}`);
    },
    visible: [QUOTES('test.shape', 'SuppressedError')],
  },
  'a Map of errors that the text quotes': {
    error: () => {
      const leaf = invalid();

      return Object.assign(new Error(`the import failed: ${leaf.message}`), { errors: new Map([['a', leaf]]) });
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
  // A cut object is never looked into, so no text around it can be checked.
  'an object with issues past the limit': {
    error: () =>
      Object.assign(new Error('the import failed'), {
        errors: [...Array.from({ length: 1100 }, () => ({})), { issues: invalid().issues }],
      }),
    visible: [QUOTES('test.shape', 'Error')],
  },
  'a text that quotes an error past the limit': {
    error: () => {
      const leaf = invalid();

      return Object.assign(new Error(`the import failed: ${leaf.message}`), {
        errors: [...Array.from({ length: 1100 }, () => new Error('fine')), leaf],
      });
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
  'a text that quotes an error far below the limit': {
    error: () => {
      const leaf = invalid();
      let cause: Error = leaf;

      for (let level = 0; level < 11; level++) cause = wrapped(cause, `level ${level}`);

      return wrapped(cause, `the import failed: ${leaf.message}`);
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
  // An error that holds no other hides nothing, so the text around it can be checked.
  'more errors than the limit that hold no others': {
    error: () => new AggregateError([invalid(), ...Array.from({ length: 1100 }, () => new Error('fine'))], 'many rows failed'),
    visible: ['many rows failed'],
  },
  'a text that quotes a settled result past the limit': {
    error: () => {
      const reason = invalid();
      const results = [
        ...Array.from({ length: 1100 }, () => ({ status: 'fulfilled', value: 1 })),
        { status: 'rejected', reason },
      ];

      return new Error(`the import failed: ${reason.message}`, { cause: results });
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
  'a cause whose message cannot be read': {
    error: () =>
      wrapped(
        Object.defineProperty(invalid(), 'message', {
          get: (): never => {
            throw new Error(SECRET);
          },
        }),
        `the row failed: ${SECRET}`,
      ),
    visible: [QUOTES('test.shape', 'Error'), 'fields: token'],
  },
  'a cause that can be read only once': {
    error: () => {
      const leaf = invalid();
      let reads = 0;

      return Object.defineProperty(new Error(`the import failed: ${SECRET}`), 'cause', {
        get: () => {
          if (reads++ > 0) throw new Error(SECRET);

          return leaf;
        },
      });
    },
    visible: [`test.shape threw (Error). The error's text is left out`],
  },
  'a wrapper whose name cannot be read': {
    error: () =>
      Object.defineProperty(wrapped(invalid(), `the import failed: ${SECRET}`), 'name', {
        get: (): never => {
          throw new Error(SECRET);
        },
      }),
    visible: ['it cannot be read', 'fields: token'],
  },
  'a text that quotes what the left-out error holds': {
    error: () => {
      const inner = new Error(`row ${SECRET}`);
      const leaf = Object.assign(new Error('bad token', { cause: inner }), { issues: invalid().issues });

      return wrapped(leaf, `the row failed: ${inner.message}`);
    },
    visible: [QUOTES('test.shape', 'Error'), 'fields: token'],
  },
  'a text that quotes an object with issues that the left-out error holds': {
    error: () => {
      const inner = { issues: invalid().issues, toString: () => `row ${SECRET}` };
      const leaf = Object.assign(new Error('bad token', { cause: inner }), { issues: invalid().issues });

      return wrapped(leaf, `the row failed: ${String(inner)}`);
    },
    visible: [QUOTES('test.shape', 'Error'), 'fields: token'],
  },
  'an object that the left-out error holds and whose issues cannot be read': {
    error: () => {
      const inner = Object.defineProperty({}, 'issues', {
        get: (): never => {
          throw new Error(SECRET);
        },
      });
      const leaf = Object.assign(new Error('bad token', { cause: inner }), { issues: invalid().issues });

      return wrapped(leaf, `the row failed: ${SECRET}`);
    },
    visible: [QUOTES('test.shape', 'Error'), 'fields: token'],
  },
  'a wrapper with its own name, code and status': {
    error: () => Object.assign(wrapped(invalid()), { name: 'ImportError', code: 'E_IMPORT', status: 502 }),
    visible: ['the import failed', 'fields: token'],
  },
  'a name, code and stack that quote': {
    error: () => {
      const leaf = Object.assign(new Error(WORD), { issues: invalid().issues });

      return Object.assign(wrapped(leaf), { name: leaf.message, code: leaf.message, stack: `trace: ${leaf.message}` });
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
  'a SuppressedError that quotes': {
    error: () => {
      const cause = invalid();

      return new SuppressedError(cause, new Error('the first'), `After-rollback work failed: ${cause.message}`);
    },
    visible: [QUOTES('test.shape', 'SuppressedError')],
  },
  'an unreadable cause': {
    error: () =>
      Object.defineProperty(new Error(`the import failed ${SECRET}`), 'cause', {
        get: (): never => {
          throw new Error(SECRET);
        },
      }),
    visible: [`test.shape threw (Error). The error's text is left out: its causes cannot be read.`],
  },
  // What is below the limit is not looked at, so it counts as holding values.
  'causes deeper than the limit': {
    error: () => {
      let error = new Error('level 0');

      for (let level = 1; level < 14; level++) error = wrapped(error, `level ${level}`);

      return Object.assign(error, { attachment: SECRET });
    },
    visible: [QUOTES('test.shape', 'Error')],
  },
} satisfies Record<string, { error: () => Error; visible: readonly string[] }>;

type Shape = keyof typeof shapes;

const reports: ErrorReport[] = [];
/** Every line the app logs, with its fields. */
const logged: string[] = [];
const captureWith = (bindings: Record<string, unknown>): Logger => {
  const write = (message: string, context?: Record<string, unknown>) =>
    void logged.push(`${message} ${JSON.stringify({ ...bindings, ...context })}`);

  return {
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: (more) => captureWith({ ...bindings, ...more }),
  };
};
/** Set: the listener of `JobFailed` throws what it was handed. */
let rethrowing = false;
/** What `handle()` threw, and what `failed()` and `JobFailed` were handed. */
const handed = { thrown: [] as Error[], failed: [] as Error[], events: [] as Error[] };

const raise = (error: Error): never => {
  handed.thrown.push(error);
  throw error;
};

const untilAborted = (job: JobContext) => new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));

class TimedOutJob {
  static readonly job = 'test.timed-out';
  static readonly schema = v.object({ silent: v.optional(v.boolean()) });
  static readonly encrypted = true;
  static readonly timeout = 0.05;

  async handle(payload: JobPayload<typeof TimedOutJob>, job: JobContext): Promise<never> {
    await untilAborted(job);

    // `silent`: an error with issues and no message.
    return raise(payload.silent ? Object.assign(new Error(), { issues: invalid().issues }) : invalid());
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class RetriedJob {
  static readonly job = 'test.retried';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly tries = 2;
  static readonly backoff = [0];
  static retryDelay(_attempt: number, error: Error): never {
    throw error;
  }

  handle(): never {
    return raise(invalid());
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({ wrap: v.boolean(), list: v.optional(v.boolean()) });
  handle(payload: JobPayload<typeof PlainJob>): never {
    if (payload.list) return raise(holding('cause', [invalid()]));

    return raise(payload.wrap ? wrapped(invalid()) : invalid());
  }
}

class ShapeJob {
  static readonly job = 'test.shape';
  static readonly schema = v.object({ shape: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof ShapeJob>): never {
    return raise(shapes[payload.shape as Shape].error());
  }
}

/** Set: the class no longer says `static encrypted`, as after a release that drops it. */
let dropped = false;

class DroppedJob {
  static readonly job = 'test.dropped';
  static readonly schema = v.object({});
  static readonly tries = 2;
  static readonly backoff = [0];
  static get encrypted(): boolean {
    return !dropped;
  }

  handle(): never {
    return raise(invalid());
  }

  failed(): never {
    throw invalid();
  }
}

class PlainRetriedJob {
  static readonly job = 'test.plain-retried';
  static readonly schema = v.object({});
  static readonly tries = 2;
  static readonly backoff = [0];
  static retryDelay(_attempt: number, error: Error): never {
    throw error;
  }

  handle(): never {
    return raise(invalid());
  }

  failed(): never {
    throw invalid();
  }
}

class NoIssuesJob {
  static readonly job = 'test.no-issues';
  static readonly schema = v.object({ rows: v.optional(v.number()) });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof NoIssuesJob>): never {
    if (payload.rows) {
      const body = { rows: Array.from({ length: payload.rows }, (_, id) => ({ id })) };

      return raise(Object.assign(wrapped(body, 'the sync failed'), { host: 'mail.example.test' }));
    }

    const root = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });

    return raise(Object.assign(wrapped(root, 'the sync failed'), { host: 'mail.example.test' }));
  }
}

class InnerJob {
  static readonly job = 'test.inner';
  static readonly schema = v.object({ token: v.number() });
  static readonly encrypted = true;
  handle(): void {}
}

class OuterJob {
  static readonly job = 'test.outer';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Queue];
  readonly #queue: Queue;
  constructor(queue: Queue) {
    this.#queue = queue;
  }

  async handle(): Promise<void> {
    await this.#queue.dispatch(InnerJob, { token: SECRET } as never);
  }
}

class ResultJob {
  static readonly job = 'test.result';
  static readonly schema = v.object({});
  static readonly result = v.object({ token: v.number() });
  static readonly encrypted = true;
  handle(): { token: number } {
    return { token: SECRET as never };
  }
}

class RethrowingJob {
  static readonly job = 'test.rethrowing';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    throw new Error('refused');
  }

  failed(): never {
    throw invalid();
  }
}

class Collecting implements ErrorReporter {
  report(report: ErrorReport): void {
    reports.push(report);
  }
}

class ReportingProvider {
  static errorReporters = [Collecting];
}

class FailedRecorder {
  handle(event: JobFailed): void {
    handed.events.push(event.error);
    if (rethrowing) throw event.error;
  }
}

async function boot(env: Record<string, string> = {}): Promise<Application> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-wrapped-'),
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
            TimedOutJob,
            RetriedJob,
            PlainJob,
            ShapeJob,
            DroppedJob,
            PlainRetriedJob,
            NoIssuesJob,
            InnerJob,
            OuterJob,
            ResultJob,
            RethrowingJob,
          ],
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
  await application.container.make(ErrorReports).flush();
}

const exceptions = async (application: Application): Promise<string[]> =>
  (await application.container.make(QueueConnections).failed().all()).map((job) => job.exception);

const lines = (start: string) => logged.filter((line) => line.startsWith(start));

const messages = (error: ReportedError | undefined): string[] => (error ? [error.message, ...messages(error.cause)] : []);

afterEach(() => {
  rethrowing = false;
  dropped = false;
  reports.length = 0;
  logged.length = 0;
  handed.thrown.length = 0;
  handed.failed.length = 0;
  handed.events.length = 0;
});

describe('an error with issues that another error wraps', () => {
  it('stays out of everything when a timeout wraps it, and reaches failed() and JobFailed as it was', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(TimedOutJob, {});
    await work(application);
    expect(reports).toHaveLength(1);
    expect(messages(reports[0]!.error)).toEqual(['test.timed-out timed out after 0.05s', FIELDS('test.timed-out')]);
    const [exception] = await exceptions(application);

    expect(exception).toContain('fields: token');
    expect(lines('Failed test.timed-out')).toHaveLength(1);
    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);

    for (const [error] of [handed.failed, handed.events]) {
      expect(error!.name).toBe('JobTimeoutError');
      expect(error!.cause).toBe(handed.thrown[0]);
    }

    expect(handed.thrown[0]).toMatchObject(invalid());
    expect(handed.thrown[0]!.message).toBe(`bad token ${SECRET}`);
  });

  it('is named by its fields in the retry lines and the failed job of an encrypted job', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(RetriedJob, {});
    await work(application);
    const [exception] = await exceptions(application);

    expect(lines('Attempt 1 of 2 of test.retried failed, again in 0s')).toEqual([expect.stringContaining('fields: token')]);
    expect(lines('Retry delay of test.retried')).toEqual([expect.stringContaining('fields: token')]);
    expect(lines('Failed test.retried')).toEqual([expect.stringContaining('fields: token')]);
    expect(exception).toContain('fields: token');
    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);
  });

  it.each([false, true])('keeps the text of a plain job in its log and failed job (wrapped: %s)', async (wrap) => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(PlainJob, { wrap });
    await work(application);
    const [exception] = await exceptions(application);

    expect(exception).toContain(`bad token ${SECRET}`);
    expect(lines('Failed test.plain')).toEqual([expect.stringContaining(wrap ? 'the import failed' : `bad token ${SECRET}`)]);
    expect(messages(reports[0]?.error)).toEqual(wrap ? ['the import failed', FIELDS('test.plain')] : [FIELDS('test.plain')]);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
  });

  it('stays out of the reports of a plain job that holds it in an array', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(PlainJob, { wrap: false, list: true });
    await work(application);
    expect(messages(reports[0]?.error)).toEqual(['the import failed']);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
  });

  it.each(['database', 'sync'])('is left out of the line for a JobFailed listener that throws it, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);

    rethrowing = true;
    if (connection === 'sync') await queue.dispatch(ShapeJob, { shape: 'the error itself' }).catch(() => {});
    else {
      await queue.dispatch(ShapeJob, { shape: 'the error itself' });
      await work(application);
    }

    expect(lines('A listener of JobFailed failed')).toEqual([expect.stringContaining('fields: token')]);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(handed.events[0]).toBe(handed.thrown[0]);
  });

  it.each(Object.keys(shapes) as Shape[])('stays out of everything: %s', async (shape) => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(ShapeJob, { shape });
    await work(application);
    expect(reports).toHaveLength(1);
    const [exception] = await exceptions(application);

    expect(lines('Failed test.shape')).toHaveLength(1);

    for (const visible of shapes[shape].visible) {
      expect.soft(messages(reports[0]!.error).join('\n')).toContain(visible);
      expect.soft(exception).toContain(visible);
    }

    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);
    // What is no `Error` of this realm reaches `JobFailed` as an `Error` made of it.
    if (handed.thrown[0] instanceof Error) expect(handed.events[0]).toBe(handed.thrown[0]);
  });

  it('copies the name, text, stack, code and status of an error around it', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(ShapeJob, { shape: 'a wrapper with its own name, code and status' });
    await work(application);
    const { stack } = handed.thrown[0]!;

    expect(reports[0]!.error).toMatchObject({
      name: 'ImportError',
      message: 'the import failed',
      stack,
      code: 'E_IMPORT',
      status: 502,
      cause: { name: 'Error', message: FIELDS('test.shape') },
    });
    const [exception] = await exceptions(application);

    expect(exception!.startsWith(`${stack}\n{"status":502,"code":"E_IMPORT"}\nCaused by: Error: ${FIELDS('test.shape')}\n`)).toBe(
      true,
    );
  });

  it('drops a name, a code and a stack that quote it', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(ShapeJob, { shape: 'a name, code and stack that quote' });
    await work(application);
    expect(reports[0]!.error).toMatchObject({ name: 'Error', code: undefined });
    expect(JSON.stringify({ reports, logged, exceptions: await exceptions(application) })).not.toContain(WORD);
  });

  it('treats a record queued encrypted as encrypted when its class no longer says so', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(DroppedJob, {});
    dropped = true;
    await work(application);
    const [exception] = await exceptions(application);
    const named = [expect.stringContaining('fields: token')];

    expect(lines('Attempt 1 of 2 of test.dropped failed')).toEqual(named);
    expect(lines('Failed test.dropped')).toEqual(named);
    expect(lines('failed() of test.dropped threw')).toEqual(named);
    expect(exception).toContain('fields: token');
    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);
  });

  it.each(['database', 'sync'])('keeps the text in every line of a plain job, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);

    rethrowing = true;
    if (connection === 'sync') await queue.dispatch(PlainRetriedJob, {}).catch(() => {});
    else {
      await queue.dispatch(PlainRetriedJob, {});
      await work(application);
    }

    const text = [expect.stringContaining(`bad token ${SECRET}`)];

    expect(lines('failed() of test.plain-retried threw')).toEqual(text);
    expect(lines('A listener of JobFailed failed')).toEqual(text);

    if (connection === 'database') {
      expect(lines('Attempt 1 of 2 of test.plain-retried failed')).toEqual(text);
      expect(lines('Retry delay of test.plain-retried')).toEqual(text);
    }
  });

  it('names the fields in the line of a failed plain sync batch member', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container.make(Queue).batch([[PlainJob, { wrap: false }]], { allowFailures: true });
    expect(lines('Failed test.plain')).toEqual([expect.stringContaining('fields: token')]);
    expect(JSON.stringify(lines('Failed test.plain'))).not.toContain(SECRET);
  });

  it('changes nothing about an error that carries no issues', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(NoIssuesJob, {});
    await work(application);
    expect(reports[0]!.error).toMatchObject({
      message: 'the sync failed',
      cause: { message: 'connection refused', code: 'ECONNREFUSED' },
    });
    const [exception] = await exceptions(application);

    expect(exception).toContain('mail.example.test');
    expect(exception).toContain('Caused by: Error: connection refused');
    expect(lines('Failed test.no-issues')).toEqual([expect.stringContaining('the sync failed')]);
  });

  it('keeps the text and properties of an error without issues whose cause is a large response body', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(NoIssuesJob, { rows: 500 });
    await work(application);
    expect(reports[0]!.error.message).toBe('the sync failed');
    const [exception] = await exceptions(application);

    expect(exception).toContain('mail.example.test');
    expect(lines('Failed test.no-issues')).toEqual([expect.stringContaining('the sync failed')]);
  });

  it('keeps the text of a timeout around an error with issues and no message', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(TimedOutJob, { silent: true });
    await work(application);
    expect(messages(reports[0]?.error)).toEqual(['test.timed-out timed out after 0.05s', FIELDS('test.timed-out')]);
    expect(lines('Failed test.timed-out')).toEqual([expect.stringContaining('test.timed-out timed out after 0.05s')]);
    const [exception] = await exceptions(application);

    expect(exception).toContain('JobTimeoutError: test.timed-out timed out after 0.05s');
    expect(exception).toContain('fields: token');
  });

  it("keeps the inner job's name when an encrypted job dispatches a wrong payload", async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(OuterJob, {});
    await work(application);
    const [exception] = await exceptions(application);

    expect(exception).toContain('test.inner');
    expect(exception).toContain('fields: token');
    expect(messages(reports[0]?.error).join('\n')).toContain('test.inner');
    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);
  });

  it('says it is the result of an encrypted job that does not match', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(ResultJob, {});
    await work(application);
    const text = 'The result of test.result does not match its schema (fields: token).';
    const [exception] = await exceptions(application);

    expect(messages(reports[0]?.error)).toEqual([text]);
    expect(exception).toContain(text);
    expect(lines('Failed test.result')).toEqual([expect.stringContaining(text)]);
    expect(JSON.stringify({ reports, logged, exception })).not.toContain(SECRET);
  });

  it.each(['database', 'sync'])('is left out of the line for a failed() that throws it, on %s', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);

    if (connection === 'sync') await queue.dispatch(RethrowingJob, {}).catch(() => {});
    else {
      await queue.dispatch(RethrowingJob, {});
      await work(application);
    }

    expect(lines('failed() of test.rethrowing threw')).toEqual([expect.stringContaining('fields: token')]);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it('is left out of the line for a sync batch member whose error quotes it', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container
      .make(Queue)
      .batch([[ShapeJob, { shape: 'a SuppressedError that quotes' }]], { allowFailures: true });
    expect(lines('Failed test.shape')).toEqual([expect.stringContaining(QUOTES('test.shape', 'SuppressedError'))]);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it('logs the outer text only for a sync batch member that timed out, and hands failed() the original cause', async () => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container.make(Queue).batch([[TimedOutJob, {}]], { allowFailures: true });
    expect(lines('Failed test.timed-out')).toEqual([expect.stringContaining('test.timed-out timed out after 0.05s')]);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(handed.failed[0]!.cause).toBe(handed.thrown[0]);
  });
});
