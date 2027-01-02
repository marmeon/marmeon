import { AssertionError } from 'node:assert';
import { inspect } from 'node:util';
import { Writable } from 'node:stream';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Cache, CacheServiceProvider } from '@marmeon/cache';
import {
  Clock,
  ConsoleLogger,
  createApplication,
  currentLogContext,
  ErrorReports,
  EventDispatcher,
  listen,
  Logger,
  Redactor,
  type Application,
  type ModuleDefinition,
} from '@marmeon/core';
import { describeError, runWithJob } from '@marmeon/core/internal';
import { TestClock } from '@marmeon/core/testing';
import { channels, type QueueJobMessage } from '@marmeon/core/diagnostics';
import { Connections, DatabaseServiceProvider, sql, TransactionFinishedError } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { createPinoLogger } from '@marmeon/log';
import * as v from 'valibot';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { migrate, silent } from './__fixtures__/targets.ts';
import { checkTimeouts, QueueConnections } from './connections.ts';
import type { JobRecord, QueueDriver } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { parseMember } from './drivers/redis.ts';
import { QueueFake } from './fake.ts';
import type { JobEvent } from './events.ts';
import {
  JobFailed,
  JobProcessed,
  JobProcessing,
  JobQueued,
  JobReleased,
  Queue,
  QueueServiceProvider,
  type JobClass,
  type JobContext,
  type JobMiddlewareContext,
  type JobPayload,
} from './index.ts';
import { prepareRecord, QueueManager, RECORD_OPTIONS } from './queue.ts';
import { addFromProvider, JobKeyLockError, JobRegistry, QueueError, QueueSetupError } from './registry.ts';
import { JOB_REGISTRY, JobOnceBusyError, withoutOverlapping } from './locks.ts';
import { cipherContext, isQueueId, JobPayloadError, JobRunner, nextInChain, parseRecord, RECORD_READERS } from './runner.ts';
import { JobStuckError, JobTimeoutError, Worker } from './worker.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** Something scoped: one per attempt (a job's scope), never shared between attempts. */
class UnitOfWork {
  readonly id = crypto.randomUUID();
}

/** What the jobs of this file saw — a test-only recorder, injected. */
class Seen {
  readonly entries: {
    job: string;
    payload: unknown;
    attempt: number;
    id: string;
    unit?: string;
    log?: Record<string, unknown>;
  }[] = [];

  /** The ids of the `JobQueued` events, in order. */
  readonly queued: string[] = [];
  /** What `failed()` of `FinalJob` was called with. */
  readonly finals: { payload: unknown; message: string; attempt: number; tries: number; unit: string }[] = [];
}

/** Records every `JobQueued`. */
class QueuedRecorder {
  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  handle(event: JobQueued): void {
    this.#seen.queued.push(event.jobId);
  }
}

class WelcomeJob {
  static readonly job = 'test.welcome';
  static readonly schema = v.object({ userId: v.number() });

  readonly #seen: Seen;
  readonly #unit: UnitOfWork;

  constructor(seen: Seen, unit: UnitOfWork) {
    this.#seen = seen;
    this.#unit = unit;
  }

  async handle(payload: JobPayload<typeof WelcomeJob>, job: JobContext): Promise<void> {
    this.#seen.entries.push({
      job: job.name,
      payload,
      attempt: job.attempt,
      id: job.id,
      unit: this.#unit.id,
      log: { ...currentLogContext() },
    });
  }
}

/** Fails until its third attempt; the error carries a secret the failed entry must not keep. */
class FlakyJob {
  static readonly job = 'test.flaky';
  static readonly schema = v.object({ failUntil: v.number() });
  static readonly tries = 3;
  static readonly backoff = [10, 60];

  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  async handle(payload: JobPayload<typeof FlakyJob>, job: JobContext): Promise<void> {
    this.#seen.entries.push({ job: job.name, payload, attempt: job.attempt, id: job.id });
    if (job.attempt < payload.failUntil) {
      throw Object.assign(new Error(`SMTP said no (password=hunter2, url postgres://app:s3cret@db/app)`), {
        token: 'abc',
        code: 'EAUTH',
      });
    }
  }
}

/** Ends itself in the way its payload says. */
class ChoosyJob {
  static readonly job = 'test.choosy';
  static readonly schema = v.object({ choice: v.picklist(['discard', 'release', 'fail']) });
  static readonly tries = 2;

  async handle(payload: JobPayload<typeof ChoosyJob>, job: JobContext): Promise<void> {
    if (payload.choice === 'discard') job.discard('nothing to do');
    if (payload.choice === 'release') job.release({ seconds: 30 });
    if (payload.choice === 'fail') job.fail('the account is gone');
  }
}

/** Honors its signal: stops when the timeout aborts it. */
class PoliteSlowJob {
  static readonly job = 'test.polite-slow';
  static readonly schema = v.object({});
  static readonly timeout = 0.1;
  static readonly tries = 2;

  async handle(_payload: JobPayload<typeof PoliteSlowJob>, job: JobContext): Promise<void> {
    await sleep(5000, undefined, { signal: job.signal });
  }
}

/** Ignores its signal. */
class RudeSlowJob {
  static readonly job = 'test.rude-slow';
  static readonly schema = v.object({});
  static readonly timeout = 0.1;

  async handle(): Promise<void> {
    await sleep(2000);
  }
}

/** Finds its `job.once` key busy at once, as a job does while another attempt holds the key. */
class BusyJob {
  static readonly job = 'test.busy';
  static readonly schema = v.object({});
  static readonly tries = 2;

  handle(): void {
    throw new JobOnceBusyError('test-once:1 is busy');
  }
}

/** Carries a secret: its payload is encrypted in the queue. */
class ResetLinkJob {
  static readonly job = 'test.reset-link';
  static readonly schema = v.object({ email: v.string(), token: v.string() });
  static readonly encrypted = true;

  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  async handle(payload: JobPayload<typeof ResetLinkJob>, job: JobContext): Promise<void> {
    this.#seen.entries.push({ job: job.name, payload, attempt: job.attempt, id: job.id });
  }
}

/** Fails with the value of a name only the app knows is secret (its session cookie's, as @marmeon/session adds it). */
class LeakyJob {
  static readonly job = 'test.leaky';
  static readonly schema = v.object({});
  handle(): void {
    throw Object.assign(new Error('the store refused shop_session=s3ss10nvalue'), { shop_session: 'pr0pvalue' });
  }
}

/** Fails with an error in the form of pg's, whose `detail` quotes the row. */
class RefusedRowJob {
  static readonly job = 'test.refused-row';
  static readonly schema = v.object({});
  handle(): void {
    throw Object.assign(new Error('null value in column "name" violates not-null constraint'), {
      severity: 'ERROR',
      code: '23502',
      detail: 'Failing row contains (1, null, row-marker-queue).',
      routine: 'ExecConstraints',
    });
  }
}

/** Fails every attempt (or ends itself the way its payload says); `failed()` records what it gets, and can throw. */
class FinalJob {
  static readonly job = 'test.final';
  static readonly schema = v.object({ how: v.picklist(['throw', 'fail', 'slow']), failedThrows: v.optional(v.boolean()) });
  static readonly tries = 2;
  static readonly timeout = 0.1;

  readonly #seen: Seen;
  readonly #unit: UnitOfWork;

  constructor(seen: Seen, unit: UnitOfWork) {
    this.#seen = seen;
    this.#unit = unit;
  }

  async handle(payload: JobPayload<typeof FinalJob>, job: JobContext): Promise<void> {
    if (payload.how === 'fail') return job.fail('no way');
    if (payload.how === 'slow') await sleep(5000, undefined, { signal: job.signal });
    throw new Error('delivery refused');
  }

  failed(payload: JobPayload<typeof FinalJob>, error: Error, job: JobContext): void {
    this.#seen.queued.push('failed()');
    this.#seen.finals.push({ payload, message: error.message, attempt: job.attempt, tries: job.tries, unit: this.#unit.id });
    if (payload.failedThrows) throw new Error('could not write the log: password=hunter2');
  }
}

/** Ends the sleeps of the jobs that hang in failed(): aborted when a test is over, so no timer outlives it. */
const hangs = { controller: new AbortController() };

/** One try only; releases itself, loses its claim to another worker, or hangs in failed() — by payload. */
class OneTryJob {
  static readonly job = 'test.one-try';
  static readonly schema = v.object({ how: v.picklist(['release', 'steal', 'hang']) });
  static readonly tries = 1;
  static readonly timeout = 0.1;
  /** What `steal` does while the job runs: another worker takes the claim over. */
  static stealing: (() => Promise<void>) | undefined;
  static signalAborted: boolean | undefined;

  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  async handle(payload: JobPayload<typeof OneTryJob>, job: JobContext): Promise<void> {
    if (payload.how === 'release') return job.release();
    await OneTryJob.stealing?.();
    throw new Error('lost it');
  }

  async failed(payload: JobPayload<typeof OneTryJob>, error: Error, job: JobContext): Promise<void> {
    this.#seen.finals.push({ payload, message: error.message, attempt: job.attempt, tries: job.tries, unit: '' });
    if (payload.how !== 'hang') return;
    // Ignores its signal: only the worker's bound ends the wait.
    job.signal.addEventListener('abort', () => (OneTryJob.signalAborted = true), { once: true });
    await sleep(1500, undefined, { signal: hangs.controller.signal }).catch(() => {});
  }
}

/** Fails 0.35s after it started, on its only try; its `failed()` hangs and ignores `job.signal`. */
class StopJob {
  static readonly job = 'test.stop';
  static readonly schema = v.object({});
  static readonly tries = 1;
  static signalAborted: boolean | undefined;

  async handle(): Promise<void> {
    await sleep(350);
    throw new Error('too late');
  }

  async failed(_payload: unknown, _error: Error, job: JobContext): Promise<void> {
    job.signal.addEventListener('abort', () => (StopJob.signalAborted = true), { once: true });
    await sleep(5000, undefined, { signal: hangs.controller.signal }).catch(() => {});
  }
}

/** What the sync timeout jobs saw of their signal and of the errors around them. */
const synced: {
  aborted: boolean | undefined;
  abortEvents: number;
  failedAborted: boolean | undefined;
  failedReason: unknown;
  failedError: unknown;
  failedEvent: unknown;
  reached: boolean;
} = {
  aborted: undefined,
  abortEvents: 0,
  failedAborted: undefined,
  failedReason: undefined,
  failedError: undefined,
  failedEvent: undefined,
  reached: false,
};

/** Waits for its signal for up to a second (a test that does not want the abort returns at once), then returns. */
class SyncTimeoutJob {
  static readonly job = 'test.sync-timeout';
  static readonly schema = v.object({ waits: v.boolean() });
  static readonly timeout = 0.05;

  async handle(payload: JobPayload<typeof SyncTimeoutJob>, job: JobContext): Promise<void> {
    job.signal.addEventListener('abort', () => synced.abortEvents++, { once: true });
    if (payload.waits) await sleep(1000, undefined, { signal: job.signal });
    synced.aborted = job.signal.aborted;
  }

  async failed(_payload: unknown, error: Error, job: JobContext): Promise<void> {
    synced.failedError = error;
    await sleep(1000, undefined, { signal: job.signal }).catch(() => {});
    synced.failedAborted = job.signal.aborted;
    synced.failedReason = job.signal.reason;
  }
}

/** Ignores its signal and outlives its timeout. */
class SyncIgnoringJob {
  static readonly job = 'test.sync-ignoring';
  static readonly schema = v.object({});
  static readonly timeout = 0.05;

  async handle(_payload: unknown, job: JobContext): Promise<void> {
    await sleep(150);
    synced.reached = true;
    synced.aborted = job.signal.aborted;
  }
}

/** Throws a plain error once its timeout aborted it. */
class SyncThrowingJob {
  static readonly job = 'test.sync-throwing';
  static readonly schema = v.object({});
  static readonly timeout = 0.05;
  static readonly error = new Error('plain failure after the abort');

  async handle(_payload: unknown, job: JobContext): Promise<void> {
    await sleep(1000, undefined, { signal: job.signal }).catch(() => {});
    throw SyncThrowingJob.error;
  }
}

/** A timeout longer than a Node timer holds; it waits for the abort. */
class SyncLongJob {
  static readonly job = 'test.sync-long';
  static readonly schema = v.object({});
  static readonly timeout = { days: 30 };

  async handle(_payload: unknown, job: JobContext): Promise<void> {
    synced.reached = true;
    await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
    synced.aborted = job.signal.aborted;
  }
}

/** Keeps the error of every `JobFailed` for the sync timeout tests. */
class SyncFailedRecorder {
  handle(event: JobFailed): void {
    synced.failedEvent = event.error;
  }
}

const allJobs = [
  SyncTimeoutJob,
  SyncIgnoringJob,
  SyncThrowingJob,
  WelcomeJob,
  FinalJob,
  OneTryJob,
  StopJob,
  FlakyJob,
  ChoosyJob,
  PoliteSlowJob,
  RudeSlowJob,
  ResetLinkJob,
  LeakyJob,
];

/** A real app: database (SQLite in memory, migrated), queue, encryption — the jobs in one module. */
async function app(
  options: {
    env?: Record<string, string>;
    modules?: ModuleDefinition[];
    clock?: TestClock;
    logger?: Logger;
    cache?: boolean;
  } = {},
): Promise<Application & { seen: Seen; clock: TestClock }> {
  const clock = options.clock ?? new TestClock();
  const seen = new Seen();
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-queue-'),
      discover: false,
      providers: [
        DatabaseServiceProvider,
        EncryptionServiceProvider,
        ...(options.cache ? [CacheServiceProvider] : []),
        QueueServiceProvider,
      ],
      modules: options.modules ?? [{ name: 'test', jobs: allJobs }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test', ...options.env },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Seen, seen);
        container.scoped(UnitOfWork);
        container.instance(Logger, options.logger ?? silent);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return Object.assign(application, { seen, clock });
}

function worker(
  application: Application,
  driver = new MemoryQueueDriver({ clock: application.container.make(Clock) }),
  failed = new MemoryFailedJobStore(),
  logger: Logger = silent,
) {
  const container = application.container;
  const runner = new JobRunner(container, container.make(JobRegistry), async () =>
    container.make((await import('@marmeon/encryption')).Encrypter),
  );

  return {
    driver,
    failed,
    worker: new Worker({ driver, connection: 'memory', runner, failed, clock: container.make(Clock), logger }),
  };
}

async function push(
  application: Application,
  driver: MemoryQueueDriver,
  job: string,
  data: unknown,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const uuid = crypto.randomUUID();

  await driver.push(
    'default',
    JSON.stringify({
      v: 1,
      uuid,
      job,
      data,
      tries: 1,
      backoff: [],
      dispatchedAt: application.container.make(Clock).now(),
      ...extra,
    }),
    0,
  );

  return uuid;
}

describe('the job registry', () => {
  it('fails the start when two jobs share a name, naming both and their modules', async () => {
    class Copy {
      static readonly job = 'test.welcome';
      static readonly schema = v.object({});
      handle() {}
    }
    await expect(
      app({
        modules: [
          { name: 'a', jobs: [WelcomeJob] },
          { name: 'b', jobs: [Copy] },
        ],
      }),
    ).rejects.toThrow('Two jobs are named "test.welcome": WelcomeJob (module a) and Copy (module b).');
  });

  it('rejects a class without a stable name, a schema or handle()', () => {
    const registry = new JobRegistry();

    class NoName {
      static readonly schema = v.object({});
      handle() {}
    }
    class ClassName {
      static readonly job = 'SendMail';
      static readonly schema = v.object({});
      handle() {}
    }
    class NoSchema {
      static readonly job = 'test.no-schema';
      handle() {}
    }
    class NoHandle {
      static readonly job = 'test.no-handle';
      static readonly schema = v.object({});
    }
    class Framework {
      static readonly job = 'marmeon.mail';
      static readonly schema = v.object({});
      handle() {}
    }
    expect(() => registry.add([NoName as never], 'module x')).toThrow(
      /NoName \(module x\) needs a stable name: static job = 'module\.what-it-does'/,
    );
    expect(() => registry.add([ClassName as never], 'module x')).toThrow(/"SendMail" is not one/);
    expect(() => registry.add([NoSchema as never], 'module x')).toThrow(/needs static schema/);
    expect(() => registry.add([NoHandle as never], 'module x')).toThrow(/needs a handle\(payload, job\) method/);
    expect(() => registry.add([Framework], 'module x')).toThrow(/names under "marmeon\." belong to the framework/);
  });

  // The column of failed jobs and the stores of batches and results keep 255 characters of a job's name; a name has only ASCII letters, digits and . - _ :, so a character, a UTF-16 unit and a byte are one.
  it('refuses a job name of more than 255 characters at the start, for a module and for a provider, and takes one of 255', () => {
    const named = (job: string) =>
      class Named {
        static readonly job = job;
        static readonly schema = v.object({});
        handle() {}
      };
    const longest = 'a'.repeat(255);

    expect(new JobRegistry().add([named(longest)], 'module x').get(longest)).toBeDefined();
    expect(addFromProvider(new JobRegistry(), [named(longest)], 'provider X').get(longest)).toBeDefined();
    for (const register of [
      (registry: JobRegistry, job: JobClass) => registry.add([job], 'module x'),
      (registry: JobRegistry, job: JobClass) => addFromProvider(registry, [job], 'provider X'),
    ]) {
      let thrown: unknown;

      try {
        register(new JobRegistry(), named('b'.repeat(256)));
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(QueueSetupError);
      expect((thrown as Error).message).toMatch(/\[marmeon:Q4\].*static job is at most 255 characters, but this one has 256/);
      // The whole name is not echoed.
      expect((thrown as Error).message).not.toContain('b'.repeat(100));
    }
  });
});

describe('dispatching', () => {
  it('checks the payload against the schema — at dispatch, as JSON — and refuses unregistered jobs', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const error = await queue.dispatch(WelcomeJob, { userId: 'x' } as never).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).message).toBe(
      'The payload of test.welcome does not match its schema: userId: Invalid type: Expected number but received "x"',
    );
    class Unregistered {
      static readonly job = 'test.unregistered';
      static readonly schema = v.object({});
      handle() {}
    }
    await expect(queue.dispatch(Unregistered, {})).rejects.toThrow(
      'Unregistered (test.unregistered) is not registered — a worker could not run it. Add it to its module: defineModule({ jobs: [Unregistered] }).',
    );
    class Impostor {
      static readonly job = 'test.welcome';
      static readonly schema = v.object({ userId: v.number() });
      handle() {}
    }
    await expect(queue.dispatch(Impostor, { userId: 1 })).rejects.toThrow(
      'Impostor is named "test.welcome", but that name belongs to WelcomeJob',
    );
    expect(await queue.size()).toBe(0);
  });

  it('queues into the jobs table and the worker runs it in its own scope, with the job log context', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const id = await queue.dispatch(WelcomeJob, { userId: 7 });

    await queue.dispatch(WelcomeJob, { userId: 8 }, { queue: 'mail' });
    expect(await queue.size()).toBe(1);
    expect(await queue.size('mail')).toBe(1);
    expect(await queue.size('mail', { connection: 'database' })).toBe(1);
    // A string as the second argument is refused: it would count the default connection.
    await expect(queue.size('mail', 'database' as never)).rejects.toThrow(
      'size("mail", "database") takes the connection in an options object — size(queue, { connection: "database" })',
    );

    const { QueueConnections } = await import('./connections.ts');
    const result = await application.container
      .make(QueueConnections)
      .worker('database', 10)
      .run({ queues: ['mail', 'default'], stopWhenEmpty: true });

    expect(result).toMatchObject({ processed: 2, failed: 0, reason: 'empty' });
    const [first, second] = application.seen.entries;

    expect(first).toMatchObject({ payload: { userId: 8 } });
    expect(second).toMatchObject({ payload: { userId: 7 }, id, attempt: 1, log: { job: 'test.welcome', jobId: id, attempt: 1 } });
    expect(first!.unit).not.toBe(second!.unit); // a scope per job
    expect(await queue.size()).toBe(0);
  });

  it('bulk-queues several jobs, none if one payload is wrong', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await expect(
      queue.bulk([
        [WelcomeJob, { userId: 1 }],
        [WelcomeJob, { userId: 'two' } as never],
      ]),
    ).rejects.toThrow(JobPayloadError);
    expect(await queue.size()).toBe(0);
    const ids = await queue.bulk([
      [WelcomeJob, { userId: 1 }],
      [FlakyJob, { failUntil: 1 }],
    ]);

    expect(ids).toHaveLength(2);
    expect(await queue.size()).toBe(2);
  });

  it('bulk() writes the jobs of the database connection in one insert, each with its delay', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const inserts: string[] = [];

    application.container.make(Connections).onQuery((query) => {
      if (/^insert into "?jobs"?/i.test(query.sql)) inserts.push(query.sql);
    });
    const ids = await queue.bulk(
      [
        [WelcomeJob, { userId: 1 }],
        [WelcomeJob, { userId: 2 }],
        [FlakyJob, { failUntil: 1 }],
      ],
      { delay: 60 },
    );

    expect(ids).toHaveLength(3);
    expect(inserts).toHaveLength(1);
    expect(await queue.size()).toBe(3);
    const { QueueConnections } = await import('./connections.ts');
    const worker = () =>
      application.container
        .make(QueueConnections)
        .worker('database', 10)
        .run({ queues: ['default'], stopWhenEmpty: true });

    expect(await worker()).toMatchObject({ processed: 0 });
    application.clock.travel({ seconds: 61 });
    expect(await worker()).toMatchObject({ processed: 3 });
  });

  it('writes through a transaction: a rollback leaves no job', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);
    const db = application.container.make(Connections).get();

    await db
      .transaction()
      .execute(async (trx) => {
        await queue.using(trx).dispatch(WelcomeJob, { userId: 1 });
        expect(await queue.using(trx).size()).toBe(1);
        throw new Error('rolled back');
      })
      .catch(() => {});
    expect(await queue.size()).toBe(0);
    await db.transaction().execute((trx) => queue.using(trx).dispatch(WelcomeJob, { userId: 2 }));
    expect(await queue.size()).toBe(1);
    expect(() => queue.using({} as never)).toThrow(/takes a database transaction/);
    expect(() => queue.using(db as never)).toThrow(/takes a database transaction/);
  });

  it('runs a job at once with the sync connection — in its own scope; its error reaches the caller', async () => {
    await using application = await app({ env: { QUEUE_DRIVER: 'sync' } });
    const queue = application.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 3 });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 3 }, attempt: 1 }]);
    await expect(queue.dispatch(FlakyJob, { failUntil: 2 })).rejects.toThrow(/SMTP said no/);
    await expect(queue.dispatch(ChoosyJob, { choice: 'release' })).rejects.toThrow(/the sync connection runs a job only once/);
    await expect(queue.dispatch(ChoosyJob, { choice: 'fail' })).rejects.toThrow(/the account is gone/);
    await queue.dispatch(ChoosyJob, { choice: 'discard' });
    expect(await queue.size()).toBe(0);
  });

  describe('the timeout of a sync job', () => {
    const timeouts = [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, SyncFailedRecorder)] }];
    const rejection = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    beforeEach(() =>
      Object.assign(synced, {
        aborted: undefined,
        abortEvents: 0,
        failedAborted: undefined,
        failedReason: undefined,
        failedError: undefined,
        failedEvent: undefined,
        reached: false,
      }),
    );

    it('aborts job.signal at the timeout with a JobTimeoutError, which the dispatch rejects with; failed() gets a signal of its own that aborts too', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: timeouts });
      const queue = application.container.make(Queue);
      const error = await rejection(queue.dispatch(SyncTimeoutJob, { waits: true }));

      expect(error).toBeInstanceOf(JobTimeoutError);
      expect((error as Error).message).toBe('test.sync-timeout timed out after 0.05s');
      expect(((error as Error).cause as Error).name).toBe('AbortError');
      expect(synced.abortEvents).toBe(1);
      expect(synced.failedError).toBe(error);
      expect(synced.failedEvent).toBe(error);
      expect(synced.failedAborted).toBe(true);
      expect(synced.failedReason).toBeInstanceOf(JobTimeoutError);
      expect((synced.failedReason as Error).message).toBe('failed() of test.sync-timeout timed out after 0.05s');
    });

    it('wraps a plain error that the job throws after the abort, keeping it as the cause', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: timeouts });
      const error = await rejection(application.container.make(Queue).dispatch(SyncThrowingJob, {}));

      expect(error).toBeInstanceOf(JobTimeoutError);
      expect((error as Error).cause).toBe(SyncThrowingJob.error);
    });

    it('waits for a job that ignores its signal instead of cutting it short', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: timeouts });
      await application.container.make(Queue).dispatch(SyncIgnoringJob, {});
      expect(synced.reached).toBe(true);
      expect(synced.aborted).toBe(true);
    });

    it('clears its timer when the job ends: the signal of a job that finished in time never aborts, not even after the timeout', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: timeouts });
      await application.container.make(Queue).dispatch(SyncTimeoutJob, { waits: false });
      expect(synced.aborted).toBe(false);
      await sleep(120);
      expect(synced.abortEvents).toBe(0);
    });

    it('aborts the signal of a timeout longer than a Node timer holds at its time, not at once and not never', async () => {
      // Its own module: a worker refuses to start with a job whose timeout outlasts `retryAfterSeconds`.
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: [{ name: 'long', jobs: [SyncLongJob] }] });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      onTestFinished(() => void vi.useRealTimers());
      const day = 24 * 60 * 60 * 1000;
      const dispatched = application.container.make(Queue).dispatch(SyncLongJob, {});

      await vi.waitFor(() => expect(synced.reached).toBe(true));
      vi.advanceTimersByTime(29 * day);
      await new Promise((resolve) => setImmediate(resolve));
      expect(synced.aborted, 'still running after 29 days').toBeUndefined();
      vi.advanceTimersByTime(day + 1000);
      await dispatched;
      expect(synced.aborted).toBe(true);
    });
  });

  describe('through queue.using(trx)', () => {
    class Rollback extends Error {}
    const recording = [{ name: 'test', jobs: allJobs, listeners: [listen(JobQueued, QueuedRecorder)] }];

    it('runs a sync job only after the commit, never after a rollback', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' } });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);

      await expect(
        connections.transaction(async (trx) => {
          await queue.using(trx).dispatch(WelcomeJob, { userId: 1 });
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(application.seen.entries).toEqual([]);
      await connections.transaction(async (trx) => {
        await queue.using(trx).dispatch(WelcomeJob, { userId: 2 });
        expect(application.seen.entries).toEqual([]);
      });
      expect(application.seen.entries).toMatchObject([{ payload: { userId: 2 } }]);
    });

    it('refuses a sync job through a transaction the app began itself — nothing tells the queue how it ends', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: recording });
      const queue = application.container.make(Queue);
      const db = application.container.make(Connections).get();

      await expect(db.transaction().execute((trx) => queue.using(trx).dispatch(WelcomeJob, { userId: 1 }))).rejects.toThrow(
        /sync queue cannot run a job for a transaction you began yourself/,
      );
      expect(application.seen.entries).toEqual([]);
      expect(application.seen.queued).toEqual([]);
    });

    it('refuses a sync job through a savepoint the app began itself inside connections.transaction(), although the outer commits', async () => {
      await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: recording });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);
      const db = connections.get<any>();

      await connections.transaction(async () => {
        const trx = await db.startTransaction().execute();

        await expect(queue.using(trx).dispatch(WelcomeJob, { userId: 1 })).rejects.toThrow(
          /sync queue cannot run a job for a transaction you began yourself/,
        );
        await trx.rollback().execute();
      });
      expect(application.seen.entries).toEqual([]);
      expect(application.seen.queued).toEqual([]);
    });

    it('fires no JobQueued for a savepoint the app began itself inside connections.transaction(), although the outer commits', async () => {
      await using application = await app({ modules: recording });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);
      const db = connections.get<any>();

      await connections.transaction(async () => {
        const trx = await db.startTransaction().execute();

        await queue.using(trx).dispatch(WelcomeJob, { userId: 1 });
        await trx.rollback().execute();
      });
      expect(application.seen.queued).toEqual([]);
      expect(await queue.size()).toBe(0);
    });

    it('reports JobQueued after the commit, and not at all after a rollback', async () => {
      await using application = await app({ modules: recording });
      const queue = application.container.make(Queue);
      const connections = application.container.make(Connections);

      await expect(
        connections.transaction(async (trx) => {
          await queue.using(trx).dispatch(WelcomeJob, { userId: 1 });
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(application.seen.queued).toEqual([]);
      let id = '';

      await connections.transaction(async (trx) => {
        id = await queue.using(trx).dispatch(WelcomeJob, { userId: 2 });
        expect(application.seen.queued).toEqual([]);
      });
      expect(application.seen.queued).toEqual([id]);
    });
  });

  it('encrypts the payload of a static encrypted job — no plaintext in jobs or failed_jobs', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await queue.dispatch(ResetLinkJob, { email: 'ada@example.com', token: 'plain-secret-token' });
    const db = application.container.make(Connections).get();
    const { rows } = await sql<{ payload: string }>`select payload from jobs`.execute(db);

    expect(rows[0]!.payload).not.toContain('plain-secret-token');
    expect(rows[0]!.payload).not.toContain('ada@example.com');
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ job: 'test.reset-link', encrypted: true });

    const { QueueConnections } = await import('./connections.ts');

    await application.container
      .make(QueueConnections)
      .worker('database', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });
    expect(application.seen.entries).toMatchObject([{ payload: { email: 'ada@example.com', token: 'plain-secret-token' } }]);
  });
});

describe('a job that fails for good', () => {
  const logging = () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message) => logged.push(message),
      error: (message) => logged.push(message),
      child: () => capture,
    };

    return { logged, capture };
  };
  const workerOf = async (application: Application) => {
    const { QueueConnections } = await import('./connections.ts');
    const connections = application.container.make(QueueConnections);

    return { connections, run: () => connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true }) };
  };

  it('calls failed() once, with the payload, the error and the last attempt — and not after an attempt that will be repeated', async () => {
    await using application = await app();
    application.clock.freeze();
    await application.container.make(Queue).dispatch(FinalJob, { how: 'throw' });
    const { connections, run } = await workerOf(application);

    expect(await connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 1 })).toMatchObject({
      released: 1,
      failed: 0,
    });
    expect(application.seen.finals).toEqual([]);
    application.clock.travel({ seconds: 1 });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toEqual([
      { payload: { how: 'throw' }, message: 'delivery refused', attempt: 2, tries: 2, unit: expect.any(String) },
    ]);
    expect(await connections.failed().all()).toHaveLength(1);
  });

  it('calls failed() for job.fail() and for a timeout on the last attempt', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await queue.dispatch(FinalJob, { how: 'fail' });
    const { run } = await workerOf(application);

    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals.map((entry) => [entry.message, entry.attempt])).toEqual([['no way', 1]]);
    await queue.dispatch(FinalJob, { how: 'slow' });
    // Zero backoff: both attempts run in this round, the first times out and is repeated.
    expect(await run()).toMatchObject({ released: 1, failed: 1 });
    expect(application.seen.finals.map((entry) => entry.attempt)).toEqual([1, 2]);
    expect(application.seen.finals[1]!.message).toMatch(/timed out|timeout/i);
  });

  it('logs a failed() that throws, masked, and keeps the failed entry and JobFailed', async () => {
    const { logged, capture } = logging();

    await using application = await app({
      logger: capture,
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, FailedRecorder)] }],
    });
    await application.container.make(Queue).dispatch(FinalJob, { how: 'fail', failedThrows: true });
    const { connections, run } = await workerOf(application);

    expect(await run()).toMatchObject({ failed: 1 });
    expect(await connections.failed().all()).toMatchObject([{ job: 'test.final', exception: expect.stringContaining('no way') }]);
    expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
    expect(logged.filter((line) => line.startsWith('failed() of'))).toEqual([
      'failed() of test.final threw: could not write the log: password=[redacted]',
    ]);
    expect(logged.join('\n')).not.toContain('hunter2');
  });

  /** Rejections nobody handled while a test ran: the process would end on them. */
  const unhandledRejections = () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => void seen.push(reason);

    process.on('unhandledRejection', listener);
    // Removed even when an assertion fails before done() is reached.
    onTestFinished(() => void process.off('unhandledRejection', listener));

    return {
      // The event fires after the microtasks of a turn: one macrotask later is enough.
      async done() {
        await new Promise((resolve) => setImmediate(resolve));

        return seen;
      },
    };
  };

  /** A logger whose error() returns a rejected promise nobody handles, as `async error() {}` over a dead sink does. */
  const rejecting = (logged: string[] = []): Logger => {
    const broken: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (message) => {
        logged.push(message);

        return Promise.reject(new Error('log sink down')) as unknown as void;
      },
      child: () => broken,
    };

    return broken;
  };

  it('still emits JobFailed when the logger error() of a failed() that throws returns a rejected promise', async () => {
    // The logger's return value is ignored: a rejecting error() must not skip JobFailed, nor end the process unhandled.
    const logged: string[] = [];
    const rejections = unhandledRejections();

    await using application = await app({
      logger: rejecting(logged),
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, FailedRecorder)] }],
    });
    await application.container.make(Queue).dispatch(FinalJob, { how: 'fail', failedThrows: true });
    const { run } = await workerOf(application);

    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
    expect(logged.filter((line) => line.startsWith('failed() of'))).toEqual([
      'failed() of test.final threw: could not write the log: password=[redacted]',
    ]);
    expect(await rejections.done()).toEqual([]);
  });

  /** A logger whose error() throws, as a broken sink does. */
  const throwing = (): Logger => {
    const broken: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: () => {
        throw new Error('log sink down');
      },
      child: () => broken,
    };

    return broken;
  };

  it('still releases the unique lock and emits JobFailed when the logger error() throws', async () => {
    await using application = await app({
      logger: throwing(),
      cache: true,
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, FailedRecorder)] }],
    });
    const queue = application.container.make(Queue);
    // A fresh key: the cache's store outlives a test.
    const once = { unique: `once-${crypto.randomUUID()}`, uniqueUntil: 'done' } as const;

    expect(await queue.dispatch(FinalJob, { how: 'fail', failedThrows: true }, once)).toEqual(expect.any(String));
    expect(await queue.dispatch(FinalJob, { how: 'fail' }, once)).toBeUndefined();
    const { run } = await workerOf(application);

    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
    expect(await queue.dispatch(FinalJob, { how: 'fail' }, once)).toEqual(expect.any(String));
  });

  it("rejects a sync dispatch with the job's own error and emits JobFailed when the logger error() returns a rejected promise", async () => {
    const rejections = unhandledRejections();

    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      logger: rejecting(),
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, FailedRecorder)] }],
    });
    await expect(application.container.make(Queue).dispatch(FinalJob, { how: 'throw', failedThrows: true })).rejects.toThrow(
      'delivery refused',
    );
    expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
    expect(await rejections.done()).toEqual([]);
  });

  it("rejects a sync dispatch with the job's own error and emits JobFailed when the logger error() throws", async () => {
    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      logger: throwing(),
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobFailed, FailedRecorder)] }],
    });
    await expect(application.container.make(Queue).dispatch(FinalJob, { how: 'throw', failedThrows: true })).rejects.toThrow(
      'delivery refused',
    );
    expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
  });

  /** A worker on the memory driver whose claims expire after a minute. */
  const memoryWorker = (application: Application, logger: Logger = silent) => {
    const clock = application.container.make(Clock);
    const driver = new MemoryQueueDriver({ clock, retryAfterSeconds: 60 });
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const events: JobEvent[] = [];
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock,
      logger,
      retryAfterSeconds: 60,
      events: async (event) => void events.push(event),
    });

    return {
      driver,
      events,
      run: (options: { stopTimeout?: number; signal?: AbortSignal } = {}) =>
        w.run({ queues: ['default'], stopWhenEmpty: true, ...options }),
    };
  };

  it('calls failed() when a job is released on its last attempt', async () => {
    await using application = await app();
    const { driver, run } = memoryWorker(application);

    await push(application, driver, 'test.one-try', { how: 'release' });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toMatchObject([
      { attempt: 1, tries: 1, message: expect.stringContaining('released on its last attempt') },
    ]);
  });

  it('calls failed() for a job claimed again after its worker died in every attempt', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, run } = memoryWorker(application);

    await push(application, driver, 'test.one-try', { how: 'release' });
    await driver.reserve(['default']);
    application.clock.travel({ seconds: 61 });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toMatchObject([
      { attempt: 2, tries: 1, message: expect.stringContaining('attempted 1 times without finishing') },
    ]);
  });

  it('calls failed() at most once: not by a worker that lost its claim, then once by the one that holds the job', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, run } = memoryWorker(application);

    await push(application, driver, 'test.one-try', { how: 'steal' });
    OneTryJob.stealing = async () => {
      application.clock.travel({ seconds: 61 });
      await driver.reserve(['default']);
    };

    try {
      expect(await run()).toMatchObject({ failed: 1 });
    } finally {
      OneTryJob.stealing = undefined;
    }

    // The first worker's claim was gone: its fail() removed nothing, so it did not call failed().
    expect(application.seen.finals).toEqual([]);
    application.clock.travel({ seconds: 61 });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toHaveLength(1);
  });

  it('stops waiting for a failed() that ignores its signal: the signal aborts at the timeout, the worker logs it and goes on with JobFailed', async () => {
    const { logged, capture } = logging();

    await using application = await app({ logger: capture });
    OneTryJob.signalAborted = undefined;
    const { driver, events, run } = memoryWorker(application, capture);

    await push(application, driver, 'test.one-try', { how: 'hang' });
    const started = performance.now();

    expect(await run({ stopTimeout: 0.1 })).toMatchObject({ failed: 1 });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(OneTryJob.signalAborted).toBe(true);
    expect(logged.some((line) => line.startsWith('failed() of test.one-try did not finish within its timeout of 0.1s'))).toBe(
      true,
    );
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    hangs.controller.abort();
    hangs.controller = new AbortController();
  });

  it('still emits JobFailed with the same result when the logger error() throws while a hanging failed() is given up on', async () => {
    await using application = await app({ logger: throwing() });
    const { driver, events, run } = memoryWorker(application, throwing());

    await push(application, driver, 'test.one-try', { how: 'hang' });
    expect(await run({ stopTimeout: 0.1 })).toMatchObject({ failed: 1 });
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    hangs.controller.abort();
    hangs.controller = new AbortController();
  });

  it('still emits JobFailed with the same result when the logger error() throws on a failure without an error reporter', async () => {
    await using application = await app({ logger: throwing() });
    const { driver, events, run } = memoryWorker(application, throwing());

    await push(application, driver, 'test.one-try', { how: 'release' });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toHaveLength(1);
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
  });

  it('still emits JobFailed and leaves no unhandled rejection when the logger error() returns a rejected promise on a failure without an error reporter', async () => {
    const rejections = unhandledRejections();

    await using application = await app();
    const { driver, events, run } = memoryWorker(application, rejecting());

    await push(application, driver, 'test.one-try', { how: 'release' });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    expect(await rejections.done()).toEqual([]);
  });

  it('still calls failed() and emits JobFailed when the logger child() throws', async () => {
    // The attempt's own child logger is built before the job runs; every later one is on the failure path.
    let children = 0;
    const broken: Logger = {
      ...silent,
      child: () => {
        if (children++ === 0) return silent;
        throw new Error('log sink down');
      },
    };

    await using application = await app();
    const { driver, events, run } = memoryWorker(application, broken);

    await push(application, driver, 'test.one-try', { how: 'release' });
    expect(await run()).toMatchObject({ failed: 1 });
    expect(application.seen.finals).toHaveLength(1);
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
  });

  it.each([
    [
      'throws',
      (): void => {
        throw new Error('log sink down');
      },
    ],
    ['returns a rejected promise', (): void => Promise.reject(new Error('log sink down')) as unknown as void],
  ])(
    'still calls failed() and emits JobFailed when the unique lock cannot be freed and the logger warn() %s',
    async (_how, warn) => {
      const rejections = unhandledRejections();

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, { ...silent, warn, child: () => ({ ...silent, warn }) });

      // The runner has no cache: freeing the lock fails, and the worker logs it.
      await push(
        application,
        driver,
        'test.one-try',
        { how: 'release' },
        { unique: { lock: 'queue:unique:test.one-try:k', key: 'k', for: 60, until: 'done' } },
      );
      expect(await run()).toMatchObject({ failed: 1 });
      expect(application.seen.finals).toHaveLength(1);
      expect(events.some((event) => event instanceof JobFailed)).toBe(true);
      expect(await rejections.done()).toEqual([]);
    },
  );

  it('ends with JobStuckError and calls onStuck when the logger error() throws', async () => {
    await using application = await app();
    const { driver, worker: w } = worker(application, undefined, undefined, throwing());

    await push(application, driver, 'test.rude-slow', {});
    let stuck: unknown;

    await expect(
      w.run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.1, onStuck: (_job, error) => void (stuck = error) }),
    ).rejects.toThrow(JobStuckError);
    expect(stuck).toBeInstanceOf(JobStuckError);
  });

  it('logs that it stopped waiting for a failed() through a logger whose error() returns a rejected promise, with no unhandled rejection', async () => {
    onTestFinished(() => {
      hangs.controller.abort();
      hangs.controller = new AbortController();
    });
    const rejections = unhandledRejections();
    const logged: string[] = [];

    await using application = await app();
    const { driver, events, run } = memoryWorker(application, rejecting(logged));

    await push(application, driver, 'test.one-try', { how: 'hang' });
    expect(await run({ stopTimeout: 0.1 })).toMatchObject({ failed: 1 });
    expect(logged.some((line) => line.startsWith('failed() of test.one-try did not finish within its timeout of 0.1s'))).toBe(
      true,
    );
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    expect(await rejections.done()).toEqual([]);
  });

  it('logs that it stopped waiting for a failed() at the stop request through a logger whose error() returns a rejected promise, with no unhandled rejection', async () => {
    onTestFinished(() => {
      hangs.controller.abort();
      hangs.controller = new AbortController();
    });
    const rejections = unhandledRejections();
    const logged: string[] = [];

    await using application = await app();
    const { driver, events, run } = memoryWorker(application, rejecting(logged));

    await push(application, driver, 'test.stop', {});
    const stop = new AbortController();
    const running = run({ stopTimeout: 0.6, signal: stop.signal });

    await sleep(50);
    stop.abort();
    expect(await running).toMatchObject({ failed: 1 });
    expect(logged.some((line) => line.startsWith('failed() of test.stop did not finish within 0.6s of the stop request'))).toBe(
      true,
    );
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    expect(await rejections.done()).toEqual([]);
  });

  /** A logger whose `level` call throws, or returns a rejected promise nobody handles; what it was told is in `told`. */
  const failingAt = (level: 'warn' | 'info', how: 'throws' | 'rejects', told: string[] = [], only = ''): Logger => {
    const broken: Logger = {
      ...silent,
      [level]: (message: string) => {
        // Only the lines under test fail, so that each test shows which line it guards.
        if (!message.startsWith(only)) return;
        told.push(message);
        if (how === 'throws') throw new Error('log sink down');

        return Promise.reject(new Error('log sink down')) as unknown as void;
      },
      child: () => broken,
    };

    return broken;
  };

  describe.each(['throws', 'rejects'] as const)('when the logger %s on a line that comes before the next step', (how) => {
    it('records JobFailed and ends the job the same way when a listener fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app({
        logger: failingAt('warn', how, told),
        modules: [
          {
            name: 'test',
            jobs: allJobs,
            listeners: [listen(JobFailed, FailedRecorder), listen(JobFailed, ThrowingFailedListener)],
          },
        ],
      });
      await application.container.make(Queue).dispatch(FinalJob, { how: 'fail' });
      const { run } = await workerOf(application);

      expect(await run()).toMatchObject({ failed: 1 });
      expect(told.some((line) => line.startsWith('A listener of JobFailed failed'))).toBe(true);
      expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
      expect(await rejections.done()).toEqual([]);
    });

    it("records JobFailed and rejects a sync dispatch with the job's own error when a listener fails", async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app({
        env: { QUEUE_DRIVER: 'sync' },
        logger: failingAt('warn', how, told),
        modules: [
          {
            name: 'test',
            jobs: allJobs,
            listeners: [listen(JobFailed, FailedRecorder), listen(JobFailed, ThrowingFailedListener)],
          },
        ],
      });
      await expect(application.container.make(Queue).dispatch(FinalJob, { how: 'throw' })).rejects.toThrow('delivery refused');
      expect(told.some((line) => line.startsWith('A listener of JobFailed failed'))).toBe(true);
      expect(application.seen.queued).toEqual(['failed()', 'failed:test.final']);
      expect(await rejections.done()).toEqual([]);
    });

    it('still releases a job for its next attempt and emits JobReleased when the retry warning fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, failingAt('warn', how, told));

      await push(application, driver, 'test.final', { how: 'throw' }, { tries: 2, backoff: [30] });
      expect(await run()).toMatchObject({ released: 1 });
      expect(told.some((line) => line.startsWith('Attempt 1 of 2 of test.final failed'))).toBe(true);
      expect(events.some((event) => event instanceof JobReleased)).toBe(true);
      expect(driver.entries()).toHaveLength(1);
      expect(await rejections.done()).toEqual([]);
    });

    it('still releases a running job and emits JobReleased when the stop interrupts it and the logger warn() fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, failingAt('warn', how, told, 'Released'));

      await push(application, driver, 'test.rude-slow', {});
      const stop = new AbortController();
      const running = run({ stopTimeout: 0.05, signal: stop.signal });

      await sleep(20);
      stop.abort();
      expect(await running).toMatchObject({ reason: 'interrupted' });
      expect(told.some((line) => line.startsWith('Released test.rude-slow: the worker is stopping'))).toBe(true);
      expect(events.some((event) => event instanceof JobReleased && event.reason === 'stopping')).toBe(true);
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
      expect(await rejections.done()).toEqual([]);
    });

    it('still emits JobReleased when a job finds its job.once key busy and the logger info() fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app({ modules: [{ name: 'test', jobs: [...allJobs, BusyJob] }] });
      const { driver, events, run } = memoryWorker(application, failingAt('info', how, told, 'Released'));

      await push(application, driver, 'test.busy', {}, { tries: 2 });
      await run();
      expect(told.some((line) => line.startsWith('Released test.busy: test-once:1 is busy'))).toBe(true);
      expect(events.some((event) => event instanceof JobReleased && event.reason === 'busy')).toBe(true);
      expect(await rejections.done()).toEqual([]);
    });

    it('still holds a record it cannot run and emits JobReleased when the logger warn() fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      application.clock.freeze();
      const { driver, events, run } = memoryWorker(application, failingAt('warn', how, told, 'Holding'));

      await push(application, driver, 'test.welcome', { userId: 1 }, { v: 3, dispatchedAt: application.clock.now() - 400_000 });
      await run();
      expect(told.some((line) => line.startsWith('Holding test.welcome'))).toBe(true);
      expect(events.some((event) => event instanceof JobReleased && event.reason === 'unknown')).toBe(true);
      expect(driver.entries()).toHaveLength(1);
      expect(await rejections.done()).toEqual([]);
    });

    it('still emits JobReleased when the job releases itself and the logger info() fails', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, failingAt('info', how, told, 'Released'));

      await push(application, driver, 'test.one-try', { how: 'release' }, { tries: 2, backoff: [30] });
      expect(await run()).toMatchObject({ released: 1 });
      expect(told.some((line) => line.startsWith('Released test.one-try (by the job)'))).toBe(true);
      expect(events.some((event) => event instanceof JobReleased)).toBe(true);
      expect(await rejections.done()).toEqual([]);
    });

    it('still runs the job and emits JobProcessing and JobProcessed when the logger info() fails on "Processing"', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, failingAt('info', how, told, 'Processing'));

      await push(application, driver, 'test.welcome', { userId: 1 });
      await push(application, driver, 'test.welcome', { userId: 2 });
      expect(await run()).toMatchObject({ processed: 2, failed: 0 });
      expect(told).toEqual(['Processing test.welcome', 'Processing test.welcome']);
      expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }, { payload: { userId: 2 } }]);
      expect(events.filter((event) => event instanceof JobProcessing)).toHaveLength(2);
      expect(events.filter((event) => event instanceof JobProcessed)).toHaveLength(2);
      expect(driver.entries()).toEqual([]);
      expect(await rejections.done()).toEqual([]);
    });

    it('still emits JobProcessed and takes the next job when the logger info() fails on "Processed"', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app();
      const { driver, events, run } = memoryWorker(application, failingAt('info', how, told, 'Processed'));

      await push(application, driver, 'test.welcome', { userId: 1 });
      await push(application, driver, 'test.welcome', { userId: 2 });
      expect(await run()).toMatchObject({ processed: 2, failed: 0 });
      expect(told).toEqual(['Processed test.welcome', 'Processed test.welcome']);
      expect(events.filter((event) => event instanceof JobProcessed)).toHaveLength(2);
      expect(driver.entries()).toEqual([]);
      expect(await rejections.done()).toEqual([]);
    });

    it('still runs a job the sync connection dispatches with a delay when the logger warn() fails on the delay warning', async () => {
      const rejections = unhandledRejections();
      const told: string[] = [];

      await using application = await app({
        env: { QUEUE_DRIVER: 'sync' },
        logger: failingAt('warn', how, told, 'The sync queue connection'),
      });

      await application.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
      expect(told).toHaveLength(1);
      expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }]);
      expect(await rejections.done()).toEqual([]);
    });
  });

  it('gives a failed() only what is left of the stop timeout after the attempt, and aborts its signal when it gives up', async () => {
    const { logged, capture } = logging();

    await using application = await app({ logger: capture });
    StopJob.signalAborted = undefined;
    const { driver, events, run } = memoryWorker(application, capture);

    await push(application, driver, 'test.stop', {});
    const stop = new AbortController();
    const running = run({ stopTimeout: 0.6, signal: stop.signal });

    await sleep(50);
    const stoppedAt = performance.now();

    stop.abort();
    expect(await running).toMatchObject({ failed: 1 });
    // The attempt took 0.3s of the 0.6s after the stop: failed() got 0.3s, not another 0.6s.
    expect(performance.now() - stoppedAt).toBeLessThan(800);
    expect(StopJob.signalAborted).toBe(true);
    expect(logged.some((line) => line.startsWith('failed() of test.stop did not finish within 0.6s of the stop request'))).toBe(
      true,
    );
    expect(events.some((event) => event instanceof JobFailed)).toBe(true);
    hangs.controller.abort();
    hangs.controller = new AbortController();
  });

  it('does not call failed() for a payload that cannot be read', async () => {
    await using application = await app({ modules: [{ name: 'test', jobs: allJobs }] });
    const { driver, failed, worker: w } = worker(application);

    await push(application, driver, 'test.final', { how: 'throw' }, { encrypted: true });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1 });
    expect(await failed.all()).toHaveLength(1);
    expect(application.seen.finals).toEqual([]);
  });

  it('calls failed() on the sync connection, where the one attempt is the last', async () => {
    await using application = await app({ env: { QUEUE_DRIVER: 'sync' } });
    await expect(application.container.make(Queue).dispatch(FinalJob, { how: 'throw' })).rejects.toThrow('delivery refused');
    expect(application.seen.finals).toMatchObject([{ message: 'delivery refused', attempt: 1 }]);
  });
});

/** A listener of `JobFailed` that fails, as an app's own can. */
class ThrowingFailedListener {
  handle(): void {
    throw new Error('listener down');
  }
}

/** Records the order `JobFailed` came in (into `Seen.queued`, a test-only list of ids). */
class FailedRecorder {
  readonly #seen: Seen;

  constructor(seen: Seen) {
    this.#seen = seen;
  }

  handle(event: JobFailed): void {
    this.#seen.queued.push(`failed:${event.job}`);
  }
}

describe('the worker', () => {
  it('retries with the backoff of the dispatch (on the queue clock), then records the failure — redacted, same job id', async () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message) => logged.push(message),
      error: (message) => logged.push(message),
      child: () => capture,
    };

    await using application = await app({ logger: capture });
    application.clock.freeze();
    const queue = application.container.make(Queue);
    const { QueueConnections } = await import('./connections.ts');
    const connections = application.container.make(QueueConnections);
    const id = await queue.dispatch(FlakyJob, { failUntil: 9 });
    const work = () => connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true });

    expect(await work()).toMatchObject({ processed: 1, released: 1 });
    expect(await work()).toMatchObject({ processed: 0 }); // waits 10 s
    application.clock.travel({ seconds: 10 });
    expect(await work()).toMatchObject({ processed: 1, released: 1 });
    application.clock.travel({ seconds: 59 });
    expect(await work()).toMatchObject({ processed: 0 });
    application.clock.travel({ seconds: 1 });
    expect(await work()).toMatchObject({ processed: 1, failed: 1 });

    expect(application.seen.entries.map((entry) => [entry.attempt, entry.id])).toEqual([
      [1, id],
      [2, id],
      [3, id],
    ]);
    const [failed] = await connections.failed().all();

    expect(failed).toMatchObject({ uuid: id, job: 'test.flaky', connection: 'database', queue: 'default' });
    expect(failed!.exception).toContain('Error: SMTP said no (password=[redacted], url postgres://app:***@db/app)');
    expect(failed!.exception).toContain('"token":"[redacted]"');
    expect(failed!.exception).toContain('"code":"EAUTH"');
    expect(failed!.exception).not.toMatch(/hunter2|s3cret|"abc"/);
    expect(logged).toEqual([
      'Attempt 1 of 3 of test.flaky failed, again in 10s: SMTP said no (password=[redacted], url postgres://app:***@db/app)',
      'Attempt 2 of 3 of test.flaky failed, again in 60s: SMTP said no (password=[redacted], url postgres://app:***@db/app)',
      'Failed test.flaky after 3 attempts: SMTP said no (password=[redacted], url postgres://app:***@db/app)',
    ]);
    expect(await queue.size()).toBe(0);
  });

  it('records a Postgres error without the row its detail quotes', async () => {
    await using application = await app({ modules: [{ name: 'test', jobs: [RefusedRowJob] }] });
    await application.container.make(Queue).dispatch(RefusedRowJob, {});
    const { QueueConnections } = await import('./connections.ts');
    const connections = application.container.make(QueueConnections);

    expect(await connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      failed: 1,
    });
    const [failed] = await connections.failed().all();

    expect(failed!.exception).toContain('"detail":"[redacted]"');
    expect(failed!.exception).toContain('"code":"23502"');
    expect(failed!.exception).not.toContain('row-marker-queue');
  });

  it("records and logs a failure masked by the app's Redactor — the names its packages add count too, not only the core's", async () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message) => logged.push(message),
      error: (message) => logged.push(message),
      child: () => capture,
    };

    await using application = await app({ logger: capture });
    application.container.make(Redactor).addKeys('shop_session');
    await application.container.make(Queue).dispatch(LeakyJob, {});
    const { QueueConnections } = await import('./connections.ts');
    const connections = application.container.make(QueueConnections);

    expect(await connections.worker('database', 10).run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      failed: 1,
    });
    const [failed] = await connections.failed().all();

    expect(failed!.exception).toContain('the store refused shop_session=[redacted]');
    expect(failed!.exception, failed!.exception).not.toMatch(/s3ss10nvalue|pr0pvalue/);
    expect(logged, JSON.stringify(logged)).toEqual(['Failed test.leaky: the store refused shop_session=[redacted]']);
  });

  it("logs a failing listener of a dispatch masked by the app's Redactor — the session cookie its error quotes stays out", async () => {
    const logged: string[] = [];
    const capture: Logger = {
      debug() {},
      info() {},
      warn: (message) => logged.push(message),
      error: (message) => logged.push(message),
      child: () => capture,
    };

    class LeakyListener {
      handle() {
        throw new Error('the audit log refused Cookie: a=1; marmeon_session=s3ss10nvalue');
      }
    }
    await using application = await app({
      logger: capture,
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobQueued, LeakyListener)] }],
    });
    // What the session package does at boot: the session cookie's name joins the app's Redactor.
    application.container.make(Redactor).addKeys('marmeon_session');
    await application.container.make(Queue).dispatch(LeakyJob, {});
    expect(logged, JSON.stringify(logged)).toEqual([
      'A listener of JobQueued failed: the audit log refused Cookie: [redacted]; marmeon_session=[redacted]',
    ]);
  });

  it('lets a job discard, release or fail itself', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);

    await push(application, driver, 'test.choosy', { choice: 'discard' });
    await push(application, driver, 'test.choosy', { choice: 'release' }, { tries: 2 });
    const failing = await push(application, driver, 'test.choosy', { choice: 'fail' }, { tries: 2 });

    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 3, released: 1, failed: 1 });
    expect(driver.entries()).toMatchObject([{ attempts: 1, reserved: false, availableAt: application.clock.now() + 30_000 }]);
    expect(await failed.all()).toMatchObject([
      { uuid: failing, exception: expect.stringContaining('Error: the account is gone') },
    ]);
  });

  it('fails a payload that cannot run at once: no job record, a forged plaintext for an encrypted job', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);

    await driver.push('default', 'not json', 0);
    await push(application, driver, 'test.reset-link', { email: 'a@b.c', token: 't' }, { tries: 5 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, failed: 2, released: 0 });
    const exceptions = (await failed.all()).map((job) => job.exception.split('\n')[0]).toReversed();

    expect(exceptions).toEqual([
      'Error: The payload is not a job record (expected JSON with "job" and "data").',
      'Error: test.reset-link takes an encrypted payload (static encrypted), but this one is plain — not queued by this app.',
    ]);
    expect(application.seen.entries).toEqual([]);
  });

  it('fails an encrypted payload at once that is no ciphertext, or whose plaintext is no JSON', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);
    const encrypter = application.container.make((await import('@marmeon/encryption')).Encrypter);

    await push(application, driver, 'test.reset-link', { not: 'a string' }, { tries: 5, encrypted: true });
    await push(
      application,
      driver,
      'test.reset-link',
      await encrypter.encrypt('hunter2-not-json', cipherContext('test.reset-link', 1)),
      { tries: 5, encrypted: true },
    );
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, failed: 2, released: 0 });
    expect(JSON.stringify(await failed.all())).not.toContain('hunter2');
    expect(application.seen.entries).toEqual([]);
  });

  it('holds an encrypted payload it cannot decrypt like a record of a newer release, and fails it after six hours without ever running it', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const id = await push(application, driver, 'test.reset-link', 'v1.garbage', { tries: 1, encrypted: true });

    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, released: 1, failed: 0 });
    expect(driver.entries()).toMatchObject([{ attempts: 0, availableAt: application.clock.now() + 15_000 }]);
    application.clock.travel({ hours: 6 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    application.clock.travel({ seconds: 301 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 1 });
    const [entry] = await failed.all();

    expect(entry).toMatchObject({
      uuid: id,
      exception: expect.stringMatching(
        /^Error: \[marmeon:Q2\] The encrypted payload of test\.reset-link cannot be decrypted with APP_KEY or APP_PREVIOUS_KEYS.*No worker could run it within 6 hours/s,
      ),
    });
    expect(entry!.exception).not.toContain('garbage');
    expect(application.seen.entries).toEqual([]);
  });

  it('runs an encrypted payload another worker made under a key in APP_PREVIOUS_KEYS, and holds it where that key is unknown', async () => {
    const { AesGcmEncrypter, generateKey } = await import('@marmeon/encryption');
    const oldKey = generateKey();
    const newKey = generateKey();
    const decode = (key: string) => Buffer.from(key.replace('base64:', ''), 'base64');
    const data = await new AesGcmEncrypter(decode(oldKey)).encrypt(
      JSON.stringify({ email: 'a@b.c', token: 't' }),
      cipherContext('test.reset-link', 1),
    );

    await using knows = await app({ env: { APP_KEY: newKey, APP_PREVIOUS_KEYS: oldKey } });
    const reader = worker(knows);

    await push(knows, reader.driver, 'test.reset-link', data, { encrypted: true });
    expect(await reader.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      failed: 0,
      released: 0,
    });
    expect(knows.seen.entries).toHaveLength(1);

    await using ignorant = await app({ env: { APP_KEY: newKey } });
    const old = worker(ignorant);

    await push(ignorant, old.driver, 'test.reset-link', data, { encrypted: true });
    expect(await old.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    expect(ignorant.seen.entries).toEqual([]);
  });

  it('holds a job it does not know, whatever its tries, and fails it once no worker took it in six hours (a rolling deploy)', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const id = await push(application, driver, 'test.from-the-next-release', {}, { tries: 1 });

    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, released: 1, failed: 0 });
    // The attempt is given back: waiting for a worker that knows the job does not use up its tries.
    expect(driver.entries()).toMatchObject([{ attempts: 0, availableAt: application.clock.now() + 15_000 }]);
    application.clock.travel({ hours: 6 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    application.clock.travel({ seconds: 301 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 1 });
    expect(await failed.all()).toMatchObject([
      {
        uuid: id,
        job: 'test.from-the-next-release',
        exception: expect.stringMatching(
          /^Error: \[marmeon:Q2\] No job named "test\.from-the-next-release" is registered in this app.*No worker could run it within 6 hours/s,
        ),
      },
    ]);
  });

  it("writes job, jobId and attempt on the worker's lines — Processing, a retry's warning, Failed — as fields, never as context.<key>", async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });

    await using application = await app({ logger: createPinoLogger({ level: 'info', format: 'json' }, { destination: stream }) });
    const container = application.container;
    const driver = new MemoryQueueDriver({ clock: container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed,
      clock: container.make(Clock),
      logger: container.make(Logger),
      errors: container.make(ErrorReports),
    });
    const id = await push(application, driver, 'test.flaky', { failUntil: 9 }, { tries: 1, backoff: [0] });

    await w.run({ queues: ['default'], stopWhenEmpty: true });
    const processing = lines.find((line) => line.msg === 'Processing test.flaky');
    const failure = lines.find((line) => String(line.msg).startsWith('Failed test.flaky'));

    expect(processing).toMatchObject({ job: 'test.flaky', jobId: id, attempt: 1, queue: 'default' });
    expect(failure).toMatchObject({ job: 'test.flaky', jobId: id, attempt: 1, queue: 'default', channel: 'queue' });
    for (const line of lines)
      expect(
        Object.keys(line).filter((key) => key.startsWith('context.')),
        JSON.stringify(line),
      ).toEqual([]);

    lines.length = 0;
    const retried = await push(application, driver, 'test.flaky', { failUntil: 9 }, { tries: 3, backoff: [0] });

    await w.run({ queues: ['default'], stopWhenEmpty: true });
    expect(lines.find((line) => String(line.msg).startsWith('Attempt 1 of 3 of test.flaky failed'))).toMatchObject({
      job: 'test.flaky',
      jobId: retried,
      attempt: 1,
    });
  });

  /** Fails one job on a worker whose error reporter writes through the logger `rootOf` makes: the line, and what the `log` channel carries. */
  const failThrough = async (rootOf: (application: Application) => Logger) => {
    await using application = await app();
    const container = application.container;
    const driver = new MemoryQueueDriver({ clock: container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const raw: unknown[] = [];
    const off = channels.subscribe(application, 'log', ({ message, context }) => {
      if (message.startsWith('Failed ')) raw.push(context);
    });

    onTestFinished(off);
    const id = await push(application, driver, 'test.flaky', { failUntil: 9 }, { tries: 1, backoff: [0] });

    await new Worker({
      driver,
      connection: 'memory',
      runner,
      failed,
      clock: container.make(Clock),
      logger: silent,
      errors: new ErrorReports(rootOf(application), container.make(Redactor), container),
    }).run({ queues: ['default'], stopWhenEmpty: true });

    return {
      raw,
      fields: { channel: 'queue', job: 'test.flaky', jobId: id, attempt: 1, queue: 'default', ms: expect.any(Number) },
    };
  };

  it.each([
    { root: 'no channel', bindings: {} },
    { root: 'a channel of the app', bindings: { channel: 'app' } },
  ])('writes the Failed line of a reported job with channel queue when the root is bound with $root', async ({ bindings }) => {
    const lines: Record<string, unknown>[] = [];
    const destination = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });
    const { raw, fields } = await failThrough((application) =>
      createPinoLogger({ level: 'info', format: 'json' }, { destination, app: application }).child(bindings),
    );

    expect(lines).toEqual([
      { ...fields, level: 50, time: expect.any(Number), msg: expect.stringMatching(/^Failed test\.flaky/) },
    ]);
    expect(raw).toEqual([fields]);
  });

  it('writes the Failed line of a reported job with channel queue on the console too, when the app bound its root with a channel', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {});

    onTestFinished(() => printed.mockRestore());
    const { raw, fields } = await failThrough((application) => new ConsoleLogger({ channel: 'app' }, application));
    const line = String(printed.mock.calls[0]?.[0]);

    expect(line).toMatch(/^\[error\] Failed test\.flaky/);
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual(fields);
    expect(raw).toEqual([fields]);
  });

  it("traces an attempt that cannot run on queue.job — a job held for a worker that knows it, a poisoned payload — ending with its error, its log in the job's context", async () => {
    const lines: { message: string; context: Record<string, unknown> }[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (message, context = {}) => void lines.push({ message, context: { ...currentLogContext(), ...context } }),
      error: (message, context = {}) => void lines.push({ message, context: { ...currentLogContext(), ...context } }),
      child: () => logger,
    };

    await using application = await app({ logger });
    application.clock.freeze();
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const w = new Worker({ driver, connection: 'memory', runner, failed, clock: container.make(Clock), logger });
    const ended: QueueJobMessage[] = [];
    const off = channels.subscribe(application, 'queue.job', { end: (message) => void ended.push(message) });

    try {
      const unknown = await push(
        application,
        driver,
        'test.from-the-next-release',
        { token: 't0k3n' },
        { tries: 2, backoff: [0], requestId: 'req-9' },
      );
      const poisoned = await push(application, driver, 'test.reset-link', { email: 'a@b.c', token: 't' });

      expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, released: 1, failed: 1 });
      expect(
        ended.map(({ job, jobId, attempt, originRequestId, payload, error }) => ({
          job,
          jobId,
          attempt,
          originRequestId,
          payload,
          error: (error as Error).message.split(' (')[0],
        })),
      ).toEqual([
        {
          job: 'test.from-the-next-release',
          jobId: unknown,
          attempt: 1,
          originRequestId: 'req-9',
          payload: { token: 't0k3n' },
          error: 'No job named "test.from-the-next-release" is registered in this app',
        },
        {
          job: 'test.reset-link',
          jobId: poisoned,
          attempt: 1,
          originRequestId: undefined,
          payload: undefined,
          error: expect.stringMatching(/^test\.reset-link takes an encrypted payload/),
        },
      ]);
      // The worker's lines about it carry the job's context — what the recorder files them under.
      expect(lines.map(({ context }) => context.jobId)).toEqual([unknown, poisoned]);
    } finally {
      off();
    }

    expect(await failed.all()).toHaveLength(1);
  });

  it('names a queue nobody takes — jobs ready at two looks in a row, none running — once, as a warning (a worker without --queue=mail)', async () => {
    const warnings: string[] = [];
    let named!: () => void;
    const warned = new Promise<void>((resolve) => (named = resolve));
    const logger: Logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message) => void (warnings.push(message), named()),
      child: () => logger,
    };

    await using application = await app({ logger });
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: container.make(Clock),
      logger,
    });
    const job = (queue: string) =>
      driver.push(
        queue,
        JSON.stringify({
          v: 1,
          uuid: crypto.randomUUID(),
          job: 'test.welcome',
          data: { userId: 1 },
          tries: 1,
          backoff: [],
          dispatchedAt: 0,
        }),
        0,
      );

    await job('mail');
    await job('mail');
    // A queue another worker takes: its job is running (claimed) — not named.
    await job('reports');
    await job('reports');
    await driver.reserve(['reports']);
    const stop = new AbortController();
    const run = w.run({ queues: ['default'], sleep: 0.005, watchOtherQueues: 0.02, signal: stop.signal });

    await Promise.race([warned, new Promise((resolve) => setTimeout(resolve, 3000))]);
    // A few more looks: still once.
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop.abort();
    await run;
    expect(warnings).toEqual([
      'Jobs are waiting on the "mail" queue of the memory connection, which this worker does not take (it takes default). If no other worker takes it, start this one without --queue (a worker without --queue takes every queue) or with --queue=mail,default (in priority order).',
    ]);
    // `false` never looks (the mail jobs still wait).
    warnings.length = 0;
    const quiet = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: container.make(Clock),
      logger,
    });
    const halt = new AbortController();
    const running = quiet.run({ queues: ['default'], sleep: 0.005, watchOtherQueues: false, signal: halt.signal });

    await new Promise((resolve) => setTimeout(resolve, 80));
    halt.abort();
    await running;
    expect(warnings).toEqual([]);
    expect(await driver.size('mail')).toBe(2);
  });

  it('without queues takes every queue in one claim per round — an idle round asks the driver once, never for its list', async () => {
    await using application = await app();
    const memory = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const calls: string[] = [];
    const driver = new Proxy(memory, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;

        if (typeof value !== 'function') return value;

        return (...args: unknown[]) => (calls.push(String(key)), (value as (...a: unknown[]) => unknown).apply(target, args));
      },
    });
    const { worker: w } = worker(application, driver);

    for (const queue of ['default', 'mail', 'reports']) await driver.push(queue, 'later', 60);
    calls.length = 0;
    expect(await w.run({ stopWhenEmpty: true })).toMatchObject({ processed: 0, reason: 'empty' });
    expect(calls, 'driver calls of an idle round without queues').toEqual(['reserveAny']);
    calls.length = 0;
    await w.run({ queues: ['*'], stopWhenEmpty: true });
    expect(calls, "driver calls of an idle round with ['*']").toEqual(['reserveAny']);
    calls.length = 0;
    await w.run({ queues: ['mail', '*'], stopWhenEmpty: true });
    expect(calls, "driver calls of an idle round with ['mail', '*']").toEqual(['reserve', 'reserveAny']);
    // Idle for a while: a worker on every queue never looks at "the other queues" — there are none.
    calls.length = 0;
    const stop = new AbortController();
    const running = w.run({ sleep: 0.005, watchOtherQueues: 0.01, signal: stop.signal });

    await sleep(80);
    stop.abort();
    await running;
    expect([...new Set(calls)], 'driver calls of an idle worker without queues').toEqual(['reserveAny']);
  });

  it('goes round the queues itself for a driver without reserveAny — the one after the queue it took from last first', async () => {
    await using application = await app();
    const memory = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    // A driver without the optional reserveAny.
    const driver = new Proxy(memory, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;

        return key === 'reserveAny' ? undefined : typeof value === 'function' ? value.bind(target) : value;
      },
    }) as QueueDriver;
    const job = (queue: string, userId: number) =>
      driver.push(
        queue,
        JSON.stringify({
          v: 1,
          uuid: crypto.randomUUID(),
          job: 'test.welcome',
          data: { userId },
          tries: 1,
          backoff: [],
          dispatchedAt: 0,
        }),
        0,
      );

    for (const userId of [1, 2, 3]) await job('default', userId);
    await job('mail', 100);
    const { worker: w } = worker(application, driver as MemoryQueueDriver);

    expect(await w.run({ stopWhenEmpty: true })).toMatchObject({ processed: 4 });
    expect(
      application.seen.entries.map((entry) => (entry.payload as { userId: number }).userId),
      'the order a worker without reserveAny took them',
    ).toEqual([1, 100, 2, 3]);
  });

  it('fails a job that came back more often than its tries (its worker died each time) instead of running it again', async () => {
    await using application = await app();
    application.clock.freeze();
    const driver = new MemoryQueueDriver({ clock: application.clock, retryAfterSeconds: 60 });
    const { failed, worker: w } = worker(application, driver);

    await push(application, driver, 'test.welcome', { userId: 1 }, { tries: 1 });
    await driver.reserve(['default']); // a worker that dies
    application.clock.travel({ seconds: 60 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 1 });
    expect((await failed.all())[0]!.exception).toMatch(/test\.welcome has been attempted 1 times without finishing/);
    expect(application.seen.entries).toEqual([]);
  });

  it('aborts job.signal at the timeout; a job that stops counts the attempt as failed (timed out)', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);

    await push(application, driver, 'test.polite-slow', {}, { tries: 1 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 1 })).toMatchObject({ failed: 1 });
    expect((await failed.all())[0]!.exception).toMatch(/^JobTimeoutError: test\.polite-slow timed out after 0\.1s/);
  });

  it('gives up on a job that ignores its timeout and the grace period — the claim stays, for retryAfterSeconds', async () => {
    await using application = await app();
    const { driver, worker: w } = worker(application);

    await push(application, driver, 'test.rude-slow', {});
    let stuck: unknown;

    await expect(
      w.run({
        queues: ['default'],
        stopWhenEmpty: true,
        stopTimeout: 0.1,
        onStuck: (_job, error) => {
          stuck = error;
        },
      }),
    ).rejects.toThrow(JobStuckError);
    expect(String(stuck)).toMatch(/test\.rude-slow ignored its timeout of 0\.1s and did not stop within 0\.1s more/);
    expect(driver.entries()).toMatchObject([{ reserved: true, attempts: 1 }]);
  });

  it('when asked to stop, lets the running job finish, then claims nothing more', async () => {
    await using application = await app();
    const { driver, worker: w } = worker(application);

    await push(application, driver, 'test.welcome', { userId: 1 });
    await push(application, driver, 'test.welcome', { userId: 2 });
    const stop = new AbortController();

    stop.abort();
    expect(await w.run({ queues: ['default'], signal: stop.signal })).toMatchObject({ processed: 0, reason: 'stopped' });
    expect(driver.entries()).toHaveLength(2);
  });

  it('when asked to stop, releases a job that does not finish within the stop timeout, its attempt given back', async () => {
    await using application = await app();
    const { driver, worker: w } = worker(application);

    await push(application, driver, 'test.rude-slow', {});
    const stop = new AbortController();
    const running = w.run({ queues: ['default'], signal: stop.signal, stopTimeout: 0.05 });

    await sleep(20);
    stop.abort();
    expect(await running).toMatchObject({ reason: 'interrupted' });
    expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
  });

  it('refuses to start when retryAfterSeconds does not cover a job timeout plus the stop timeout', () => {
    const registry = new JobRegistry().add([WelcomeJob, PoliteSlowJob], 'module test');

    expect(() => checkTimeouts(registry, 'database', 70, 10)).toThrow(QueueSetupError);
    expect(() => checkTimeouts(registry, 'database', 70, 10)).toThrow('[marmeon:Q4] The queue connection "database"');
    expect(() => checkTimeouts(registry, 'database', 70, 10)).toThrow(
      'The queue connection "database" gives a claimed job 70s (retryAfterSeconds) before another worker may take it, but test.welcome (timeout 60s) may hold it for its timeout plus the worker\'s --stop-timeout of 10s — a second worker would run it while the first still does. Raise retryAfterSeconds (e.g. QUEUE_DATABASE_RETRY_AFTER_SECONDS) above timeout + stop timeout, or lower the job\'s static timeout.',
    );
    expect(() => checkTimeouts(registry, 'database', 71, 10)).not.toThrow();
  });
});

describe('the QueueFake', () => {
  it('narrows assertions by queue, connection and delay, and names the values that did not match', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);

    application.clock.freeze();
    await fake.dispatch(WelcomeJob, { userId: 7 }, { queue: 'mail', delay: { minutes: 5 } });
    await fake.dispatch(WelcomeJob, { userId: 8 });
    const defaultConnection = application.container.make(QueueConnections).default;

    await fake.dispatch(WelcomeJob, { userId: 9 }, { queue: 'mail', connection: 'sync' });

    fake
      .assertDispatched(WelcomeJob, undefined, { queue: 'mail', delay: { minutes: 5 } })
      .assertDispatched(WelcomeJob, { userId: 7 }, { delay: 300 });
    fake.assertDispatched(WelcomeJob, { userId: 8 }, { queue: 'default', delay: 0 });
    // A dispatch that named no connection went to the default connection; one that named it did not.
    fake
      .assertDispatched(WelcomeJob, { userId: 8 }, { connection: defaultConnection })
      .assertDispatched(WelcomeJob, { userId: 9 }, { connection: 'sync' });
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 9 }, { connection: defaultConnection })).toThrow(
      /on the connection "database"\. Found: connection "sync"\./,
    );
    // A dispatch without a connection shows the connection it resolved to, not a placeholder.
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 8 }, { connection: 'sync' })).toThrow(
      /Found: connection "database"\./,
    );
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 7 }, { queue: 'default', delay: { minutes: 5 } })).toThrow(
      /matching the given payload and on the queue "default" and with a delay of 300 s\. Found: queue "mail", delay 300 s\./,
    );
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 7 }, { queue: 'mail', delay: 60 })).toThrow(
      /with a delay of 60 s\. Found: queue "mail", delay 300 s\./,
    );
    fake
      .assertDispatchedTimes(WelcomeJob, 2, undefined, { queue: 'mail' })
      .assertDispatchedTimes(WelcomeJob, 1, undefined, { queue: 'mail', delay: 300 });
    expect(() => fake.assertDispatchedTimes(WelcomeJob, 2, undefined, { queue: 'mail', delay: 300 })).toThrow(
      /Expected 2 × WelcomeJob \(test\.welcome\) on the queue "mail" and with a delay of 300 s, dispatched 1\. Found: queue "mail", delay 300 s; queue "default", delay 0 s; queue "mail", delay 0 s\./,
    );
    fake
      .assertNotDispatched(WelcomeJob, undefined, { queue: 'other' })
      .assertNotDispatched(WelcomeJob, { userId: 7 }, { queue: 'default' });
    expect(() => fake.assertNotDispatched(WelcomeJob, undefined, { queue: 'mail', delay: 300 })).toThrow(
      /Expected no WelcomeJob \(test\.welcome\) on the queue "mail" and with a delay of 300 s to be dispatched, found 1: \{"userId":7\}\./,
    );
    expect(() => fake.assertNotDispatched(WelcomeJob, { userId: 7 }, { queue: 'mail' })).toThrow(
      /Expected no WelcomeJob \(test\.welcome\) matching the given payload and on the queue "mail" to be dispatched, found 1: \{"userId":7\}\./,
    );
    // An invalid delay fails like a dispatch would, it is no silent mismatch.
    for (const [delay, error] of [
      [-1, QueueError],
      [Number.NaN, TypeError],
      [2 ** 31, QueueError],
    ] as const) {
      await expect(fake.dispatch(WelcomeJob, { userId: 1 }, { delay })).rejects.toThrow(error);
      expect(() => fake.assertDispatched(WelcomeJob, undefined, { delay })).toThrow(error);
      expect(() => fake.assertNotDispatched(WelcomeJob, undefined, { delay })).toThrow(error);
      expect(() => fake.assertDispatchedTimes(WelcomeJob, 0, undefined, { delay })).toThrow(error);
    }
  });

  it('combines a unique key with queue, connection and delay in one assertion', async () => {
    await using application = await app({ cache: true });
    const fake = new QueueFake(application.container);

    application.clock.freeze();
    await fake.dispatch(WelcomeJob, { userId: 1 }, { unique: 'u:1', queue: 'mail', delay: 60 });
    await fake.dispatch(WelcomeJob, { userId: 2 }, { unique: 'u:2', queue: 'other', connection: 'sync' });
    fake
      .assertDispatched(WelcomeJob, undefined, { unique: 'u:1', queue: 'mail', delay: 60 })
      .assertDispatched(WelcomeJob, undefined, { unique: 'u:2', queue: 'other', connection: 'sync' });
    expect(() => fake.assertDispatched(WelcomeJob, undefined, { unique: 'u:1', queue: 'other' })).toThrow(
      /with the unique key "u:1" and on the queue "other"/,
    );
    expect(() => fake.assertDispatched(WelcomeJob, undefined, { unique: 'u:2', queue: 'mail' })).toThrow(AssertionError);
    expect(() => fake.assertDispatched(WelcomeJob, undefined, { unique: 'u:3', queue: 'mail' })).toThrow(AssertionError);
  });

  it('takes the queue of a dispatch that named none from its connection, as the real queue does', async () => {
    await using application = await app({ env: { QUEUE_DATABASE_QUEUE: 'mails' } });
    const fake = new QueueFake(application.container);

    await fake.dispatch(WelcomeJob, { userId: 7 });
    await fake.dispatch(WelcomeJob, { userId: 8 }, { connection: 'sync' });
    fake
      .assertDispatched(WelcomeJob, { userId: 7 }, { queue: 'mails' })
      .assertDispatched(WelcomeJob, { userId: 8 }, { queue: 'default' });
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 7 }, { queue: 'default' })).toThrow(/Found: queue "mails"\./);
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 8 }, { queue: 'mails' })).toThrow(AssertionError);
    fake.assertNotDispatched(WelcomeJob, { userId: 7 }, { queue: 'default' });
    expect(() => fake.assertNotDispatched(WelcomeJob, { userId: 7 }, { queue: 'mails' })).toThrow(AssertionError);
  });

  it('refuses a filter that names an unknown connection or an unknown key, instead of passing quietly', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);

    await fake.dispatch(WelcomeJob, { userId: 7 });
    expect(() => fake.assertNotDispatched(WelcomeJob, undefined, { connection: 'reddis' })).toThrow(QueueSetupError);
    expect(() => fake.assertNotDispatched(WelcomeJob, undefined, { connection: 'reddis' })).toThrow(
      'The queue connection "reddis" is not configured',
    );
    expect(() => fake.assertDispatched(WelcomeJob, undefined, { connection: 'reddis' })).toThrow(QueueSetupError);
    expect(() => fake.assertDispatchedTimes(WelcomeJob, 0, undefined, { connection: 'reddis' })).toThrow(QueueSetupError);
    const typo = { dealy: 60 } as never;

    expect(() => fake.assertNotDispatched(WelcomeJob, undefined, typo)).toThrow(/Unknown option "dealy"/);
    expect(() => fake.assertDispatched(WelcomeJob, undefined, typo)).toThrow(TypeError);
    expect(() => fake.assertDispatchedTimes(WelcomeJob, 0, undefined, typo)).toThrow(TypeError);
    // Only assertDispatched matches a unique key.
    expect(() => fake.assertNotDispatched(WelcomeJob, undefined, { unique: 'k' } as never)).toThrow(/Unknown option "unique"/);
    expect(() => fake.assertDispatchedTimes(WelcomeJob, 0, undefined, { unique: 'k' } as never)).toThrow(TypeError);
  });

  it('records dispatches (checked like real ones), asserts on them, and runs them for real on work()', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);

    application.clock.freeze();
    fake.assertNothingDispatched();
    await fake.dispatch(WelcomeJob, { userId: 7 }, { queue: 'mail' });
    await fake.dispatch(FlakyJob, { failUntil: 2 });
    await expect(fake.dispatch(WelcomeJob, { userId: 'x' } as never)).rejects.toThrow(JobPayloadError);

    fake
      .assertDispatched(WelcomeJob)
      .assertDispatched(WelcomeJob, { userId: 7 })
      .assertDispatched(WelcomeJob, (payload, job) => payload.userId > 5 && job.queue === 'mail');
    fake.assertDispatchedTimes(WelcomeJob, 1).assertNotDispatched(WelcomeJob, { userId: 8 }).assertNotDispatched(ChoosyJob);
    expect(() => fake.assertDispatched(WelcomeJob, { userId: 8 })).toThrow(
      /Expected WelcomeJob \(test\.welcome\) to be dispatched matching the given payload\. Dispatched: WelcomeJob \{"userId":7\}; FlakyJob \{"failUntil":2\}\./,
    );
    expect(() => fake.assertNothingDispatched()).toThrow(/Expected no job to be dispatched/);
    expect(application.seen.entries).toEqual([]);

    expect(await fake.work()).toMatchObject({ processed: 2, released: 1 });
    expect(application.seen.entries.map((entry) => entry.job)).toEqual(['test.welcome', 'test.flaky']);
    application.clock.travel({ seconds: 10 });
    expect(await fake.work()).toMatchObject({ processed: 1, released: 0, failed: 0 });
    expect(await fake.failed()).toEqual([]);
    expect(fake.pending()).toEqual([]);
  });

  it('stands in for the Queue in a transaction too', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const db = application.container.make(Connections).get();

    await db.transaction().execute((trx) => fake.using(trx).dispatch(WelcomeJob, { userId: 1 }));
    expect(fake.dispatched(WelcomeJob)).toMatchObject([{ payload: { userId: 1 }, inTransaction: true }]);
  });

  it('records a dispatch through using(trx) of connections.transaction() with the commit, and nothing after a rollback', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const connections = application.container.make(Connections);

    await expect(
      connections.transaction(async (trx) => {
        await fake.using(trx).dispatch(WelcomeJob, { userId: 1 });
        expect(fake.dispatched(WelcomeJob)).toEqual([]);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    fake.assertNothingDispatched();
    expect(fake.pending()).toEqual([]);
    expect(await fake.work()).toMatchObject({ processed: 0 });
    expect(application.seen.entries).toEqual([]);

    await connections.transaction((trx) => fake.using(trx).dispatch(WelcomeJob, { userId: 2 }));
    expect(fake.dispatched(WelcomeJob)).toMatchObject([{ payload: { userId: 2 }, inTransaction: true }]);
    expect(await fake.work()).toMatchObject({ processed: 1 });
  });

  it('counts a delay from the dispatch, not from the commit, inside connections.transaction()', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const connections = application.container.make(Connections);

    application.clock.freeze();
    await connections.transaction(async () => {
      await fake.dispatch(WelcomeJob, { userId: 1 }, { delay: { seconds: 30 } });
      application.clock.travel({ seconds: 60 });
    });
    expect(await fake.work()).toMatchObject({ processed: 1 });
  });

  it('records a dispatch through a transaction the app began itself at once — nothing reports its end', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const db = application.container.make(Connections).get();

    await expect(
      db.transaction().execute(async (trx) => {
        await fake.using(trx).dispatch(WelcomeJob, { userId: 1 });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(fake.dispatched(WelcomeJob)).toMatchObject([{ inTransaction: true }]);
  });

  it('refuses a unique job, and a sync one, through a transaction the app began itself like the Queue', async () => {
    await using application = await app();
    const fake = new QueueFake(application.container);
    const db = application.container.make(Connections).get();

    await expect(
      db.transaction().execute((trx) => fake.using(trx).dispatch(WelcomeJob, { userId: 1 }, { unique: 'welcome' })),
    ).rejects.toThrow(/unique job cannot follow a transaction you began yourself/);
    await using synced = await app({ env: { QUEUE_DRIVER: 'sync' } });
    const syncFake = new QueueFake(synced.container);
    const syncDb = synced.container.make(Connections).get();

    await expect(syncDb.transaction().execute((trx) => syncFake.using(trx).dispatch(WelcomeJob, { userId: 1 }))).rejects.toThrow(
      /sync queue cannot run a job for a transaction you began yourself/,
    );
    expect(fake.dispatched(WelcomeJob)).toEqual([]);
  });
});

// Type guarantees — checked by the build, never run.
export function typeChecks(queue: Queue): void {
  void queue.dispatch(WelcomeJob, { userId: 1 });
  void queue.dispatch(WelcomeJob, { userId: 1 }, { delay: { minutes: 5 }, queue: 'mail' });
  void queue.bulk([
    [WelcomeJob, { userId: 1 }],
    [FlakyJob, { failUntil: 2 }],
  ]);
  // @ts-expect-error — the payload comes from the schema
  void queue.dispatch(WelcomeJob, { userId: 'x' });
  // @ts-expect-error — a missing field
  void queue.dispatch(WelcomeJob, {});
  // @ts-expect-error — in a bulk list too
  void queue.bulk([[WelcomeJob, { userId: 'x' }]]);

  class NotAJob {
    handle() {}
  }
  // @ts-expect-error — the connection is an option: size('mail', { connection: 'redis' })
  void queue.size('mail', 'redis');
  void queue.size('mail', { connection: 'redis' });

  // @ts-expect-error — no static job / schema
  void queue.dispatch(NotAJob, {});

  class WrongHandle {
    static readonly job = 'test.wrong-handle';
    static readonly schema = v.object({ userId: v.number() });
    handle(_payload: { userId: string }) {}
  }
  // @ts-expect-error — handle() takes another payload than the schema yields
  void queue.dispatch(WrongHandle, { userId: 1 });

  class DateJob {
    static readonly job = 'test.date';
    static readonly schema = v.object({ at: v.date() });
    handle() {}
  }
  // @ts-expect-error — a Date is not JSON
  void queue.dispatch(DateJob, { at: new Date() });

  class NullableJob {
    static readonly job = 'test.nullable';
    static readonly schema = v.object({ user: v.nullable(v.object({ id: v.number() })), tags: v.optional(v.array(v.string())) });
    handle() {}
  }
  void queue.dispatch(NullableJob, { user: null });
}

const FORMATS = new URL('./__fixtures__/formats/', import.meta.url);
const fixtures = (format: string) =>
  readdirSync(new URL(`${format}/`, FORMATS)).map((name) => ({
    name,
    text: readFileSync(new URL(`${format}/${name}`, FORMATS), 'utf8'),
  }));

describe('the version of the job record', () => {
  /** Reads a version 3 as a version 1 — what a later release's reader does for the version it replaces. */
  async function withSyntheticReader<T>(run: () => Promise<T> | T): Promise<T> {
    RECORD_READERS[3] = (value, depth) => RECORD_READERS[1]!({ ...value, v: 1 }, depth);
    try {
      return await run();
    } finally {
      delete RECORD_READERS[3];
    }
  }

  const raw = (driver: MemoryQueueDriver, record: Record<string, unknown>) => driver.push('default', JSON.stringify(record), 0);
  const base = (application: Application, extra: Record<string, unknown> = {}) => ({
    uuid: crypto.randomUUID(),
    job: 'test.welcome',
    data: { userId: 1 },
    tries: 3,
    backoff: [],
    dispatchedAt: application.container.make(Clock).now(),
    ...extra,
  });

  it('reads every fixture of the format and runs it', async () => {
    const files = fixtures('job-record');

    expect(files.map(({ name }) => name)).toContain('v1.json');
    for (const { name, text } of files)
      expect(parseRecord(text), name).toMatchObject({ kind: 'record', record: { v: name.startsWith('v2-') ? 2 : 1 } });
    const parsed = (name: string) =>
      (
        parseRecord(files.find((file) => file.name === name)!.text) as {
          record: {
            chain?: unknown[];
            unique?: unknown;
            encrypted?: true;
            fromReporter?: true;
            exceptions?: number;
            priority?: number;
            outcome?: string;
          };
        }
      ).record;

    expect(parsed('v1-chain.json').chain).toHaveLength(2);
    expect(parsed('v1-unique.json').unique).toMatchObject({ until: 'processing' });
    expect(parsed('v1-encrypted.json').encrypted).toBe(true);
    expect(parsed('v1-from-reporter.json')).toMatchObject({ fromReporter: true });
    expect(parsed('v1.json')).not.toHaveProperty('fromReporter');
    expect(parsed('v1-exceptions.json')).toMatchObject({ exceptions: 1 });
    expect(parsed('v1.json')).not.toHaveProperty('exceptions');
    expect(parsed('v1-priority.json')).toMatchObject({ priority: -5 });
    expect(parsed('v1.json')).not.toHaveProperty('priority');

    expect(parsed('v2-batch.json')).toMatchObject({
      batch: { id: 'e0000000-0000-4000-8000-000000000001', member: 'd0000000-0000-4000-8000-000000000001' },
    });
    expect(parsed('v2-follows.json')).toMatchObject({ follows: 'e0000000-0000-4000-8000-000000000001' });
    expect(parsed('v2-parent.json')).toMatchObject({ parentOf: 'e0000000-0000-4000-8000-000000000002' });
    expect(parsed('v2-encrypted.json').encrypted).toBe(true);
    expect(parsed('v2-batch-outcome.json')).toMatchObject({ outcome: 'failed' });
    expect(parsed('v2-batch.json')).not.toHaveProperty('outcome');
    const outcome = (value: unknown) => {
      const read = parseRecord(
        JSON.stringify({ ...JSON.parse(files.find((file) => file.name === 'v2-batch.json')!.text), outcome: value }),
      );

      return read.kind === 'record' ? read.record.outcome : read.kind;
    };

    // An outcome this release does not know reads as a failure: the gate of a cancelled batch keeps the entry instead of skipping the job.
    expect([outcome('succeeded'), outcome('failed'), outcome('later'), outcome(null)]).toEqual([
      'succeeded',
      'failed',
      'failed',
      'failed',
    ]);

    await using application = await app();
    // The time the fixtures were dispatched: a held record is not yet old enough to fail.
    application.clock.freeze(1_790_000_000_000);
    const { driver, failed, worker: w } = worker(application);

    for (const { text } of files) await driver.push('default', text, 0);
    // The parent of a flow and a member of a batch are dropped (their flow and batch are gone here), and a continuation runs with the rest.
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 14, failed: 0, released: 0 });
    expect(await failed.all()).toEqual([]);
    expect(driver.entries()).toEqual([]);
    expect(application.seen.entries.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining([
        { userId: 7 },
        { userId: 1 },
        { userId: 2 },
        { userId: 3 },
        { userId: 4 },
        { userId: 5 },
        { userId: 6 },
        { userId: 12 },
        { email: 'ada@example.com', token: 'reset-token' },
      ]),
    );
    expect(application.seen.entries.map(({ payload }) => payload)).not.toContainEqual({ userId: 13 });
    expect(application.seen.entries.map(({ payload }) => payload)).not.toContainEqual({ userId: 11 });
  });

  describe('version 2', () => {
    const ID = 'e0000000-0000-4000-8000-000000000001';
    const MEMBER = 'd0000000-0000-4000-8000-000000000009';
    const text = (extra: Record<string, unknown>) =>
      JSON.stringify({
        v: 2,
        uuid: MEMBER,
        job: 'test.welcome',
        data: { userId: 1 },
        tries: 1,
        backoff: [],
        dispatchedAt: 5,
        ...extra,
      });
    const invalid = (extra: Record<string, unknown>) => parseRecord(text(extra)) as { kind: string; reason: string };

    it('reads a record without the fields of a batch as it reads version 1', () => {
      const parsed = parseRecord(text({}));

      expect(parsed).toMatchObject({ kind: 'record', record: { v: 2, uuid: MEMBER, job: 'test.welcome' } });
      expect((parsed as { record: object }).record).not.toHaveProperty('batch');
    });

    it('refuses a field that is there and unreadable, each with its own reason — a record that lost its batch would run outside it', () => {
      const noId = 'The record\'s "batch" has no readable id — it would run outside its batch.';
      const noMember = 'The record\'s "batch" has no readable member — it would run outside its batch.';
      const noBatch = 'The record\'s "follows" is not a batch id.';
      const noFlow = 'The record\'s "parentOf" is not a flow id.';
      const both = 'The record names both "follows" and "parentOf" — it cannot follow a batch and be the parent of a flow.';
      const table: [Record<string, unknown>, string][] = [
        [{ batch: { id: 'not-a-uuid', member: MEMBER } }, noId],
        [{ batch: { id: ID.toUpperCase(), member: MEMBER } }, noId],
        [{ batch: { member: MEMBER } }, noId],
        [{ batch: ID }, noId],
        [{ batch: null }, noId],
        [{ batch: [] }, noId],
        [{ batch: { id: ID } }, noMember],
        [{ batch: { id: ID, member: 'x' } }, noMember],
        [{ follows: 'nope' }, noBatch],
        [{ follows: null }, noBatch],
        [{ follows: 5 }, noBatch],
        [{ parentOf: 'nope' }, noFlow],
        [{ parentOf: null }, noFlow],
        [{ follows: ID, parentOf: ID }, both],
      ];

      for (const [extra, reason] of table)
        expect(invalid(extra), JSON.stringify(extra)).toMatchObject({ kind: 'invalid', reason });
    });

    it('reads a batch with a follows field next to it', () => {
      expect(parseRecord(text({ batch: { id: ID, member: MEMBER }, follows: ID }))).toMatchObject({
        kind: 'record',
        record: { batch: { id: ID }, follows: ID },
      });
    });

    it('is foreign to a worker that has no reader of version 2 — what the release before does', () => {
      const saved = RECORD_READERS[2]!;

      delete RECORD_READERS[2];
      try {
        expect(parseRecord(text({ batch: { id: ID, member: MEMBER } }))).toMatchObject({
          kind: 'foreign',
          envelope: { v: 2, uuid: MEMBER, job: 'test.welcome' },
        });
      } finally {
        RECORD_READERS[2] = saved;
      }
    });

    it('reads a version 2 link under a version 1 head with its own version', () => {
      const link = JSON.parse(text({ batch: { id: ID, member: MEMBER } }));
      const head = { ...JSON.parse(text({})), v: 1, chain: [link] };

      expect(parseRecord(JSON.stringify(head))).toMatchObject({
        kind: 'record',
        record: { v: 1, chain: [{ v: 2, batch: { id: ID } }] },
      });
    });

    it('reads a link of a chain with its own version', () => {
      const link = JSON.parse(text({ batch: { id: ID, member: MEMBER } }));
      const head = JSON.parse(text({ chain: [link, { ...link, v: 1, batch: 'ignored by version 1' }] }));

      expect(parseRecord(JSON.stringify(head))).toMatchObject({
        kind: 'record',
        record: { v: 2, chain: [{ v: 2, batch: { id: ID } }, { v: 1 }] },
      });
      expect(parseRecord(JSON.stringify({ ...head, chain: [{ ...link, batch: { id: 'x', member: MEMBER } }] }))).toMatchObject({
        kind: 'invalid',
        reason: expect.stringMatching(/^Link 1 of the record's chain cannot be read/),
      });
    });

    it('refuses a record without an id that is a lowercase UUID instead of inventing one: its payload is bound to it', () => {
      for (const uuid of [undefined, '', 'not-a-uuid', MEMBER.toUpperCase(), 5, null]) {
        const read = parseRecord(
          JSON.stringify({
            v: 2,
            ...(uuid === undefined ? {} : { uuid }),
            job: 'test.welcome',
            data: {},
            tries: 1,
            backoff: [],
            dispatchedAt: 5,
          }),
        ) as { kind: string; reason: string };

        expect(read, String(uuid)).toMatchObject({
          kind: 'invalid',
          reason: 'The record has no id that is a lowercase UUID — its payload is bound to it.',
        });
      }

      // A link of a chain too.
      const link = { v: 2, job: 'test.welcome', data: {}, tries: 1, backoff: [], dispatchedAt: 5 };

      expect(parseRecord(text({ chain: [link] }))).toMatchObject({
        kind: 'invalid',
        reason: expect.stringMatching(/^Link 1 of the record's chain cannot be read/),
      });
      // Version 1 reads as before: a record without an id gets one.
      expect(
        parseRecord(JSON.stringify({ v: 1, job: 'test.welcome', data: {}, tries: 1, backoff: [], dispatchedAt: 5 })),
      ).toMatchObject({ kind: 'record', record: { v: 1, uuid: expect.any(String) } });
    });

    it('does not read the fields of a version 1 record', () => {
      expect((parseRecord(text({ v: 1, batch: { id: ID, member: MEMBER } })) as { record: object }).record).not.toHaveProperty(
        'batch',
      );
    });

    it('decrypts an encrypted record only with the context of version 2', async () => {
      await using application = await app();
      const encrypter = application.container.make((await import('@marmeon/encryption')).Encrypter);
      const secret = JSON.stringify({ email: 'a@b.c', token: 't' });
      const runner = new JobRunner(application.container, application.container.make(JobRegistry), async () => encrypter);
      const encrypted = async (version: number, record: Record<string, unknown> = {}, boundTo = MEMBER) =>
        text({
          job: 'test.reset-link',
          encrypted: true,
          data: await encrypter.encrypt(secret, cipherContext('test.reset-link', version, boundTo)),
          ...record,
        });

      expect(await runner.prepare(await encrypted(2))).toMatchObject({ kind: 'ready', payload: { email: 'a@b.c', token: 't' } });
      // The same ciphertext under the context of version 1 is not this record's: held like a key this worker does not know.
      expect(await runner.prepare(await encrypted(1))).toMatchObject({
        kind: 'foreign',
        reason: expect.stringMatching(/cannot be decrypted/),
      });
      // Rewritten to version 1 the ciphertext of version 2 does not open either.
      expect(await runner.prepare((await encrypted(2)).replace('"v":2', '"v":1'))).toMatchObject({
        kind: 'foreign',
        reason: expect.stringMatching(/cannot be decrypted/),
      });
      // Bound to the record's own id: the ciphertext of another record of the same class, or one made without an id, does not open.
      expect(await runner.prepare(await encrypted(2, {}, crypto.randomUUID()))).toMatchObject({
        kind: 'foreign',
        reason: expect.stringMatching(/cannot be decrypted/),
      });
      expect(
        await runner.prepare(
          text({ job: 'test.reset-link', encrypted: true, data: await encrypter.encrypt(secret, 'queue:v2:test.reset-link') }),
        ),
      ).toMatchObject({ kind: 'foreign', reason: expect.stringMatching(/cannot be decrypted/) });
      // A member of a batch and the parent of a flow are decrypted and read as ready: the worker decides whether they run.
      expect(await runner.prepare(await encrypted(2, { batch: { id: ID, member: MEMBER } }))).toMatchObject({
        kind: 'ready',
        payload: { email: 'a@b.c', token: 't' },
      });
      expect(await runner.prepare(await encrypted(2, { parentOf: ID }))).toMatchObject({
        kind: 'ready',
        payload: { email: 'a@b.c', token: 't' },
      });
    });

    it('drops the parent of a flow that is gone and a member of a batch that is gone without running them, and runs a continuation and a record without the fields', async () => {
      await using application = await app();
      application.clock.freeze();
      const events: JobEvent[] = [];
      const container = application.container;
      const driver = new MemoryQueueDriver({ clock: container.make(Clock) });
      const runner = new JobRunner(container, container.make(JobRegistry), async () =>
        container.make((await import('@marmeon/encryption')).Encrypter),
      );
      const w = new Worker({
        driver,
        connection: 'memory',
        runner,
        failed: new MemoryFailedJobStore(),
        clock: container.make(Clock),
        logger: silent,
        events: async (event) => void events.push(event),
      });
      const now = application.clock.now();
      const at = { dispatchedAt: now, availableAt: now };

      await raw(driver, { ...JSON.parse(text({ parentOf: ID })), ...at });
      expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, released: 0, failed: 0 });
      expect(application.seen.entries).toEqual([]);
      expect(events.filter((event) => event instanceof JobReleased)).toEqual([]);
      expect(driver.entries()).toHaveLength(0);
      // A member of a batch whose batch is gone is dropped without running; a continuation runs, as does a record without the fields.
      for (const extra of [{ batch: { id: ID, member: MEMBER } }, { follows: ID }])
        await raw(driver, { ...JSON.parse(text(extra)), ...at });
      expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, released: 0, failed: 0 });
      expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }]);
      expect(driver.entries()).toHaveLength(0);
      application.seen.entries.length = 0;
      const plain = worker(application);

      await raw(plain.driver, { ...JSON.parse(text({})), ...at });
      expect(await plain.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
        processed: 1,
        released: 0,
        failed: 0,
      });
      expect(application.seen.entries).toHaveLength(1);
    });

    it('writes version 2 with the three fields only when asked to, and encrypts under its context', async () => {
      await using application = await app();
      const deps = {
        registry: application.container.make(JobRegistry),
        cipher: async () => application.container.make((await import('@marmeon/encryption')).Encrypter),
        clock: application.container.make(Clock),
      };

      expect((await prepareRecord(deps, WelcomeJob, { userId: 1 })).record).toMatchObject({ v: 1 });
      expect((await prepareRecord(deps, WelcomeJob, { userId: 1 })).record).not.toHaveProperty('batch');
      const plain = await prepareRecord(deps, WelcomeJob, { userId: 1 }, { version: 2 });

      expect(plain.record).toMatchObject({ v: 2 });
      expect(parseRecord(plain.serialized)).toMatchObject({ kind: 'record', record: { v: 2 } });
      const { record, serialized } = await prepareRecord(
        deps,
        ResetLinkJob,
        { email: 'a@b.c', token: 't' },
        { version: 2, batch: { id: ID, member: MEMBER } },
      );

      expect(record).toMatchObject({ v: 2, batch: { id: ID, member: MEMBER } });
      expect(parseRecord(serialized)).toMatchObject({ kind: 'record', record: { v: 2, batch: { id: ID } } });
      const both = await prepareRecord(
        deps,
        WelcomeJob,
        { userId: 1 },
        { version: 2, batch: { id: ID, member: MEMBER }, follows: ID },
      );

      expect(parseRecord(both.serialized)).toMatchObject({ kind: 'record', record: { follows: ID } });
      const runner = new JobRunner(application.container, deps.registry, deps.cipher);

      expect(await runner.prepare(serialized)).toMatchObject({ kind: 'ready' });
      const parent = await prepareRecord(deps, WelcomeJob, { userId: 1 }, { version: 2, parentOf: ID });

      expect(await runner.prepare(parent.serialized)).toMatchObject({ kind: 'ready' });
      expect(isQueueId(ID)).toBe(true);
      expect(isQueueId(ID.toUpperCase())).toBe(false);
    });

    it('refuses to write a record of a batch or a flow that a reader would refuse or misread — before it encrypts anything', async () => {
      await using application = await app();
      let encrypted = 0;
      const deps = {
        registry: application.container.make(JobRegistry),
        cipher: async () => {
          encrypted++;

          return application.container.make((await import('@marmeon/encryption')).Encrypter);
        },
        clock: application.container.make(Clock),
      };
      const wrongVersion = (version: number) =>
        `A record of a batch or a flow is written as version 2, not ${version}: a worker that reads version 1 would run it outside its batch.`;
      const cases: [Record<string, unknown>, string][] = [
        [{ batch: { id: ID, member: MEMBER } }, wrongVersion(1)],
        [{ version: 1, follows: ID }, wrongVersion(1)],
        [{ parentOf: ID }, wrongVersion(1)],
        [
          { version: 2, batch: { id: ID.toUpperCase(), member: MEMBER } },
          'The record\'s "batch" has no readable id — it would run outside its batch.',
        ],
        [
          { version: 2, batch: { id: 'nope', member: MEMBER } },
          'The record\'s "batch" has no readable id — it would run outside its batch.',
        ],
        [
          { version: 2, batch: { id: ID, member: 'nope' } },
          'The record\'s "batch" has no readable member — it would run outside its batch.',
        ],
        [{ version: 2, follows: 'nope' }, 'The record\'s "follows" is not a batch id.'],
        [{ version: 2, parentOf: ID.toUpperCase() }, 'The record\'s "parentOf" is not a flow id.'],
        [
          { version: 2, follows: ID, parentOf: ID },
          'The record names both "follows" and "parentOf" — it cannot follow a batch and be the parent of a flow.',
        ],
      ];

      for (const [extra, message] of cases) {
        await expect(
          prepareRecord(deps, ResetLinkJob, { email: 'a@b.c', token: 't' }, extra as never),
          JSON.stringify(extra),
        ).rejects.toThrow(new QueueError(message));
      }

      expect(encrypted).toBe(0);
    });
  });

  it('reads the member of the redis driver around the payload it does not look into', () => {
    const text = fixtures('redis-member')[0]!.text;
    const member = parseMember(text);

    expect(member).toMatchObject({ id: '5b0e1c2a-7d3f-4e9b-8a61-2c4d6e8f0a13', attempts: 1 });
    expect(parseRecord(member.payload)).toMatchObject({ kind: 'record', record: { job: 'test.welcome' } });
  });

  it('writes the version on every record it queues — also on the links of a chain', async () => {
    await using application = await app();
    const queue = application.container.make(Queue);

    await queue.chain([
      [WelcomeJob, { userId: 1 }],
      [WelcomeJob, { userId: 2 }],
    ]);
    const rows = (await sql<{ payload: string }>`select payload from jobs`.execute(application.container.make(Connections).get()))
      .rows;
    const record = JSON.parse(rows[0]!.payload);

    expect([record.v, record.chain[0].v]).toEqual([1, 1]);
  });

  it('names a chain link without a version without a second code in the middle of the message', () => {
    const link = { uuid: 'l', job: 'test.welcome', data: {}, dispatchedAt: 5 };
    const parsed = parseRecord(
      JSON.stringify({ uuid: 'u', job: 'test.welcome', data: {}, dispatchedAt: 5, v: 1, chain: [link] }),
    );

    expect(parsed).toMatchObject({
      kind: 'invalid',
      reason: expect.stringMatching(/^Link 1 of the record's chain cannot be read — The record was queued by a release before/),
    });
    expect((parsed as { reason: string }).reason).not.toContain('[marmeon:');
  });

  it('keeps one reader per version: a registered version 3 is read next to 1 and 2, a version 4 is foreign', async () => {
    const ID = 'c0000000-0000-4000-8000-0000000000aa';
    const text = (value: unknown) => JSON.stringify({ uuid: ID, job: 'test.welcome', data: {}, dispatchedAt: 5, v: value });

    expect(parseRecord(text(3)).kind).toBe('foreign');
    await withSyntheticReader(() => {
      expect(parseRecord(text(1)).kind).toBe('record');
      expect(parseRecord(text(2))).toMatchObject({ kind: 'record', record: { v: 2 } });
      expect(parseRecord(text(3))).toMatchObject({ kind: 'record', record: { v: 1 } });
      expect(parseRecord(text(4))).toMatchObject({
        kind: 'foreign',
        envelope: { v: 4, uuid: ID, job: 'test.welcome', dispatchedAt: 5 },
      });
    });
  });

  it('holds a record of a newer version: it never runs, the attempt is given back, the pause grows with its age', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const now = application.clock.now();
    const id = crypto.randomUUID();

    await raw(
      driver,
      base(application, { v: 3, uuid: id, tries: 1, dispatchedAt: now - 400_000, restriction: 'only-for-admins' }),
    );
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, released: 1, failed: 0 });
    expect(driver.entries()).toMatchObject([{ attempts: 0, availableAt: now + 100_000 }]);
    application.clock.travel({ seconds: 100 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1 });
    // Older again: a longer pause, at most five minutes.
    application.clock.travel({ hours: 3 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1 });
    expect(driver.entries()).toMatchObject([{ attempts: 0, availableAt: application.clock.now() + 300_000 }]);
    expect(application.seen.entries).toEqual([]);
    expect(await failed.all()).toEqual([]);
    // Six hours after it was dispatched nobody took it: failed with its reason and its payload, under its own id.
    application.clock.travel({ hours: 4 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1 });
    const [entry] = await failed.all();

    expect(entry).toMatchObject({
      uuid: id,
      job: 'test.welcome',
      exception: expect.stringMatching(/^Error: \[marmeon:Q2\] .*version 3.*No worker could run it within 6 hours/s),
    });
    expect(JSON.parse(entry!.payload)).toMatchObject({ v: 3, restriction: 'only-for-admins' });
    expect(application.seen.entries).toEqual([]);
  });

  it('stamps a job released with a backoff, so a worker that cannot read it yet holds it instead of failing it', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const now = application.clock.now();
    const hours = 8 * 3600;

    // Dispatched long ago and retried with a backoff of eight hours.
    await push(
      application,
      driver,
      'test.flaky',
      { failUntil: 9 },
      { tries: 3, backoff: [hours], dispatchedAt: now - 20 * 3_600_000 },
    );
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1 });
    expect(JSON.parse(driver.entries()[0]!.payload).availableAt).toBe(now + hours * 1000);
    application.clock.travel({ seconds: hours });
    // The next worker is of a release that does not know the job: the time it waited is counted from the end of the backoff.
    const entry = driver.entries()[0]!;
    const unknown = JSON.stringify({ ...JSON.parse(entry.payload), job: 'test.from-the-next-release' });
    const other = worker(application);

    await other.driver.push('default', unknown, 0);
    expect(await other.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    expect(await failed.all()).toEqual([]);
    expect(await other.failed.all()).toEqual([]);
  });

  it('runs a held record once a worker reads its version', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);

    await raw(driver, base(application, { v: 3 }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1 });
    application.clock.travel({ seconds: 15 });
    await withSyntheticReader(async () => {
      expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, released: 0, failed: 0 });
    });
    expect(application.seen.entries).toHaveLength(1);
    expect(await failed.all()).toEqual([]);
  });

  it('fails a newer record whose dispatch time cannot be read at once — it cannot be held for six hours', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);

    await raw(driver, { v: 3, uuid: crypto.randomUUID(), job: 'test.welcome', data: {}, dispatchedAt: 'yesterday' });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1, released: 0 });
    expect((await failed.all())[0]!.exception).toMatch(/dispatch time cannot be read/);
  });

  it('holds a job it does not know, or one whose payload its schema rejects (a newer enum member), however few tries it has — and warns once', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message) => void lines.push(message),
      child: () => logger,
    };

    await using application = await app({ logger });
    application.clock.freeze();
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const w = new Worker({ driver, connection: 'memory', runner, failed, clock: container.make(Clock), logger });

    await push(application, driver, 'test.choosy', { choice: 'archive' }, { tries: 1 });
    await push(application, driver, 'test.not-here', {}, { tries: 1 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 2, released: 2, failed: 0 });
    application.clock.travel({ seconds: 60 });
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 2 });
    expect(driver.entries()).toHaveLength(2);
    expect(lines.filter((line) => line.startsWith('Holding'))).toHaveLength(2);
    expect(lines.find((line) => line.startsWith('Holding test.choosy'))).toContain('no longer matches the schema');
    expect(await failed.all()).toEqual([]);
  });

  it('fails a record without a version at once, with the reason and its payload — it never runs', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);
    const record = base(application, { tries: 5 });

    await raw(driver, record);
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 1, released: 0 });
    const [entry] = await failed.all();

    expect(entry!.exception).toMatch(
      /^Error: \[marmeon:Q1\] .*before job records carried a version.*docs\/queues\.md#deploying-while-jobs-wait/s,
    );
    expect(JSON.parse(entry!.payload)).toEqual(record);
    expect(entry).toMatchObject({ uuid: record.uuid, job: 'test.welcome' });
    expect(application.seen.entries).toEqual([]);
    expect(driver.entries()).toEqual([]);
  });

  it.each([
    ['"1"', '1'],
    ['1.5', 1.5],
    ['-1', -1],
    ['0', 0],
    ['null', null],
    ['true', true],
    ['a huge number', 1e300],
  ])('never runs a record whose version is %s', async (_label, version) => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);

    await raw(driver, base(application, { v: version, tries: 5 }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1, released: 0 });
    expect((await failed.all())[0]!.exception).toMatch(/not a positive integer/);
    expect(application.seen.entries).toEqual([]);
  });

  it('fails a record whose chain has a link it cannot read, and runs no part of the chain', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);

    for (const link of [
      { job: 'test.welcome', data: { userId: 2 } },
      { v: 'x', job: 'test.welcome', data: { userId: 2 } },
      'a string',
    ]) {
      await raw(driver, { ...base(application, { v: 1 }), chain: [link] });
    }

    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 3, failed: 3, released: 0 });
    expect((await failed.all()).map((job) => job.exception.split('\n')[0])).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Error: Link 1 of the record's chain cannot be read/)]),
    );
    expect(application.seen.entries).toEqual([]);
  });

  it('reads an unknown "until" of a unique lock as "done" — the lock is held longer, never shorter', () => {
    const record = { v: 1, uuid: 'u', job: 'test.welcome', data: {}, unique: { lock: 'l', key: 'k', for: 60, until: 'later' } };

    expect(parseRecord(JSON.stringify(record))).toMatchObject({ kind: 'record', record: { unique: { until: 'done' } } });
  });

  it('still gives up on a job that comes back more often than it has tries (its worker dies during each attempt)', async () => {
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);
    const payload = JSON.stringify(base(application, { v: 1, tries: 2 }));

    expect(await w.process({ id: 'x', queue: 'default', payload, attempts: 3, reservedAt: 0 })).toBe('failed');
    expect((await failed.all())[0]!.exception).toMatch(/attempted 2 times without finishing/);
    expect(application.seen.entries).toEqual([]);
    expect(driver.entries()).toEqual([]);
  });

  it('tells a listener of each hold: JobReleased with reason "unknown", the pause and the attempt', async () => {
    await using application = await app();
    application.clock.freeze();
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const events: JobEvent[] = [];
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: container.make(Clock),
      logger: silent,
      events: async (event) => void events.push(event),
    });
    const now = application.clock.now();
    const id = crypto.randomUUID();

    await raw(driver, base(application, { v: 3, uuid: id, dispatchedAt: now - 400_000 }));
    await w.run({ queues: ['default'], stopWhenEmpty: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toBeInstanceOf(JobReleased);
    expect(events[0]).toMatchObject({
      jobId: id,
      job: 'test.welcome',
      queue: 'default',
      connection: 'memory',
      reason: 'unknown',
      delaySeconds: 100,
      attempt: 1,
    });
  });

  it('counts the time a record is held from when it could be claimed: a delay over six hours, a late link of a chain, a retried job', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const now = application.clock.now();

    // Dispatched seven hours ago for now (a delay), or put back on the queue now: not old yet.
    await raw(driver, base(application, { v: 3, dispatchedAt: now - 7 * 3_600_000, availableAt: now }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    // Without it the same record has waited seven hours.
    await raw(driver, base(application, { v: 3, dispatchedAt: now - 7 * 3_600_000 }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1 });
    expect(await failed.all()).toHaveLength(1);
  });

  it('stamps the time a record could first be claimed: at the push (with its delay), for the next link of a chain', async () => {
    await using application = await app();
    application.clock.freeze();
    const queue = application.container.make(Queue);
    const now = application.clock.now();

    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 7200 });
    await queue.chain([
      [WelcomeJob, { userId: 2 }],
      [WelcomeJob, { userId: 3 }],
    ]);
    const { rows } = await sql<{ payload: string }>`select payload from jobs order by id`.execute(
      application.container.make(Connections).get(),
    );

    expect(rows.map((row) => JSON.parse(row.payload).availableAt)).toEqual([now + 7_200_000, now]);
    const head = parseRecord(rows[1]!.payload) as { record: JobRecord };

    expect(JSON.parse(nextInChain(head.record, now + 5)!)).toMatchObject({
      job: 'test.welcome',
      data: { userId: 3 },
      availableAt: now + 5,
    });
  });

  it('fails a newer record at once whose dispatch or availability lies more than five minutes ahead of the clock, or that has no id', async () => {
    await using application = await app();
    application.clock.freeze();
    const { driver, failed, worker: w } = worker(application);
    const now = application.clock.now();

    await raw(driver, base(application, { v: 3, dispatchedAt: now + 10 * 60_000 }));
    await raw(driver, base(application, { v: 3, availableAt: now + 10 * 60_000 }));
    await raw(driver, { v: 3, job: 'test.welcome', data: {}, dispatchedAt: now });
    await raw(driver, base(application, { v: 3, dispatchedAt: now + 60_000 }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 4, failed: 3, released: 1 });
    expect((await failed.all()).map((job) => job.exception.split('\n')[0]).toReversed()).toEqual([
      expect.stringMatching(/dispatch time cannot be read/),
      expect.stringMatching(/dispatch time cannot be read/),
      expect.stringMatching(/no readable id/),
    ]);
  });

  it('labels the failure of a record without a version with the id and name it claims, tells JobFailed and frees its unique lock only when it names one', async () => {
    await using application = await app();
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const events: JobEvent[] = [];
    const failed = new MemoryFailedJobStore();
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed,
      clock: container.make(Clock),
      logger: silent,
      events: async (event) => void events.push(event),
    });
    const id = crypto.randomUUID();

    await raw(driver, base(application, { uuid: id, job: 'test.welcome' }));
    await driver.push('default', 'not json', 0);
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 2 });
    const rows = await failed.all();

    expect(rows.map((job) => job.job)).toEqual(['?', 'test.welcome']);
    expect(rows[1]!.uuid).toBe(id);
    expect(events.filter((event) => event instanceof JobFailed).map((event) => event.jobId)).toEqual([id, rows[0]!.uuid]);

    const unique = { lock: 'queue:unique:test.welcome:k', key: 'k', for: 60, until: 'done' };

    expect(parseRecord(JSON.stringify({ uuid: 'u', job: 'j', data: {}, unique }))).toMatchObject({
      kind: 'invalid',
      identity: { uuid: 'u', job: 'j', unique },
    });
    expect(parseRecord(JSON.stringify({ uuid: 'u', job: 'j', data: {}, unique: { lock: 3 } }))).toMatchObject({
      kind: 'invalid',
      identity: { uuid: 'u', job: 'j' },
    });
    expect(
      (parseRecord(JSON.stringify({ uuid: 'u', job: 'j', data: {}, unique: { lock: 3 } })) as { identity: object }).identity,
    ).not.toHaveProperty('unique');
    expect(parseRecord('[1]')).toEqual({ kind: 'invalid', reason: expect.any(String) });
  });

  it('warns once about a job it holds, remembering the thousand newest', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message) => void lines.push(message),
      child: () => logger,
    };

    await using application = await app({ logger });
    application.clock.freeze();
    const container = application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), async () =>
      container.make((await import('@marmeon/encryption')).Encrypter),
    );
    const w = new Worker({
      driver: new MemoryQueueDriver({ clock: container.make(Clock) }),
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: container.make(Clock),
      logger,
    });
    const reserved = (n: number) => ({
      id: `j${n}`,
      queue: 'default',
      attempts: 1,
      reservedAt: 0,
      payload: JSON.stringify(base(application, { v: 3, uuid: `u${n}` })),
    });

    for (let n = 1; n <= 1001; n++) await w.process(reserved(n));
    expect(lines).toHaveLength(1001);
    await w.process(reserved(1001));
    expect(lines).toHaveLength(1001);
    // The oldest was forgotten for the newest, so it is told again.
    await w.process(reserved(1));
    expect(lines).toHaveLength(1002);
  });

  it('refuses a chain nested deeper than a thousand links', () => {
    let record: Record<string, unknown> = { v: 1, uuid: 'u', job: 'test.welcome', data: {} };

    for (let depth = 0; depth < 1001; depth++) record = { v: 1, uuid: 'u', job: 'test.welcome', data: {}, chain: [record] };
    expect(parseRecord(JSON.stringify(record))).toMatchObject({
      kind: 'invalid',
      reason: expect.stringMatching(/chain is nested deeper than 1000/),
    });
    let shallow: Record<string, unknown> = { v: 1, uuid: 'u', job: 'test.welcome', data: {} };

    for (let depth = 0; depth < 50; depth++) shallow = { v: 1, uuid: 'u', job: 'test.welcome', data: {}, chain: [shallow] };
    expect(parseRecord(JSON.stringify(shallow)).kind).toBe('record');
  });

  it('fails a record instead of crashing when preparing it throws', async () => {
    await using application = await app();
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const runner = { prepare: async () => Promise.reject(new Error('the registry broke')) } as unknown as JobRunner;
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed,
      clock: application.container.make(Clock),
      logger: silent,
    });

    expect(await w.process({ id: 'x', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 })).toBe('failed');
    expect((await failed.all())[0]!.exception).toMatch(/could not be prepared: the registry broke/);
  });

  it('binds an encrypted payload to the record version: under the context of no version it does not decrypt', async () => {
    expect(cipherContext('test.reset-link')).toBe('queue:v1:test.reset-link');
    // Version 1 binds the job's name only, whatever id is given; version 2 binds the job's own id too.
    expect(cipherContext('test.reset-link', 1, 'd0000000-0000-4000-8000-000000000004')).toBe('queue:v1:test.reset-link');
    expect(cipherContext('test.reset-link', 2, 'd0000000-0000-4000-8000-000000000004')).toBe(
      'queue:v2:test.reset-link:d0000000-0000-4000-8000-000000000004',
    );
    expect(() => cipherContext('test.reset-link', 2)).toThrow(/needs the id/);
    await using application = await app();
    const { driver, failed, worker: w } = worker(application);
    const encrypter = application.container.make((await import('@marmeon/encryption')).Encrypter);
    const data = await encrypter.encrypt(JSON.stringify({ email: 'a@b.c', token: 't' }), 'queue:test.reset-link');

    await raw(driver, base(application, { v: 1, job: 'test.reset-link', data, encrypted: true }));
    expect(await w.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ released: 1, failed: 0 });
    expect(await failed.all()).toEqual([]);
    expect(application.seen.entries).toEqual([]);
  });
});

describe('a delay on the sync connection', () => {
  type Line = { level: string; message: string; context: Record<string, unknown> };
  /** A logger that keeps every line with the bindings of its child. */
  function recording(onWarn?: (message: string) => void) {
    const lines: Line[] = [];
    const make = (bindings: Record<string, unknown>): Logger => {
      const write = (level: string) => (message: string, context?: Record<string, unknown>) => {
        if (level === 'warn') onWarn?.(message);
        lines.push({ level, message, context: { ...bindings, ...context } });
      };

      return {
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error'),
        child: (more) => make({ ...bindings, ...more }),
      };
    };

    return { lines, logger: make({}) };
  }

  const warnings = (lines: Line[]) => lines.filter((line) => line.level === 'warn');
  const said = (job: string, seconds: number, label?: string, connection = 'sync') =>
    `The sync queue connection "${connection}" runs ${label === undefined ? job : `${job} (${label})`} at its dispatch, or at the commit inside a transaction, and ignores its delay of ${seconds}s. Queue it on a worker's connection (database or redis) to delay it.`;

  class DelayedEvent {
    static readonly event = 'test.delayed-event';
    static readonly schema = v.object({ note: v.string() });
    readonly #event = true;
    readonly note = 'n';
  }
  class DelayedListener {
    static readonly listener = 'test.delayed-listener';
    static readonly queue = { delay: 45 };
    readonly #seen: Seen;
    constructor(seen: Seen) {
      this.#seen = seen;
    }

    handle(): void {
      this.#seen.queued.push('listener ran');
    }
  }
  class SecondListener {
    static readonly listener = 'test.second-listener';
    static readonly queue = { delay: 10 };
    readonly #seen: Seen;
    constructor(seen: Seen) {
      this.#seen = seen;
    }

    handle(): void {
      this.#seen.queued.push('second ran');
    }
  }
  class DelayRecorder {
    readonly #seen: Seen;
    constructor(seen: Seen) {
      this.#seen = seen;
    }

    handle(event: JobQueued): void {
      this.#seen.queued.push(`queued with ${event.delaySeconds}`);
    }
  }
  /** Dispatches from inside a running job, through a function the test sets. */
  class NestingJob {
    static readonly job = 'test.nesting';
    static readonly schema = v.object({});
    static inner: (() => Promise<unknown>) | undefined;
    async handle(): Promise<void> {
      await NestingJob.inner!();
    }
  }
  const listening = [
    { name: 'test', jobs: allJobs, listeners: [listen(DelayedEvent, DelayedListener), listen(DelayedEvent, SecondListener)] },
  ];

  it('is said once per connection and job: the job runs at once, and the whole line names the connection, the job and the seconds of a duration', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const queue = application.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: { minutes: 5 } });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }]);
    expect(warnings(lines).map((line) => line.message)).toEqual([said('test.welcome', 300)]);
    expect(warnings(lines)[0]!.context).toEqual({ dispatched: 'test.welcome' });
    await queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 30 });
    await queue.dispatch(WelcomeJob, { userId: 3 }, { delay: 1 });
    expect(application.seen.entries).toHaveLength(3);
    expect(warnings(lines)).toHaveLength(1);
    await expect(queue.dispatch(FinalJob, { how: 'fail' }, { delay: 5 })).rejects.toThrow('test.final failed: no way');
    expect(warnings(lines).map((line) => line.message)).toEqual([said('test.welcome', 300), said('test.final', 5)]);
  });

  it('is not said for no delay, a zero delay, the database connection or the fake — and each of those still dispatches', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const queue = application.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 1 });
    await queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 0 });
    await queue.dispatch(WelcomeJob, { userId: 3 }, { delay: { minutes: 0 } });
    expect(application.seen.entries).toHaveLength(3);
    await queue.dispatch(WelcomeJob, { userId: 4 }, { delay: 30, connection: 'database' });
    expect(await queue.size('default', { connection: 'database' })).toBe(1);
    expect(application.seen.entries).toHaveLength(3);
    const fake = new QueueFake(application.container);

    await fake.dispatch(WelcomeJob, { userId: 5 }, { delay: 30 });
    expect(fake.pending()).toHaveLength(1);
    expect(warnings(lines)).toEqual([]);
  });

  it('is said for a named sync connection while the default is a worker connection, and not for the default one', async () => {
    const { lines, logger } = recording();

    await using application = await app({ logger });
    const queue = application.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    expect(warnings(lines)).toEqual([]);
    await queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 30, connection: 'sync' });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 2 } }]);
    expect(warnings(lines).map((line) => line.message)).toEqual([said('test.welcome', 30)]);
  });

  it('is said once for each sync connection of a job', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const container = application.container;
    const connections = container.make(QueueConnections);
    const manager = new QueueManager({
      connection: (name) => (name === 'sync' || name === 'audit' ? { driver: 'sync', queue: 'default' } : connections.find(name)),
      connectionNames: () => ['sync', 'audit'],
      default: 'sync',
      registry: container.make(JobRegistry),
      driver: (name) => connections.driver(name),
      runner: () => connections.runner(),
      cipher: () => connections.cipher(),
      clock: container.make(Clock),
      logger,
    });

    await manager.dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    await manager.dispatch(WelcomeJob, { userId: 2 }, { delay: 30, connection: 'audit' });
    await manager.dispatch(WelcomeJob, { userId: 3 }, { delay: 30, connection: 'audit' });
    expect(application.seen.entries).toHaveLength(3);
    expect(warnings(lines).map((line) => line.message)).toEqual([
      said('test.welcome', 30),
      said('test.welcome', 30, undefined, 'audit'),
    ]);
  });

  it('is said for each job name of a bulk, and for the head of a chain, and the job that fails is the dispatch error', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const queue = application.container.make(Queue);

    await expect(
      queue.bulk(
        [
          [WelcomeJob, { userId: 1 }],
          [WelcomeJob, { userId: 2 }],
          [FinalJob, { how: 'fail' }],
        ],
        { delay: 10 },
      ),
    ).rejects.toThrow('test.final failed: no way');
    expect(application.seen.entries).toHaveLength(2);
    expect(warnings(lines).map((line) => line.context.dispatched)).toEqual(['test.welcome', 'test.final']);
    await queue.chain(
      [
        [FlakyJob, { failUntil: 0 }],
        [WelcomeJob, { userId: 3 }],
      ],
      { delay: 20 },
    );
    expect(application.seen.entries).toHaveLength(4);
    expect(warnings(lines).map((line) => line.context.dispatched)).toEqual(['test.welcome', 'test.final', 'test.flaky']);
  });

  it('is said for a unique job, and its key is never in a line', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger, cache: true });
    const queue = application.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30, unique: 'k-4711' });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }]);
    expect(warnings(lines)).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain('k-4711');
  });

  it('is said for a queued listener, named by event and listener, once for each listener', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger, modules: listening });
    const events = () => application.container.createScope().make(EventDispatcher);

    await events().dispatch(new DelayedEvent());
    expect(application.seen.queued).toEqual(['listener ran', 'second ran']);
    expect(warnings(lines).map((line) => line.message)).toEqual([
      said('marmeon.listener', 45, 'test.delayed-event/test.delayed-listener'),
      said('marmeon.listener', 10, 'test.delayed-event/test.second-listener'),
    ]);
    await events().dispatch(new DelayedEvent());
    expect(application.seen.queued).toHaveLength(4);
    expect(warnings(lines)).toHaveLength(2);
  });

  it('is said inside a transaction although it rolls back, and then a second dispatch is silent; using(trx) shares what was said', async () => {
    class Rollback extends Error {}
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);

    await expect(
      connections.transaction(async (trx) => {
        await queue.using(trx).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
    expect(application.seen.entries).toEqual([]);
    expect(warnings(lines).map((line) => line.message)).toEqual([said('test.welcome', 30)]);
    await queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 30 });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 2 } }]);
    expect(warnings(lines)).toHaveLength(1);
    await connections.transaction(async (trx) => {
      await queue.using(trx).dispatch(WelcomeJob, { userId: 3 }, { delay: 30 });
    });
    expect(application.seen.entries).toHaveLength(2);
    expect(warnings(lines)).toHaveLength(1);
  });

  it('says nothing for a dispatch that is refused: a transaction you began yourself, or one that finished — and the next real dispatch warns', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    const queue = application.container.make(Queue);
    const connections = application.container.make(Connections);

    await expect(
      connections
        .get()
        .transaction()
        .execute((trx) => queue.using(trx).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 })),
    ).rejects.toThrow(/sync queue cannot run a job for a transaction you began yourself/);
    let late!: Promise<unknown>;
    let finished!: () => void;

    await connections.transaction(async () => {
      const gate = new Promise<void>((resolve) => (finished = resolve));

      late = gate.then(() => queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 30 }));
    });
    finished();
    await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
    expect(application.seen.entries).toEqual([]);
    expect(warnings(lines)).toEqual([]);
    await queue.dispatch(WelcomeJob, { userId: 3 }, { delay: 30 });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 3 } }]);
    expect(warnings(lines)).toHaveLength(1);
  });

  it('is said once per app: two apps in one process do not share what was said', async () => {
    const first = recording();
    const second = recording();

    await using one = await app({ env: { QUEUE_DRIVER: 'sync' }, logger: first.logger });
    await using two = await app({ env: { QUEUE_DRIVER: 'sync' }, logger: second.logger });
    await one.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    await two.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    expect(warnings(first.lines)).toHaveLength(1);
    expect(warnings(second.lines)).toHaveLength(1);
    expect(one.seen.entries).toHaveLength(1);
    expect(two.seen.entries).toHaveLength(1);
  });

  it('is said in production too', async () => {
    const { lines, logger } = recording();

    await using application = await app({
      env: {
        QUEUE_DRIVER: 'sync',
        NODE_ENV: 'production',
        APP_KEY: `base64:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`,
      },
      logger,
    });
    await application.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    expect(application.seen.entries).toHaveLength(1);
    expect(warnings(lines)).toHaveLength(1);
  });

  it('still tells JobQueued the delay as asked', async () => {
    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobQueued, DelayRecorder)] }],
    });
    await application.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    expect(application.seen.entries).toHaveLength(1);
    expect(application.seen.queued).toEqual(['queued with 30']);
  });

  it('never holds the payload', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    await application.container.make(Queue).dispatch(WelcomeJob, { userId: 987654321 }, { delay: 30 });
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 987654321 } }]);
    expect(warnings(lines)).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain('987654321');
  });

  it('keeps the job and jobId of the job that dispatches, and adds the job it dispatches as dispatched', async () => {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });

    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      logger: createPinoLogger({ level: 'info', format: 'json' }, { destination: stream }),
      modules: [{ name: 'test', jobs: [...allJobs, NestingJob] }],
    });
    const queue = application.container.make(Queue);

    NestingJob.inner = () => queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    await queue.dispatch(NestingJob, {});
    expect(application.seen.entries).toHaveLength(1);
    const line = lines.find((entry) => String(entry.msg).startsWith('The sync queue connection'));

    expect(line).toMatchObject({ job: 'test.nesting', jobId: expect.any(String), dispatched: 'test.welcome' });
  });

  it('leaves the dispatch as it was when the logger throws, and the job error is still the one the job threw', async () => {
    const broken: Logger = {
      debug() {},
      info() {},
      error() {},
      warn() {
        throw new Error('disk full');
      },
      child: () => broken,
    };

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger: broken });
    const queue = application.container.make(Queue);
    const id = await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });

    expect(typeof id).toBe('string');
    expect(application.seen.entries).toMatchObject([{ payload: { userId: 1 } }]);
    await expect(queue.dispatch(FlakyJob, { failUntil: 2 }, { delay: 30 })).rejects.toThrow(/SMTP said no/);
  });

  it('asks a bulk logger that throws for the first name again for the second', async () => {
    const warned: string[] = [];
    const { logger } = recording((message) => {
      warned.push(message);
      if (message.includes('test.welcome')) throw new Error('disk full');
    });

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger });
    await application.container.make(Queue).bulk(
      [
        [WelcomeJob, { userId: 1 }],
        [FlakyJob, { failUntil: 0 }],
      ],
      { delay: 10 },
    );
    expect(application.seen.entries).toHaveLength(2);
    expect(warned).toEqual([said('test.welcome', 10), said('test.flaky', 10)]);
  });

  it('asks a logger that always throws once for each key, also when it dispatches again from inside', async () => {
    let calls = 0;
    const nested: Promise<unknown>[] = [];
    let queue!: Queue;
    const broken: Logger = {
      debug() {},
      info() {},
      error() {},
      warn() {
        calls += 1;
        // Bounded: a guard that is missing ends this run red, not hanging.
        if (calls < 5) nested.push(queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 30 }));
        throw new Error('disk full');
      },
      child: () => broken,
    };

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger: broken });
    queue = application.container.make(Queue);
    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30 });
    while (nested.length > 0) await nested.shift();
    await queue.dispatch(WelcomeJob, { userId: 3 }, { delay: 30 });
    expect(calls).toBe(1);
    expect(application.seen.entries.map((entry) => (entry.payload as { userId: number }).userId)).toEqual([1, 2, 3]);
  });

  it('never stores the label in a job record, and a label that is no string cannot fail a dispatch', async () => {
    const { lines, logger } = recording();

    await using application = await app({ env: { QUEUE_DRIVER: 'database' }, logger, modules: listening });
    await application.container.createScope().make(EventDispatcher).dispatch(new DelayedEvent());
    const rows = (await sql<{ payload: string }>`select payload from jobs`.execute(application.container.make(Connections).get()))
      .rows;

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(JSON.parse(row.payload))).not.toContain('label');
      expect(row.payload).not.toContain('delayed-listener');
    }

    expect(warnings(lines)).toEqual([]);

    const sync = recording();

    await using other = await app({ env: { QUEUE_DRIVER: 'sync' }, logger: sync.logger });
    const queue = other.container.make(Queue);

    await queue.dispatch(WelcomeJob, { userId: 1 }, { delay: 30, [RECORD_OPTIONS]: { label: 42 } } as never);
    await queue.dispatch(WelcomeJob, { userId: 2 }, { delay: 31, [RECORD_OPTIONS]: { label: { toString: () => 'x' } } } as never);
    expect(other.seen.entries).toHaveLength(2);
    expect(warnings(sync.lines).map((line) => line.message)).toEqual([said('test.welcome', 30)]);
  });
});

describe('a queue log line about a job that is not the running one', () => {
  /** What a line carries in the real logger: the running job's context, then the child's bindings over it. */
  function recorded() {
    const lines: { level: string; message: string; fields: Record<string, unknown> }[] = [];
    const make = (bindings: Record<string, unknown>): Logger => {
      const write = (level: string) => (message: string, context?: Record<string, unknown>) =>
        void lines.push({ level, message, fields: { ...currentLogContext(), ...bindings, ...context } });

      return {
        debug: write('debug'),
        info: write('info'),
        warn: write('warn'),
        error: write('error'),
        child: (more) => make({ ...bindings, ...more }),
      };
    };

    return { lines, logger: make({}) };
  }

  const running = { job: 'test.running', jobId: 'running-id', attempt: 3 };

  class ThrowingListener {
    handle(): void {
      throw new Error('the listener refused');
    }
  }

  const onceKey = `busy-${crypto.randomUUID()}`;
  const onceKeys: string[] = [];

  class OnceSyncJob {
    static readonly job = 'test.once-sync';
    static readonly schema = v.object({});

    async handle(_payload: JobPayload<typeof OnceSyncJob>, job: JobContext): Promise<void> {
      await job.once(onceKeys.at(-1) ?? onceKey, () => {});
    }
  }

  it('names the job of a "Not queued" line as dispatched — job, jobId and attempt stay the running job\'s', async () => {
    const { lines, logger } = recorded();

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, logger, cache: true });
    const key = `k-${crypto.randomUUID()}`;
    const held = application.container.make(Cache).lock(`queue:unique:test.welcome:${key}`, 60);

    expect(await held.get()).toBe(true);
    try {
      await runWithJob(running, () => application.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }, { unique: key }));
    } finally {
      await held.release();
    }

    const line = lines.find((entry) => entry.message.startsWith('Not queued'));

    expect(line?.fields, JSON.stringify(lines)).toMatchObject({ dispatched: 'test.welcome', ...running });
    expect(application.seen.entries).toEqual([]);
  });

  it.each([
    ['JobProcessing', JobProcessing, WelcomeJob, { userId: 1 }, 'test.welcome'],
    ['JobProcessed', JobProcessed, WelcomeJob, { userId: 1 }, 'test.welcome'],
    ['JobFailed', JobFailed, FinalJob, { how: 'fail' }, 'test.final'],
  ] as const)(
    "gives the warning of a failing %s listener of a sync run the dispatched job's id and attempt, not the running job's",
    async (name, event, job, payload, jobName) => {
      const { lines, logger } = recorded();

      await using application = await app({
        env: { QUEUE_DRIVER: 'sync' },
        logger,
        modules: [{ name: 'test', jobs: allJobs, listeners: [listen(event, ThrowingListener)] }],
      });
      await runWithJob(running, () => application.container.make(Queue).dispatch(job, payload as never)).catch(() => {});
      const line = lines.find((entry) => entry.message.startsWith(`A listener of ${name} failed`));

      expect(line, JSON.stringify(lines)).toBeDefined();
      expect(line!.fields).toMatchObject({ job: jobName, attempt: 1 });
      expect(line!.fields.jobId).toMatch(/^[0-9a-f-]{36}$/);
    },
  );

  it('names the job of a failing JobQueued listener as dispatched, with its id', async () => {
    const { lines, logger } = recorded();

    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      logger,
      modules: [{ name: 'test', jobs: allJobs, listeners: [listen(JobQueued, ThrowingListener)] }],
    });
    await runWithJob(running, () => application.container.make(Queue).dispatch(WelcomeJob, { userId: 1 }));
    const line = lines.find((entry) => entry.message.startsWith('A listener of JobQueued failed'));

    expect(line?.fields, JSON.stringify(lines)).toMatchObject({
      dispatched: 'test.welcome',
      dispatchedId: application.seen.entries[0]!.id,
      ...running,
    });
  });

  it('rejects a sync job whose job.once() key is busy without promising a retry the sync connection never gives', async () => {
    await using application = await app({
      env: { QUEUE_DRIVER: 'sync' },
      cache: true,
      modules: [{ name: 'test', jobs: [OnceSyncJob] }],
    });
    const held = application.container.make(Cache).lock(`queue:once-lock:${onceKey}`, 60);

    expect(await held.get()).toBe(true);
    const error = await application.container
      .make(Queue)
      .dispatch(OnceSyncJob, {})
      .catch((thrown: unknown) => thrown)
      .finally(() => held.release());

    expect(error).toBeInstanceOf(JobOnceBusyError);
    expect((error as Error).message).toBe('job.once() found its key running in another attempt.');
    expect((error as Error).message).not.toContain('again');
  });

  /** A real worker on the memory driver with the recording logger; `events` stands for the app's listeners. */
  const workerFor = (application: Application, logger: Logger, events: (event: JobEvent) => Promise<void> = async () => {}) => {
    const clock = application.container.make(Clock);
    const driver = new MemoryQueueDriver({ clock, retryAfterSeconds: 60 });
    const container = application.container;
    const runner = new JobRunner(
      container,
      container.make(JobRegistry),
      async () => container.make((await import('@marmeon/encryption')).Encrypter),
      async () => container.make(Cache),
    );
    const w = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock,
      logger,
      retryAfterSeconds: 60,
      events,
    });

    return { driver, run: () => w.run({ queues: ['default'], stopWhenEmpty: true, maxJobs: 1 }) };
  };

  it("tells the worker's busy job.once release in one line: the key is running elsewhere, and the retry comes from the worker", async () => {
    const { lines, logger } = recorded();

    await using application = await app({ cache: true, logger, modules: [{ name: 'test', jobs: [OnceSyncJob] }] });
    const { driver, run } = workerFor(application, logger);
    const held = application.container.make(Cache).lock(`queue:once-lock:${onceKey}`, 60);

    expect(await held.get()).toBe(true);
    try {
      await push(application, driver, 'test.once-sync', {});
      await run();
    } finally {
      await held.release();
    }

    const line = lines.find((entry) => entry.message.startsWith('Released'));

    expect(line?.message, JSON.stringify(lines)).toBe(
      'Released test.once-sync: job.once() found its key running in another attempt. It runs again in 5s, without using up a try.',
    );
  });

  it('puts nothing of the job.once key into that release line', async () => {
    const { lines, logger } = recorded();

    await using application = await app({ cache: true, logger, modules: [{ name: 'test', jobs: [OnceSyncJob] }] });
    const token = ['s3', 'cr3t', crypto.randomUUID().replaceAll('-', '')].join('') + 'ab';
    const key = `password-reset:${token}`;

    onceKeys.push(key);
    const { driver, run } = workerFor(application, logger);
    const held = application.container.make(Cache).lock(`queue:once-lock:${key}`, 60);

    expect(await held.get()).toBe(true);
    try {
      await push(application, driver, 'test.once-sync', {});
      await run();
    } finally {
      await held.release();
      onceKeys.pop();
    }

    const line = lines.find((entry) => entry.message.startsWith('Released'));

    expect(line, JSON.stringify(lines)).toBeDefined();
    expect(line!.message).toContain('job.once() found its key running in another attempt.');
    expect(JSON.stringify(lines)).not.toContain(token);
  });

  it.each([
    ['JobProcessing', JobProcessing],
    ['JobProcessed', JobProcessed],
  ] as const)(
    "gives the warning of a failing %s listener of a worker the running record's job, jobId and attempt",
    async (name, event) => {
      const { lines, logger } = recorded();

      await using application = await app({ logger });
      const { driver, run } = workerFor(application, logger, async (seen) => {
        if (seen instanceof event) throw new Error('the listener refused');
      });
      const id = await push(application, driver, 'test.welcome', { userId: 1 });

      await run();
      const line = lines.find((entry) => entry.message.startsWith(`A listener of ${name} failed`));

      expect(line?.fields, JSON.stringify(lines)).toMatchObject({ job: 'test.welcome', jobId: id, attempt: 1 });
    },
  );

  it("gives the warning of a failing JobFailed listener of a worker the failed record's job, jobId and attempt", async () => {
    const { lines, logger } = recorded();

    await using application = await app({ logger });
    const { driver, run } = workerFor(application, logger, async (seen) => {
      if (seen instanceof JobFailed) throw new Error('the listener refused');
    });
    const id = await push(application, driver, 'test.final', { how: 'fail' });

    await run();
    const line = lines.find((entry) => entry.message.startsWith('A listener of JobFailed failed'));

    expect(line?.fields, JSON.stringify(lines)).toMatchObject({ job: 'test.final', jobId: id, attempt: 1 });
  });

  it('names the next job of a chain as dispatched when the JobQueued listener of the worker fails — no job, jobId or attempt', async () => {
    const { lines, logger } = recorded();

    await using application = await app({ logger });
    const { driver, run } = workerFor(application, logger, async (seen) => {
      if (seen instanceof JobQueued) throw new Error('the listener refused');
    });
    const next = crypto.randomUUID();

    await push(
      application,
      driver,
      'test.welcome',
      { userId: 1 },
      { chain: [{ v: 1, uuid: next, job: 'test.welcome', data: { userId: 2 }, dispatchedAt: 0 }] },
    );
    await run();
    const line = lines.find((entry) => entry.message.startsWith('A listener of JobQueued failed'));

    expect(line?.fields, JSON.stringify(lines)).toMatchObject({ dispatched: 'test.welcome', dispatchedId: next });
    expect(line!.fields).not.toHaveProperty('job');
    expect(line!.fields).not.toHaveProperty('jobId');
    expect(line!.fields).not.toHaveProperty('attempt');
  });
});

describe('job names that can share a lock', () => {
  const named = (name: string) =>
    class {
      static readonly job = name;
      static readonly schema = v.object({});
      handle() {}
    };

  class Reports extends named('reports') {}
  class ReportsDaily extends named('reports:daily') {}

  it('names the unique lock of `reports:daily` with the key `7` like `reports` with the key `daily:7`', async () => {
    await using application = await app({
      cache: true,
      env: { CACHE_DRIVER: 'memory' },
      modules: [{ name: 'test', jobs: [Reports, ReportsDaily] }],
    });
    expect(await application.container.make(Queue).dispatch(ReportsDaily, {}, { unique: '7' })).toEqual(expect.any(String));
    expect(
      await application.container.make(Cache).lock('queue:unique:reports:daily:7', 60).get(),
      'the lock of reports + daily:7 is held',
    ).toBe(false);
  });

  // Runs `handle` of one withoutOverlapping() inside the held lock of another: the inner attempt is released when they name one lock.
  const blocked = async (
    application: Application,
    outer: { job: string; key: string; shared?: boolean },
    inner: { job: string; key: string; shared?: boolean },
  ) => {
    const cache = application.container.make(Cache);
    const context = (job: string): { context: JobMiddlewareContext; released: unknown[] } => {
      const released: unknown[] = [];

      return {
        released,
        context: {
          payload: {},
          job: { name: job, release: (delay: unknown) => released.push(delay) },
          timeoutSeconds: 60,
          retryAfterSeconds: 90,
          cache: async () => cache,
        } as unknown as JobMiddlewareContext,
      };
    };
    const second = context(inner.job);
    let ran = false;

    await withoutOverlapping(outer.key, { shared: outer.shared }).handle(context(outer.job).context, async () => {
      await withoutOverlapping(inner.key, { shared: inner.shared }).handle(second.context, async () => {
        ran = true;
      });
    });

    return { ran, released: second.released.length };
  };

  it('names one overlap lock for `reports` with the key `daily:7` and `reports:daily` with the key `7`', async () => {
    await using application = await app({ cache: true, env: { CACHE_DRIVER: 'memory' } });
    expect(await blocked(application, { job: 'reports', key: 'daily:7' }, { job: 'reports:daily', key: '7' })).toEqual({
      ran: false,
      released: 1,
    });
    expect(
      await blocked(application, { job: 'reports', key: 'daily:7' }, { job: 'reports:daily', key: '8' }),
      'another key is another lock',
    ).toEqual({ ran: true, released: 0 });
  });

  it('names one lock for the shared key `stats:1` and the key `1` of the job `stats`', async () => {
    await using application = await app({ cache: true, env: { CACHE_DRIVER: 'memory' } });
    expect(await blocked(application, { job: 'other', key: 'stats:1', shared: true }, { job: 'stats', key: '1' })).toEqual({
      ran: false,
      released: 1,
    });
    expect(
      await blocked(application, { job: 'other', key: 'stats:1', shared: true }, { job: 'stats', key: '2' }),
      'another key is another lock',
    ).toEqual({ ran: true, released: 0 });
  });
});

describe('a key that names the lock of another job', () => {
  const named = (name: string) =>
    class {
      static readonly job = name;
      static readonly schema = v.object({});
      handle() {}
    };

  class Reports extends named('reports') {}
  class ReportsDaily extends named('reports:daily') {}
  class Alone extends named('alone') {}
  const refusal = (job = 'reports', other = 'reports:daily', rest = 'daily') =>
    `A key of the job "${job}" that continues past "${rest}:" names the same lock as a key of the job "${other}". Rename one of the jobs so it does not begin with the other's name and a colon, or build the key so it does not start with "${rest}:". See docs/queues.md#unique-jobs.`;
  // `toEqual` and `toThrow` do not see `key` (not enumerable), so the tests assert it with `toHaveProperty`.
  const lockError = (job = 'reports', other = 'reports:daily', rest = 'daily', kind: 'unique' | 'overlap' = 'unique') =>
    new JobKeyLockError(refusal(job, other, rest), job, other, '', kind);
  const modules = [{ name: 'test', jobs: [Reports, ReportsDaily, Alone] }];
  const env = { CACHE_DRIVER: 'memory' };

  it('is refused at dispatch with a QueueError, on a queued and on the sync connection', async () => {
    for (const driver of ['database', 'sync']) {
      await using application = await app({ cache: true, env: { ...env, QUEUE_DRIVER: driver }, modules });
      const queue = application.container.make(Queue);

      await expect(queue.dispatch(Reports, {}, { unique: 'daily:7' }), driver).rejects.toThrow(lockError());
      await expect(queue.dispatch(Reports, {}, { unique: 'daily:7' }), driver).rejects.toHaveProperty('key', 'daily:7');
      await expect(queue.dispatch(Reports, {}, { unique: 'daily:7' }), driver).rejects.toBeInstanceOf(QueueError);
    }
  });

  // A middleware context as the runner builds it: the job context carries the registry; `fail` and `release` are recorded.
  const middlewareContext = (application: Application, job = 'reports') => {
    const failed: unknown[] = [];
    const released: unknown[] = [];
    const jobContext = {
      name: job,
      release: (delay: unknown) => released.push(delay),
      fail: (reason: unknown) => failed.push(reason),
      [JOB_REGISTRY]: application.container.make(JobRegistry),
    };
    const context = {
      payload: {},
      job: jobContext,
      timeoutSeconds: 60,
      retryAfterSeconds: 90,
      cache: async () => application.container.make(Cache),
    } as unknown as JobMiddlewareContext;

    return { context, failed, released };
  };

  it('fails the job of withoutOverlapping() without shared — also through a copy of the context — and is refused by the QueueFake like a real dispatch', async () => {
    await using application = await app({ cache: true, env, modules });
    const { context, failed } = middlewareContext(application);
    let ran = false;

    await withoutOverlapping('daily:7').handle(context, async () => {
      ran = true;
    });
    await withoutOverlapping('daily:7').handle({ ...context }, async () => {
      ran = true;
    });
    expect([ran, failed]).toEqual([
      false,
      [lockError('reports', 'reports:daily', 'daily', 'overlap'), lockError('reports', 'reports:daily', 'daily', 'overlap')],
    ]);
    expect(failed.map((error) => (error as JobKeyLockError).key)).toEqual(['daily:7', 'daily:7']);
    await expect(new QueueFake(application.container).dispatch(Reports, {}, { unique: 'daily:7' })).rejects.toThrow(lockError());
  });

  it('is a JobKeyLockError that names both jobs, and still a QueueError', async () => {
    await using application = await app({ cache: true, env, modules });
    const error = await application.container
      .make(Queue)
      .dispatch(Reports, {}, { unique: 'daily:7' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(JobKeyLockError);
    expect(error).toBeInstanceOf(QueueError);
    expect(error).toMatchObject({ name: 'JobKeyLockError', job: 'reports', other: 'reports:daily' });
  });

  it('records the key and where it came from: `unique` for the dispatch key, `overlap` for the key of withoutOverlapping()', async () => {
    await using application = await app({ cache: true, env, modules });
    const dispatched = await application.container
      .make(Queue)
      .dispatch(Reports, {}, { unique: 'daily:7' })
      .catch((caught: unknown) => caught);

    expect(dispatched).toMatchObject({
      name: 'JobKeyLockError',
      job: 'reports',
      other: 'reports:daily',
      key: 'daily:7',
      kind: 'unique',
    });
    const { context, failed } = middlewareContext(application);

    await withoutOverlapping('daily:8').handle(context, async () => {});
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      name: 'JobKeyLockError',
      job: 'reports',
      other: 'reports:daily',
      key: 'daily:8',
      kind: 'overlap',
    });
  });

  it('refuses a key through a copy of the context whose job context is copied too, and never prints the key', async () => {
    await using application = await app({ cache: true, env, modules });
    const { context, failed } = middlewareContext(application);
    const copy = { ...context, job: { ...context.job, release: () => {} } } as JobMiddlewareContext;
    let ran = false;

    await withoutOverlapping('daily:alice@example.com').handle(copy, async () => {
      ran = true;
    });
    expect(ran, 'the attempt did not run').toBe(false);
    expect(failed).toEqual([lockError('reports', 'reports:daily', 'daily', 'overlap')]);
    const queue = application.container.make(Queue);
    const error = await queue.dispatch(Reports, {}, { unique: 'daily:alice@example.com' }).catch((caught: unknown) => caught);

    expect(error).toEqual(lockError());
    expect((error as Error).message).not.toContain('alice@example.com');
    // The key stays readable on the error but is not an own enumerable property, so a record or a log line never serializes it.
    for (const [place, caught] of [
      ['dispatch', error],
      ['failed job', failed[0]],
    ] as const) {
      expect(caught, place).toHaveProperty('key', 'daily:alice@example.com');
      expect(Object.keys(caught as object), place).not.toContain('key');
      expect(JSON.stringify({ ...(caught as object) }), place).not.toContain('alice@example.com');
      expect(describeError(caught, application.container.make(Redactor)), place).not.toContain('alice@example.com');
    }
  });

  it('still refuses `daily::`, but passes `daily:`, `daily`, `dailyx`, `daily-7` and `dailyxy` as a unique key and as a per-job key', async () => {
    await using application = await app({ cache: true, env, modules });
    const queue = application.container.make(Queue);

    await expect(queue.dispatch(Reports, {}, { unique: 'daily::' })).rejects.toThrow(lockError());
    await expect(queue.dispatch(Reports, {}, { unique: 'daily::' })).rejects.toHaveProperty('key', 'daily::');
    for (const key of ['daily:', 'daily', 'dailyx', 'daily-7', 'dailyxy']) {
      expect(await queue.dispatch(Reports, {}, { unique: key }), `unique ${key}`).toEqual(expect.any(String));
      const { context, failed } = middlewareContext(application);
      let ran = false;

      await withoutOverlapping(key).handle(context, async () => {
        ran = true;
      });
      expect([ran, failed], `per-job ${key}`).toEqual([true, []]);
    }

    const refused = middlewareContext(application);

    await withoutOverlapping('daily::').handle(refused.context, async () => {});
    expect(refused.failed).toEqual([lockError('reports', 'reports:daily', 'daily', 'overlap')]);
    expect(refused.failed[0]).toHaveProperty('key', 'daily::');
  });

  it('fails a job of a running worker whose middleware key names the lock of another job', async () => {
    class Guarded {
      static readonly job = 'guarded';
      static readonly schema = v.object({});
      static readonly tries = 3;
      static readonly middleware = [withoutOverlapping(() => 'inner:alice@example.com')];
      handle() {}
    }
    class GuardedInner extends named('guarded:inner') {}
    await using application = await app({ cache: true, env, modules: [{ name: 'test', jobs: [Guarded, GuardedInner] }] });
    const fake = new QueueFake(application.container);

    await fake.dispatch(Guarded, {});
    expect(await fake.work(), 'the job fails after one attempt, not three').toMatchObject({ failed: 1, released: 0 });
    const failures = JSON.stringify(await fake.failed());

    expect(failures).toContain('names the same lock as a key of the job');
    expect(failures, 'the key is not in the failed job').not.toContain('alice@example.com');
  });

  it('rejects the dispatch on the sync connection when a per-job withoutOverlapping() key names the lock of another job', async () => {
    class Guarded {
      static readonly job = 'guarded';
      static readonly schema = v.object({});
      static readonly middleware = [withoutOverlapping('inner:1')];
      handle() {}
    }
    class GuardedInner extends named('guarded:inner') {}
    await using application = await app({
      cache: true,
      env: { ...env, QUEUE_DRIVER: 'sync' },
      modules: [{ name: 'test', jobs: [Guarded, GuardedInner] }],
    });
    await expect(application.container.make(Queue).dispatch(Guarded, {})).rejects.toThrow(
      lockError('guarded', 'guarded:inner', 'inner', 'overlap'),
    );
    await expect(application.container.make(Queue).dispatch(Guarded, {})).rejects.toHaveProperty('key', 'inner:1');
  });

  it('passes a key that names no lock of another job', async () => {
    await using application = await app({ cache: true, env, modules });
    const queue = application.container.make(Queue);

    expect(await queue.dispatch(Reports, {}, { unique: '7' })).toEqual(expect.any(String));
    expect(await queue.dispatch(ReportsDaily, {}, { unique: '7' }), 'the longer name has no longer sibling').toEqual(
      expect.any(String),
    );
    const shared = middlewareContext(application).context;
    let ran = false;

    await withoutOverlapping('daily:7', { shared: true }).handle(shared, async () => {
      ran = true;
    });
    expect(ran, 'a shared key is no per-job key').toBe(true);
  });

  it('passes a job with no longer sibling and a key that starts like a longer name', async () => {
    await using application = await app({ cache: true, env, modules: [{ name: 'test', jobs: [Reports, Alone] }] });
    expect(await application.container.make(Queue).dispatch(Reports, {}, { unique: 'daily:7' })).toEqual(expect.any(String));
  });
});

describe('a schema that throws', () => {
  const SECRET = 'thrown-text-31';

  function lined(): { lines: string[]; logger: Logger } {
    const lines: string[] = [];
    const push = (message: string) => void lines.push(message);
    const logger: Logger = { ...silent, warn: push, error: push, child: () => logger };

    return { lines, logger };
  }

  /** A value that no check can read: even `instanceof` throws on it. */
  function revoked(): unknown {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();

    return proxy;
  }

  /** A job whose schema passes its first `good` reads and calls `refuse` on the value from then on. */
  function throwing(encrypted: boolean, refuse: (value: string) => never, good: number = 1) {
    let reads = 0;

    class Throwing {
      static readonly job = 'test.throwing';
      static readonly schema = v.pipe(
        v.string(),
        v.transform((value) => (++reads <= good ? value : refuse(value))),
      );

      static readonly encrypted = encrypted;
      handle(): void {}
    }

    return Throwing;
  }

  const run = (application: Application) =>
    application.container
      .make(QueueConnections)
      .worker('database', 10)
      .run({ queues: ['default'], stopWhenEmpty: true });

  it.each([
    { name: 'a string, encrypted', encrypted: true, thrown: SECRET, says: 'threw (an error)' },
    { name: 'null, encrypted', encrypted: true, thrown: null, says: 'threw (an error)' },
    { name: 'a string, plain', encrypted: false, thrown: SECRET, says: SECRET },
    { name: 'null, plain', encrypted: false, thrown: null, says: 'null' },
    { name: 'an object without a text, plain', encrypted: false, thrown: Object.create(null) as unknown, says: 'an error' },
    { name: 'a revoked Proxy, plain', encrypted: false, thrown: revoked(), says: 'an error' },
    { name: 'a revoked Proxy, encrypted', encrypted: true, thrown: revoked(), says: 'threw (an error)' },
  ])('holds a job whose schema throws no error: $name', async (one) => {
    const { lines, logger } = lined();
    const Job = throwing(one.encrypted, () => {
      throw one.thrown;
    });

    await using application = await app({ modules: [{ name: 'test', jobs: [Job] }], logger });

    await application.container.make(Queue).dispatch(Job, 'x');

    expect(await run(application)).toMatchObject({ released: 1, failed: 0 });
    expect(lines.join('\n')).toContain('Holding test.throwing: ');
    expect(lines.join('\n')).toContain(one.says);
    expect(lines.join('\n')).not.toContain('undefined');
    if (one.encrypted) expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('keeps the own properties of what an Encrypter threw at a dispatch out of the failed job that dispatches', async () => {
    class Sealed {
      static readonly job = 'test.sealed';
      static readonly schema = v.object({});
      static readonly encrypted = true;
      handle(): void {}
    }

    class Sends {
      static readonly job = 'test.sends';
      static readonly schema = v.object({});
      static readonly tries = 1;

      async handle(): Promise<void> {
        await application.container.make(Queue).dispatch(Sealed, {});
      }
    }
    const application = await app({ modules: [{ name: 'test', jobs: [Sealed, Sends] }] });

    await using _ = application;
    const spy = vi.spyOn(application.container.make(QueueConnections), 'cipher').mockResolvedValue({
      encrypt: () => Promise.reject(Object.assign(new Error('the key service said no'), { config: { data: SECRET } })),
      decrypt: async (payload: string) => payload,
    });

    onTestFinished(() => spy.mockRestore());
    await application.container.make(Queue).dispatch(Sends, {});

    expect(await run(application)).toMatchObject({ failed: 1 });
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain('The payload of test.sealed could not be encrypted: the key service said no');
    expect(failed!.exception).not.toContain(SECRET);
    expect(failed!.exception).not.toContain('"config"');
  });

  it('keeps a text that an Encrypter threw as a string in the reason of a payload that could not be read', async () => {
    const Job = throwing(true, () => {
      throw new Error('never read');
    });

    await using application = await app({ modules: [{ name: 'test', jobs: [Job] }] });
    const driver = new MemoryQueueDriver({ clock: application.container.make(Clock) });
    const failed = new MemoryFailedJobStore();
    const runner = new JobRunner(application.container, application.container.make(JobRegistry), async () => ({
      encrypt: async (plaintext: string) => plaintext,
      decrypt: () => Promise.reject('the key store is down'),
    }));
    const reading = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed,
      clock: application.container.make(Clock),
      logger: silent,
    });

    await push(application, driver, 'test.throwing', 'AAAA', { encrypted: true });

    expect(await reading.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ failed: 1 });
    expect((await failed.all())[0]!.exception).toContain(
      'The encrypted payload of test.throwing could not be read: the key store is down',
    );
  });

  it('runs an encrypted job with what an async transform in a pipe that is not async gives', async () => {
    const got: unknown[] = [];

    class Later {
      static readonly job = 'test.later';
      static readonly schema = v.pipe(
        v.object({ code: v.string() }),
        v.transform(async (data) => ({ code: `INV-${data.code}` })),
      );

      static readonly encrypted = true;
      handle(payload: unknown): void {
        got.push(payload);
      }
    }
    await using application = await app({ modules: [{ name: 'test', jobs: [Later] }] });

    await application.container.make(Queue).dispatch(Later, { code: '7' });

    expect(await run(application)).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect(got).toStrictEqual([{ code: 'INV-7' }]);
  });

  it.each([
    { name: 'undefined', message: undefined, says: 'undefined' },
    { name: 'an object', message: { code: 1 }, says: '[object Object]' },
  ])('fails after six hours a job whose schema throws an error with a message that is $name', async (one) => {
    const Job = throwing(false, () => {
      throw Object.assign(new Error('x'), { message: one.message });
    });

    await using application = await app({ modules: [{ name: 'test', jobs: [Job] }] });

    await application.container.make(Queue).dispatch(Job, 'x');
    expect(await run(application)).toMatchObject({ released: 1, failed: 0 });
    application.clock.travel({ hours: 7 });

    expect(await run(application)).toMatchObject({ failed: 1 });
    const [failed] = await application.container.make(QueueConnections).failed().all();

    expect(failed!.exception).toContain(`${one.says} No worker could run it within 6 hours.`);
  });

  it.each([
    { name: 'an encrypted job', encrypted: true },
    { name: 'a plain job', encrypted: false },
  ])('shows the text of what toJSON() threw only for a plain job: $name', async ({ encrypted }) => {
    class Unwritable {
      static readonly job = 'test.unwritable';
      static readonly schema = v.any();
      static readonly encrypted = encrypted;
      handle(): void {}
    }
    await using application = await app({ modules: [{ name: 'test', jobs: [Unwritable] }] });
    const error = await application.container
      .make(Queue)
      .dispatch(Unwritable, {
        toJSON(): never {
          throw new Error(SECRET);
        },
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(JobPayloadError);
    expect((error as Error).cause).toBeUndefined();
    if (encrypted) {
      expect((error as Error).message).toContain(
        'The payload of test.unwritable cannot be stored as JSON (a cycle, a BigInt or a throwing toJSON()).',
      );
      expect(inspect(error, { showHidden: true })).not.toContain(SECRET);
    } else {
      expect((error as Error).message).toContain(`cannot be stored as JSON: ${SECRET}`);
    }
  });

  it.each([
    { name: 'a dispatch', send: (queue: Queue, Job: JobClass) => queue.dispatch(Job, SECRET as never) },
    { name: 'a batch', send: (queue: Queue, Job: JobClass) => queue.batch([[Job, SECRET as never]]) },
  ])('throws the class only on the sync connection: $name', async (one) => {
    expect(() => JSON.parse(SECRET)).toThrow(SECRET);
    const Job = throwing(true, (value) => JSON.parse(value) as never);

    await using application = await app({ env: { QUEUE_DRIVER: 'sync' }, modules: [{ name: 'test', jobs: [Job] }] });
    const error = await one.send(application.container.make(Queue), Job).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toContain('The static schema of test.throwing threw (SyntaxError).');
    expect(inspect(error, { showHidden: true })).not.toContain(SECRET);
  });
});
