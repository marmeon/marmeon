import { Cache, CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  createApplication,
  ErrorReports,
  listen,
  Logger,
  type Application,
  type ErrorReport,
  type ErrorReporter,
  type StandardSchemaV1,
} from '@marmeon/core';
import { isThrown, thrownName } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import {
  JobFailed,
  JobProcessing,
  Queue,
  QueueServiceProvider,
  throttleExceptions,
  type JobContext,
  type JobPayload,
} from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
const SECRET = 'payload-secret-77';

const boom = (): never => {
  throw new Error(SECRET);
};

/** An `Error` with `key` replaced by a getter that throws (with {@link SECRET} as its text). */
const guarded = (key: string, enumerable = false, message = 'unreadable'): Error =>
  Object.defineProperty(new Error(message), key, { get: boom, enumerable, configurable: true });

const withMessage = (message: unknown): Error => Object.defineProperty(new Error(), 'message', { value: message });

/** A value whose class cannot be asked: `instanceof` throws. */
const revoked = (): unknown => {
  const { proxy, revoke } = Proxy.revocable({}, {});

  revoke();

  return proxy;
};

/** Values `handle()` can throw whose text, class or fields cannot be read. */
const thrown = {
  'an Error with message undefined': () => withMessage(undefined),
  'an Error with an object as message': () => withMessage({ code: 1 }),
  'an Error whose message has a toString() that throws': () => withMessage({ toString: boom }),
  'an Error whose message getter throws': () => guarded('message'),
  'an object without a prototype': () => Object.create(null) as unknown,
  'an object whose toString() throws': () => ({ toString: boom }),
  'an Error with an enumerable getter that throws': () => guarded('detail', true),
  'an Error whose stack getter throws': () => guarded('stack'),
  'an Error whose issues getter throws': () => guarded('issues'),
  'a revoked Proxy': revoked,
} satisfies Record<string, () => unknown>;

type How = keyof typeof thrown;
const cases = Object.keys(thrown) as How[];

const reports: ErrorReport[] = [];
const logged: string[] = [];
const capture: Logger = {
  debug() {},
  info() {},
  warn: (message) => void logged.push(message),
  error: (message) => void logged.push(message),
  child: () => capture,
};
/** What `failed()`, `JobFailed` and `retryDelay` were handed. */
const handed = { failed: [] as unknown[], events: [] as unknown[], delays: [] as unknown[], next: 0, values: [] as unknown[] };
/** Set: the listener of `JobProcessing` throws a value without a string form. */
let listenerThrows = false;
/** What the schemas below do at run time; `undefined` while a job is dispatched. */
let schemaThrows: (() => unknown) | undefined;

class ThrowingJob {
  static readonly job = 'test.throwing';
  static readonly schema = v.object({ how: v.string() });

  handle(payload: JobPayload<typeof ThrowingJob>): never {
    const value = thrown[payload.how as How]();

    handed.values.push(value);
    throw value;
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class RetryJob {
  static readonly job = 'test.retry';
  static readonly schema = v.object({});
  static readonly tries = 2;
  static retryDelay(_attempt: number, error: Error): number {
    handed.delays.push(error);

    return 60;
  }

  handle(): never {
    throw Object.create(null);
  }
}

class NextJob {
  static readonly job = 'test.next';
  static readonly schema = v.object({});
  handle(): void {
    handed.next++;
  }
}

class FailingJob {
  static readonly job = 'test.failing';
  static readonly schema = v.object({ how: v.string() });

  handle(payload: JobPayload<typeof FailingJob>, job: JobContext): void {
    const reason = payload.how === 'a revoked Proxy' ? revoked() : Object.create(null);

    handed.values.push(reason);
    job.fail(reason as never);
  }
}

class FailedThrowsJob {
  static readonly job = 'test.failed-throws';
  static readonly schema = v.object({});
  handle(): never {
    throw new Error('refused');
  }

  failed(): never {
    throw Object.create(null);
  }
}

class UniqueJob {
  static readonly job = 'test.unique';
  static readonly schema = v.object({});
  handle(): void {}
}

class ThrottledJob {
  static readonly job = 'test.throttled';
  static readonly schema = v.object({ how: v.string() });
  static readonly middleware = [
    throttleExceptions({
      allow: 1,
      decay: 60,
      when: (error) => {
        handed.delays.push(error);

        return false;
      },
    }),
  ];

  handle(payload: JobPayload<typeof ThrottledJob>): never {
    const value = thrown[payload.how as How]();

    handed.values.push(value);
    throw value;
  }
}

/** Its error is counted, by a counter the cache of the test refuses to write. */
class ThrottledCountingJob {
  static readonly job = 'test.counting';
  static readonly schema = v.object({});
  static readonly middleware = [throttleExceptions({ allow: 5, decay: 60 })];
  handle(): never {
    throw new Error('refused');
  }
}

/** Rejects with a revoked Proxy once its timeout aborted it. */
class TimedOutJob {
  static readonly job = 'test.timed-out';
  static readonly schema = v.object({});
  static readonly timeout = 0.05;

  async handle(_payload: unknown, job: JobContext): Promise<never> {
    await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
    throw revoked();
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class ProcessingListener {
  handle(): void {
    if (listenerThrows) throw Object.create(null);
  }
}

const throwing = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) => {
      if (schemaThrows) throw schemaThrows();

      return { value };
    },
  },
} as never as StandardSchemaV1<string>;

class ResultJob {
  static readonly job = 'test.result';
  static readonly schema = v.object({});
  static readonly result = throwing;
  handle(): string {
    return 'x';
  }

  failed(_payload: unknown, error: Error): void {
    handed.failed.push(error);
  }
}

class SecretResultJob {
  static readonly job = 'test.secret-result';
  static readonly schema = v.object({});
  static readonly result = throwing;
  static readonly encrypted = true;
  handle(): string {
    return 'x';
  }
}

/** Errors whose `issues` cannot be read or described, each with a value in the error's own text. */
const undescribable = {
  'an issues getter that throws': () => guarded('issues', false, SECRET),
  'a path getter that throws': () =>
    Object.assign(new Error(SECRET), {
      issues: [
        {
          message: 'x',
          get path(): never {
            return boom();
          },
        },
      ],
    }),
};

class UndescribableJob {
  static readonly job = 'test.undescribable';
  static readonly schema = v.object({ how: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof UndescribableJob>, _job: JobContext): never {
    throw undescribable[payload.how as keyof typeof undescribable]();
  }
}

/** What stands for an error of `test.undescribable` whose issues cannot be read. */
const LEFT_OUT = "test.undescribable threw (Error). The error's text is left out: its issues cannot be read.";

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
  }
}

async function boot(env: Record<string, string> = {}): Promise<Application> {
  const clock = new TestClock();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-unreadable-'),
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
            ThrowingJob,
            RetryJob,
            NextJob,
            ResultJob,
            SecretResultJob,
            UndescribableJob,
            FailingJob,
            FailedThrowsJob,
            UniqueJob,
            ThrottledJob,
            ThrottledCountingJob,
            TimedOutJob,
          ],
          listeners: [listen(JobFailed, FailedRecorder), listen(JobProcessing, ProcessingListener)],
        },
      ],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test', ...env },
      override: (container) => void (container.instance(Clock, clock), container.instance(Logger, capture)),
    },
  );

  await migrate(application.container.make(Connections));

  return application;
}

/** One worker run over what is queued; a run that rejects is named, never printed (its error may be unreadable). */
async function work(application: Application): Promise<unknown> {
  const result = await application.container
    .make(QueueConnections)
    .worker('database', 10)
    .run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 4 })
    .then(
      (ran) => ran,
      (error: unknown) => ({ rejected: thrownName(error) }),
    );

  await application.container.make(ErrorReports).flush();

  return result;
}

const failedJobs = (application: Application) => application.container.make(QueueConnections).failed().all();

const areErrors = (values: unknown[]): boolean[] => values.map((value) => value instanceof Error);

afterEach(() => {
  reports.length = 0;
  logged.length = 0;
  handed.failed.length = 0;
  handed.events.length = 0;
  handed.delays.length = 0;
  handed.values.length = 0;
  handed.next = 0;
  schemaThrows = undefined;
  listenerThrows = false;
});

describe('a job that fails with an error that cannot be read', () => {
  it.each(cases)('ends for good, with every effect of a failure: %s', async (how) => {
    await using application = await boot();
    const queue = application.container.make(Queue);
    const unique = { unique: 'key', uniqueFor: 600 };

    await queue.dispatch(ThrowingJob, { how }, unique);
    await queue.dispatch(NextJob, {});
    expect(await work(application)).toMatchObject({ processed: 2, failed: 1 });
    expect.soft(handed.next).toBe(1);
    expect.soft((await failedJobs(application)).map((job) => job.job)).toEqual(['test.throwing']);
    expect.soft(logged.filter((line) => line.startsWith('Failed test.throwing'))).toHaveLength(1);
    expect.soft(reports).toHaveLength(1);
    expect.soft(areErrors(handed.failed)).toEqual([true]);
    expect.soft(areErrors(handed.events)).toEqual([true]);
    // An `Error` is handed on as it is.
    if (isThrown(handed.values[0], Error)) {
      expect.soft(handed.failed[0] === handed.values[0]).toBe(true);
      expect.soft(handed.events[0] === handed.values[0]).toBe(true);
    }

    expect(await queue.dispatch(ThrowingJob, { how }, unique)).toEqual(expect.any(String));
  });

  it('ends for good when the static result throws such an error', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(ResultJob, {});
    schemaThrows = () => withMessage(undefined);
    expect(await work(application)).toMatchObject({ processed: 1, failed: 1 });
    expect.soft(await failedJobs(application)).toHaveLength(1);
    expect.soft(logged.filter((line) => line.startsWith('Failed test.result'))).toHaveLength(1);
    expect.soft(reports).toHaveLength(1);
    expect.soft(areErrors(handed.failed)).toEqual([true]);
    expect.soft(areErrors(handed.events)).toEqual([true]);
  });

  it('is retried: the line says so and retryDelay is called with an Error', async () => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(RetryJob, {});
    expect(await work(application)).toMatchObject({ processed: 1, released: 1 });
    expect.soft(logged.filter((line) => line.includes('failed, again in 60s'))).toHaveLength(1);
    expect.soft(areErrors(handed.delays)).toEqual([true]);
  });

  it.each(['database', 'sync'])('after its timeout is reported as a timeout, on the %s connection', async (connection) => {
    await using application = await boot({ QUEUE_DRIVER: connection });
    const queue = application.container.make(Queue);

    if (connection === 'sync') await queue.dispatch(TimedOutJob, {}).catch(() => {});
    else {
      await queue.dispatch(TimedOutJob, {});
      expect(await work(application)).toMatchObject({ processed: 1, failed: 1 });
    }

    expect(handed.failed).toMatchObject([{ name: 'JobTimeoutError', message: 'test.timed-out timed out after 0.05s' }]);
  });

  describe('on the sync connection', () => {
    const syncCases: How[] = ['an object without a prototype', 'an Error whose issues getter throws', 'a revoked Proxy'];

    it.each(syncCases)('a single dispatch rejects with it after failed() and JobFailed: %s', async (how) => {
      await using application = await boot({ QUEUE_DRIVER: 'sync' });
      const rejected = await application.container
        .make(Queue)
        .dispatch(ThrowingJob, { how })
        .then(
          () => undefined,
          (error: unknown) => ({ error }),
        );

      expect.soft(rejected !== undefined && rejected.error === handed.values[0]).toBe(true);
      expect.soft(areErrors(handed.failed)).toEqual([true]);
      expect.soft(areErrors(handed.events)).toEqual([true]);
    });

    it.each(syncCases)('a batch member ends and the rest of the batch runs: %s', async (how) => {
      await using application = await boot({ QUEUE_DRIVER: 'sync' });
      const rejected = await application.container
        .make(Queue)
        .batch(
          [
            [ThrowingJob, { how }],
            [NextJob, {}],
          ],
          { allowFailures: true },
        )
        .then(
          () => undefined,
          (error: unknown) => thrownName(error),
        );

      expect(rejected).toBeUndefined();
      expect.soft(handed.next).toBe(1);
      expect.soft(logged.filter((line) => line.startsWith('Failed test.throwing'))).toHaveLength(1);
      expect.soft(areErrors(handed.failed)).toEqual([true]);
      expect.soft(areErrors(handed.events)).toEqual([true]);
    });
  });
});

describe('an unreadable error of an encrypted job', () => {
  const everything = async (application: Application) =>
    JSON.stringify({ logged, reports, failed: await failedJobs(application) });

  it.each([
    {
      what: 'a message getter that throws, the value in its stack',
      error: () => Object.defineProperty(guarded('message'), 'stack', { value: `Error: ${SECRET}` }),
    },
    { what: 'a message object whose toString() gives the value', error: () => withMessage({ toString: () => SECRET }) },
    { what: 'an issues getter that throws, the value in the text', error: () => guarded('issues', false, SECRET) },
  ])('thrown by the static result shows no value: $what', async ({ error }) => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(SecretResultJob, {});
    schemaThrows = error;
    expect(await work(application)).toMatchObject({ processed: 1, failed: 1 });
    expect(reports).toHaveLength(1);
    expect(await failedJobs(application)).toHaveLength(1);
    expect(await everything(application)).not.toContain(SECRET);
  });

  it.each(Object.keys(undescribable))('is reported by its job and class only when its issues are unreadable: %s', async (how) => {
    await using application = await boot();

    await application.container.make(Queue).dispatch(UndescribableJob, { how });
    expect(await work(application)).toMatchObject({ processed: 1, failed: 1 });
    expect(reports.map((report) => report.error.message)).toEqual([LEFT_OUT]);
    expect(logged.filter((line) => line.startsWith('Failed test.undescribable'))).toHaveLength(1);
    expect(JSON.stringify(reports)).not.toContain(SECRET);
  });

  it.each(Object.keys(undescribable))('is logged by its job and class only as a sync batch member: %s', async (how) => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });

    await application.container.make(Queue).batch([[UndescribableJob, { how }]], { allowFailures: true });
    expect(logged.filter((line) => line.startsWith('Failed test.undescribable'))).toEqual([
      `Failed test.undescribable: ${LEFT_OUT}`,
    ]);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });
});

describe('a value without a string form at the other places of the sync connection', () => {
  const sync = () => boot({ QUEUE_DRIVER: 'sync' });
  /** The rejection of a dispatch, as a value that may be unreadable itself. */
  const rejection = (dispatch: Promise<unknown>) =>
    dispatch.then(
      () => undefined,
      (error: unknown) => ({ error }),
    );

  it('is named in the warning for the bookkeeping in the cache', async () => {
    await using application = await sync();

    vi.spyOn(application.container.make(Cache), 'increment').mockRejectedValue(Object.create(null));
    await rejection(application.container.make(Queue).dispatch(ThrottledCountingJob, {}));
    expect(logged).toContain('Could not do the bookkeeping of test.counting in the cache: an error');
  });

  it('is named in the warning for a unique lock that cannot be freed', async () => {
    await using application = await sync();
    const cache = application.container.make(Cache);
    const lock = cache.lock.bind(cache);

    vi.spyOn(cache, 'lock').mockImplementation((...args) => {
      const real = lock(...args);

      vi.spyOn(real, 'release').mockRejectedValue(Object.create(null));

      return real;
    });
    await application.container.make(Queue).dispatch(UniqueJob, {}, { unique: 'key', uniqueFor: 600 });
    expect(logged).toEqual(['Could not free the unique lock of test.unique (it expires after 600s): an error']);
  });

  it.each(['an object without a prototype', 'a revoked Proxy'])(
    'as the reason of job.fail() fails the job with an Error: %s',
    async (how) => {
      await using application = await sync();
      const rejected = await rejection(application.container.make(Queue).dispatch(FailingJob, { how }));

      expect(isThrown(rejected?.error, Error) ? rejected.error.message : thrownName(rejected?.error)).toBe(
        'test.failing failed: an error',
      );
    },
  );

  it('thrown by failed() is logged', async () => {
    await using application = await sync();
    await rejection(application.container.make(Queue).dispatch(FailedThrowsJob, {}));
    expect(logged).toContain('failed() of test.failed-throws threw: an error');
    expect(handed.events).toHaveLength(1);
  });

  it('thrown by a listener of a queue event is logged', async () => {
    await using application = await sync();

    listenerThrows = true;
    expect(await rejection(application.container.make(Queue).dispatch(UniqueJob, {}))).toBeUndefined();
    expect(logged).toEqual(['A listener of JobProcessing failed: an error']);
  });
});

describe('throttleExceptions() and a job that throws what cannot be read', () => {
  it.each(['an object without a prototype', 'a revoked Proxy'])('hands when() an Error: %s', async (how) => {
    await using application = await boot({ QUEUE_DRIVER: 'sync' });
    const rejected = await application.container
      .make(Queue)
      .dispatch(ThrottledJob, { how })
      .then(
        () => undefined,
        (error: unknown) => ({ error }),
      );

    expect.soft(rejected !== undefined && rejected.error === handed.values[0]).toBe(true);
    expect.soft(areErrors(handed.delays)).toEqual([true]);
    // `when` said no: nothing was counted.
    expect.soft(await application.container.make(Cache).get('queue:exceptions:test.throttled/60/')).toBeUndefined();
  });
});
