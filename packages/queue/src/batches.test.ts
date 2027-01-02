/* oxlint-disable unicorn/no-thenable -- `then` names the job a batch queues when it succeeded */
import { AssertionError } from 'node:assert';
import { join } from 'node:path';
import { Clock, createApplication, ErrorReports, listen, Logger, type ServiceProviderClass } from '@marmeon/core';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  composingQueue,
  databaseKinds,
  freshTarget,
  openDriver,
  queueKindsAndMysql,
  silent,
  targetEnv,
  type MysqlTarget,
  type QueueKind,
  type QueueUnderTest,
  type SharedTarget,
} from './__fixtures__/targets.ts';
import { toBatch } from './batches.ts';
import { QueueRetryCommand } from './commands/failed.ts';
import { QueuePruneBatchesCommand } from './commands/prune-batches.ts';
import { QueueConnections } from './connections.ts';
import {
  BatchRefusedError,
  type FailedJob,
  type FailedJobStore,
  type NewBatch,
  type QueueComposition,
  type QueueDriver,
  type QueuedPush,
} from './driver.ts';
import { JobFailed, JobProcessed, JobQueued } from './events.ts';
import { QueueFake, type DispatchedJob } from './fake.ts';
import { fakeJobContext } from './fake-context.ts';
import {
  JobPayloadError,
  JobRegistry,
  Queue,
  QueueError,
  QueueServiceProvider,
  type JobContext,
  type JobPayload,
} from './index.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import type { JobClass } from './job.ts';
import { cipherContext, JobRunner } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Batches: `queue.batch()` queues jobs together with the jobs that follow them, and the worker settles each member with its acknowledgement. The
// worker tests run on every driver that keeps batches; a driver gets its flag here when its store passes the table of drivers/composition.test.ts.

/** Whether a driver offers `composition()` — the flag a driver's step turns on. */
const COMPOSES: Record<QueueKind | 'mysql', boolean> = { memory: true, sqlite: true, pgsql: true, redis: true, mysql: true };
// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`), through the driver of the database queue.
const kinds = queueKindsAndMysql.filter((kind) => COMPOSES[kind]);

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

const calls: string[] = [];
/** The members (by `n`) that throw. */
const failing = new Set<number>();
/** What a continuation or a member saw in `job.batch`, by the label of its call. */
const seen = new Map<string, { id: string | undefined; found: unknown }>();
/** The id each member or continuation ran with, by the label of its call. */
const ranWith = new Map<string, string>();

class MemberJob {
  static readonly job = 'test.member';
  static readonly schema = v.object({ n: v.number() });
  async handle(payload: JobPayload<typeof MemberJob>, job: JobContext): Promise<void> {
    calls.push(`member:${payload.n}`);
    ranWith.set(`member:${payload.n}`, job.id);
    seen.set(`member:${payload.n}`, { id: job.batch?.id, found: await job.batch?.get() });
    if (failing.has(payload.n)) throw new Error(`member ${payload.n} failed`);
  }
}

class ThenJob {
  static readonly job = 'test.then';
  static readonly schema = v.object({ tag: v.string() });
  async handle(payload: JobPayload<typeof ThenJob>, job: JobContext): Promise<void> {
    calls.push(`then:${payload.tag}`);
    ranWith.set(`then:${payload.tag}`, job.id);
    seen.set(`then:${payload.tag}`, { id: job.batch?.id, found: await job.batch?.get() });
  }
}

class CatchJob {
  static readonly job = 'test.catch';
  static readonly schema = v.object({ tag: v.string() });
  handle(payload: JobPayload<typeof CatchJob>, job: JobContext): void {
    calls.push(`catch:${payload.tag}`);
    ranWith.set(`catch:${payload.tag}`, job.id);
  }
}

class FinallyJob {
  static readonly job = 'test.finally';
  static readonly schema = v.object({ tag: v.string() });
  handle(payload: JobPayload<typeof FinallyJob>, job: JobContext): void {
    calls.push(`finally:${payload.tag}`);
    ranWith.set(`finally:${payload.tag}`, job.id);
  }
}

/** A continuation whose payload is kept encrypted. */
class SecretThenJob {
  static readonly job = 'test.secret-then';
  static readonly schema = v.object({ secret: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof SecretThenJob>): void {
    calls.push(`secret-then:${payload.secret}`);
  }
}

class ResultMemberJob {
  static readonly job = 'test.result-member';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ doubled: v.number() });
  handle(payload: JobPayload<typeof ResultMemberJob>): { doubled: number } {
    calls.push(`result-member:${payload.n}`);

    return { doubled: payload.n * 2 };
  }
}

class DiscardingMemberJob {
  static readonly job = 'test.discarding-member';
  static readonly schema = v.object({});
  handle(_payload: unknown, job: JobContext): void {
    calls.push('discarding-member');
    job.discard('nothing to do');
  }
}

class RetryingMemberJob {
  static readonly job = 'test.retrying-member';
  static readonly schema = v.object({});
  static readonly tries = 2;
  static readonly backoff = [0];
  handle(_payload: unknown, job: JobContext): void {
    calls.push(`retrying-member:${job.attempt}`);
    if (job.attempt === 1) throw new Error('first attempt');
  }
}

class OtherQueueMemberJob {
  static readonly job = 'test.other-queue-member';
  static readonly schema = v.object({});
  static readonly queue = 'own';
  handle(): void {
    calls.push('other-queue-member');
  }
}

/** Names a connection other than the default one. */
class ElsewhereJob {
  static readonly job = 'test.elsewhere';
  static readonly schema = v.object({});
  static readonly connection = 'other-x';
  handle(): void {
    calls.push('elsewhere');
  }
}

/** Names the connection of the app's default driver. */
class DefaultNamedJob {
  static readonly job = 'test.default-named';
  static readonly schema = v.object({});
  static readonly connection = 'batch-x';
  handle(): void {
    calls.push('default-named');
  }
}

/** A member whose `failed()` adds to its batch. */
class FailedAddsJob {
  static readonly job = 'test.failed-adds';
  static readonly schema = v.object({});
  handle(): void {
    throw new Error('always fails');
  }

  async failed(_payload: unknown, _error: Error, job: JobContext): Promise<void> {
    await actions.get('failed')?.(job);
  }
}

/** Records every `JobQueued`. */
const queuedEvents: JobQueued[] = [];

class QueuedRecorder {
  handle(event: JobQueued): void {
    queuedEvents.push(event);
  }
}

class FailingThenJob {
  static readonly job = 'test.failing-then';
  static readonly schema = v.object({});
  handle(): void {
    calls.push('failing-then');
    throw new Error('then failed');
  }
}

class FailingCatchJob {
  static readonly job = 'test.failing-catch';
  static readonly schema = v.object({});
  handle(): void {
    calls.push('failing-catch');
    throw new Error('catch failed');
  }
}

class FailingFinallyJob {
  static readonly job = 'test.failing-finally';
  static readonly schema = v.object({});
  handle(): void {
    calls.push('failing-finally');
    throw new Error('finally failed');
  }
}

class NotRegisteredJob {
  static readonly job = 'x'.repeat(256);
  static readonly schema = v.object({});
  handle(): void {}
}

/** What `job.batch.cancelled()` said inside `failed()` of the jobs below. */
const failedAnswers: (boolean | string)[] = [];

/** Fails for good on its first try, after the action of its name; its `failed()` asks whether the batch is cancelled. */
class FailedReadsCancelledJob {
  static readonly job = 'test.failed-reads-cancelled';
  static readonly schema = v.object({ name: v.string() });
  static readonly tries = 1;
  async handle(payload: JobPayload<typeof FailedReadsCancelledJob>, job: JobContext): Promise<void> {
    await actions.get(payload.name)?.(job);
    throw new Error('it fails');
  }

  async failed(_payload: unknown, _error: Error, job: JobContext): Promise<void> {
    failedAnswers.push(await job.batch!.cancelled());
  }
}

/** The events a refused count must still report: `JobProcessed` for a job that ran, `JobFailed` for one that failed for good. */
const processedEvents: string[] = [];
const failedEvents: string[] = [];

class OutcomeRecorder {
  handle(event: JobProcessed | JobFailed): void {
    (event instanceof JobFailed ? failedEvents : processedEvents).push(event.job);
  }
}

/** What each of these does when it fails for good, to see that `failed()` runs once and the entry of the failed jobs carries the real error. */
function failedHook(name: string) {
  return (_payload: unknown, error: Error): void => void calls.push(`failed-hook:${name}:${error.message}`);
}

class ThrowsToTheEndJob {
  static readonly job = 'test.throws-to-the-end';
  static readonly schema = v.object({});
  static readonly tries = 2;
  static readonly backoff = [0];
  handle(): void {
    calls.push('throws-to-the-end');
    throw new Error('it throws every time');
  }

  failed(payload: unknown, error: Error): void {
    failedHook('throws-to-the-end')(payload, error);
  }
}

class FailsItselfJob {
  static readonly job = 'test.fails-itself';
  static readonly schema = v.object({});
  static readonly tries = 3;
  handle(_payload: unknown, job: JobContext): void {
    calls.push('fails-itself');
    job.fail('the job gave up');
  }

  failed(payload: unknown, error: Error): void {
    failedHook('fails-itself')(payload, error);
  }
}

class MaxExceptionsJob {
  static readonly job = 'test.max-exceptions';
  static readonly schema = v.object({});
  static readonly tries = 5;
  static readonly backoff = [0];
  static readonly maxExceptions = 2;
  handle(): void {
    calls.push('max-exceptions');
    throw new Error('it throws again');
  }

  failed(payload: unknown, error: Error): void {
    failedHook('max-exceptions')(payload, error);
  }
}

class BadResultJob {
  static readonly job = 'test.bad-result';
  static readonly schema = v.object({});
  static readonly result = v.object({ ok: v.boolean() });
  static readonly tries = 3;
  handle(): { ok: boolean } {
    calls.push('bad-result');

    // What the schema refuses: the job is typed right, the value is not.
    return { ok: 'not a boolean' } as unknown as { ok: boolean };
  }

  failed(payload: unknown, error: Error): void {
    failedHook('bad-result')(payload, error);
  }
}

/** A member that succeeds and keeps a result, for the count the store refuses after it ran: three tries, and a hook that must not run. */
class CountedJob {
  static readonly job = 'test.counted';
  static readonly schema = v.object({});
  static readonly result = v.object({ ok: v.boolean() });
  static readonly tries = 3;
  handle(): { ok: boolean } {
    calls.push('counted');

    return { ok: true };
  }

  failed(payload: unknown, error: Error): void {
    failedHook('counted')(payload, error);
  }
}

/** A member that may be attempted again, as a job whose claim expired is. */
class ManyTriesJob {
  static readonly job = 'test.many-tries';
  static readonly schema = v.object({ n: v.number() });
  static readonly tries = 3;
  handle(payload: JobPayload<typeof ManyTriesJob>): void {
    calls.push(`many-tries:${payload.n}`);
  }
}

/** What a test makes an `ActionMemberJob` or `ActionThenJob` do, by the name in its payload. */
const actions = new Map<string, (job: JobContext) => unknown>();
/** What an action threw, in order. */
const thrown: unknown[] = [];

/** Runs the action of its name: a member that cancels its batch, or adds to it, while it runs. */
class ActionMemberJob {
  static readonly job = 'test.action-member';
  static readonly schema = v.object({ name: v.string() });
  static readonly tries = 2;
  static readonly backoff = [0];
  async handle(payload: JobPayload<typeof ActionMemberJob>, job: JobContext): Promise<void> {
    calls.push(`action:${payload.name}`);
    await actions.get(payload.name)?.(job);
  }
}

/** The same as a continuation: it follows its batch, so it must not add to it. */
class ActionThenJob {
  static readonly job = 'test.action-then';
  static readonly schema = v.object({ name: v.string() });
  async handle(payload: JobPayload<typeof ActionThenJob>, job: JobContext): Promise<void> {
    calls.push(`action-then:${payload.name}`);
    await actions.get(payload.name)?.(job);
  }
}

const JOBS = [
  FailingCatchJob,
  FailingFinallyJob,
  DefaultNamedJob,
  FailedAddsJob,
  ActionMemberJob,
  ActionThenJob,
  FailingThenJob,
  ManyTriesJob,
  MemberJob,
  ThenJob,
  CatchJob,
  FinallyJob,
  SecretThenJob,
  ResultMemberJob,
  DiscardingMemberJob,
  RetryingMemberJob,
  OtherQueueMemberJob,
  ElsewhereJob,
  ThrowsToTheEndJob,
  FailsItselfJob,
  MaxExceptionsJob,
  BadResultJob,
  CountedJob,
  FailedReadsCancelledJob,
];

interface Line {
  readonly level: 'warn' | 'error' | 'info';
  readonly message: string;
}

function recorder(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  const logger: Logger = {
    ...silent,
    info: (message: string) => void lines.push({ level: 'info', message }),
    warn: (message: string) => void lines.push({ level: 'warn', message }),
    error: (message: string) => void lines.push({ level: 'error', message }),
    child: () => logger,
  };

  return { logger, lines };
}

function provider(driver: QueueDriver, failed: FailedJobStore, others: Record<string, QueueDriver> = {}): ServiceProviderClass {
  const Package = class {
    static queueDrivers = {
      'batch-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }),
      ...Object.fromEntries(
        Object.entries(others).map(([name, other]) => [name, () => ({ driver: other, queue: 'default', retryAfterSeconds: 90 })]),
      ),
    };

    static failedJobDrivers = { 'failed-x': () => failed };
  };

  Object.defineProperty(Package, 'name', { value: 'BatchesPackage' });

  return Package as unknown as ServiceProviderClass;
}

/** An app on the driver of `queue`, the clock of `queue` and a logger that keeps what it is told. */
/** What the error reporters were told, when a test installs the stand-in below: the error and the context with its log line. */
const reported: { error: unknown; context: { log?: { message: string } } }[] = [];
const reporter = {
  report: (error: unknown, context: { log?: { message: string } }) => void reported.push({ error, context }),
  flush: async () => {},
};

async function boot(
  queue: QueueUnderTest,
  options: {
    driver?: QueueDriver;
    others?: Record<string, QueueDriver>;
    database?: boolean;
    env?: Record<string, string>;
    reporter?: boolean;
  } = {},
) {
  const { logger, lines } = recorder();
  const root = tempDir('marmeon-queue-batches-');
  const application = await createApplication(
    {
      root,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        ...(options.database ? [DatabaseServiceProvider] : []),
        QueueServiceProvider,
        provider(options.driver ?? queue.driver, queue.failed, options.others),
      ],
      modules: [
        {
          name: 'test',
          jobs: JOBS,
          listeners: [
            listen(JobQueued, QueuedRecorder),
            listen(JobProcessed, OutcomeRecorder),
            listen(JobFailed, OutcomeRecorder),
          ],
        },
      ],
    },
    {
      env: {
        APP_KEY: KEY,
        NODE_ENV: 'test',
        QUEUE_DRIVER: 'batch-x',
        QUEUE_FAILED_DRIVER: 'failed-x',
        ...(options.database ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: join(root, 'app.sqlite') } : {}),
        ...options.env,
      },
      override: (container) => {
        container.instance(Logger, logger);
        container.instance(Clock, queue.clock);
        if (options.reporter) container.instance(ErrorReports, reporter as never);
      },
    },
  );
  const connections = application.container.make(QueueConnections);

  return {
    application,
    lines,
    queue: application.container.make(Queue),
    connections,
    work: (options: { maxJobs?: number } = {}) =>
      connections.worker('batch-x', 10).run({ queues: ['default'], stopWhenEmpty: true, ...options }),
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

async function storeOf(driver: QueueDriver): Promise<QueueComposition> {
  const store = await driver.composition?.();

  if (store === undefined) throw new Error('This driver keeps no batches.');

  return store;
}

/** The driver of `queue` without `composition`, as a custom driver may be. */
function withoutStore(queue: QueueUnderTest): QueueDriver {
  return {
    push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
    reserve: (queues) => queue.driver.reserve(queues),
    ack: (job, next) => queue.driver.ack(job, next),
    release: (job, delay, options) => queue.driver.release(job, delay, options),
    fail: (job) => queue.driver.fail(job),
    size: (name) => queue.driver.size(name),
    queues: () => queue.driver.queues(),
  };
}

/** Records what the queue hands to the store, and lets it through. */
function watch(store: QueueComposition): { created: { batches: readonly NewBatch[]; jobs: readonly QueuedPush[] }[] } {
  const created: { batches: readonly NewBatch[]; jobs: readonly QueuedPush[] }[] = [];
  const create = store.create.bind(store);

  vi.spyOn(store, 'create').mockImplementation(async (batches, jobs) => {
    created.push({ batches, jobs });

    return create(batches, jobs);
  });

  return { created };
}

const members = (count: number) => Array.from({ length: count }, (_, n) => [MemberJob, { n }] as const);

describe.each(kinds)('batches on the %s queue', (kind) => {
  async function setup(
    options: {
      driver?: (queue: QueueUnderTest) => QueueDriver;
      others?: (queue: QueueUnderTest) => Record<string, QueueDriver>;
      database?: boolean;
      env?: Record<string, string>;
      reporter?: boolean;
    } = {},
  ) {
    calls.length = 0;
    reported.length = 0;
    queuedEvents.length = 0;
    processedEvents.length = 0;
    failedAnswers.length = 0;
    failedEvents.length = 0;
    failing.clear();
    seen.clear();
    ranWith.clear();
    actions.clear();
    thrown.length = 0;
    const queue = await composingQueue(kind);

    queue.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(queue, {
      ...(options.driver ? { driver: options.driver(queue) } : {}),
      ...(options.others ? { others: options.others(queue) } : {}),
      ...(options.database ? { database: true } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.reporter ? { reporter: true } : {}),
    });

    return {
      ...app,
      under: queue,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await queue.close();
      },
    };
  }

  it.runIf(kind === 'mysql')(
    'stops at the first claim when a table of results differs from the migration (D6): the handler runs 0 times and the job stays unclaimed',
    async () => {
      // The worker's driver is new, so its first claim checks the tables; the job was queued through another driver, before the table changed.
      await using ctx = await setup({
        driver: (queue) => openDriver(queue.target as MysqlTarget, queue.connections!, { clock: queue.clock }).driver,
        others: (queue) => ({ 'other-x': queue.driver }),
      });
      await ctx.queue.dispatch(ResultMemberJob, { n: 1 }, { connection: 'other-x' });
      await sql`alter table job_results add column extra int null`.execute(ctx.under.connections!.get());
      await expect(ctx.work()).rejects.toThrow(/^\[marmeon:D6\] The table job_results .*extra/s);
      expect(calls).toEqual([]);
      const { rows } = await sql<{
        claimed: number | string;
      }>`select count(*) as claimed from jobs where reserved_at is not null`.execute(ctx.under.connections!.get());

      expect(Number(rows[0]!.claimed)).toBe(0);
      expect(await ctx.under.driver.size('default')).toBe(1);
    },
  );

  it('runs then and finally once each after three members, and reports the batch as finished', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(
      [
        [MemberJob, { n: 0 }],
        [MemberJob, { n: 1 }],
        [MemberJob, { n: 2 }],
      ],
      { name: 'digest', then: [ThenJob, { tag: 'a' }], finally: [FinallyJob, { tag: 'a' }], catch: [CatchJob, { tag: 'a' }] },
    );

    expect(dispatched).toMatchObject({
      name: 'digest',
      kind: 'batch',
      totalJobs: 3,
      pendingJobs: 3,
      processedJobs: 0,
      failedJobs: 0,
      failedJobIds: [],
      progress: 0,
      allowFailures: false,
      finished: false,
      cancelled: false,
      createdAt: ctx.under.clock.now(),
    });
    expect(dispatched.jobIds).toHaveLength(3);
    expect(await ctx.queue.size('default')).toBe(3);
    expect(await ctx.work()).toMatchObject({ failed: 0 });
    // Members in the order given, then the continuations; catch never.
    expect(calls).toEqual(['member:0', 'member:1', 'member:2', 'then:a', 'finally:a']);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
      id: dispatched.id,
      totalJobs: 3,
      pendingJobs: 0,
      processedJobs: 3,
      failedJobs: 0,
      progress: 100,
      finished: true,
      cancelled: false,
      finishedAt: ctx.under.clock.now(),
    });
    expect(await ctx.queue.size('default')).toBe(0);
  });

  it('cancels the batch at the first failure: catch runs, the members that have not started are skipped, finally runs and then never', async () => {
    await using ctx = await setup();
    failing.add(0);
    const dispatched = await ctx.queue.batch(members(3), {
      then: [ThenJob, { tag: 'a' }],
      catch: [CatchJob, { tag: 'a' }],
      finally: [FinallyJob, { tag: 'a' }],
    });

    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual(['member:0', 'catch:a', 'finally:a']);
    const found = await ctx.queue.findBatch(dispatched.id);

    expect(found).toMatchObject({
      failedJobs: 1,
      failedJobIds: [dispatched.jobIds[0]],
      pendingJobs: 1,
      processedJobs: 2,
      cancelled: true,
      finished: true,
      progress: 66,
    });
    expect(ctx.lines.filter((line) => line.message.startsWith('Skipped test.member'))).toHaveLength(2);
    expect(await ctx.queue.size('default')).toBe(0);
  });

  it('runs every member with allowFailures, lists the failed job, and runs then once a retry of it succeeds', async () => {
    await using ctx = await setup();
    failing.add(1);
    const dispatched = await ctx.queue.batch(members(3), {
      allowFailures: true,
      then: [ThenJob, { tag: 'a' }],
      catch: [CatchJob, { tag: 'a' }],
      finally: [FinallyJob, { tag: 'a' }],
    });

    await ctx.work();
    expect(calls).toEqual(['member:0', 'member:1', 'member:2', 'catch:a', 'finally:a']);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
      pendingJobs: 1,
      failedJobs: 1,
      failedJobIds: [dispatched.jobIds[1]],
      cancelled: false,
      finished: true,
    });
    // `queue:retry` queues the stored record again: the member keeps its place in the batch.
    failing.clear();
    const failed = await ctx.under.failed.find(dispatched.jobIds[1]!);

    expect(failed).toBeDefined();
    await ctx.under.driver.push('default', failed!.payload, 0);
    calls.length = 0;
    await ctx.work();
    expect(calls).toEqual(['member:1', 'then:a']);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
      pendingJobs: 0,
      failedJobs: 0,
      failedJobIds: [],
      progress: 100,
    });
    expect(await ctx.queue.size('default')).toBe(0);
  });

  // Only a failure that is printed asks the app, for its redactor: none here.
  const NO_APP = { definition: {}, container: { has: () => false } } as never;

  const retry = async (connections: QueueConnections, ids: string[], clock: QueueUnderTest['clock']) => {
    const lines: string[] = [];
    const output = {
      success: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
      warn: (line: string) => lines.push(line),
      line: (line = '') => lines.push(line),
    };
    const code = await new QueueRetryCommand(connections, clock, NO_APP).handle({
      root: tempDir('marmeon-queue-batches-'),
      args: ids,
      options: {},
      output,
      spawn: async () => 0,
    } as never);

    return { code, lines };
  };
  const failOnce = async (ctx: Awaited<ReturnType<typeof setup>>) => {
    failing.add(1);
    const dispatched = await ctx.queue.batch(members(3), { allowFailures: true, then: [ThenJob, { tag: 'a' }] });

    await ctx.work();

    return dispatched.jobIds[1]!;
  };

  describe('queue:retry and a batch that is cancelled', () => {
    const refusedLine = (job: string) => [expect.stringContaining(`${job} belongs to the batch`)];
    /** A batch with allowFailures whose second member failed while the third still waits, so that it can be cancelled. */
    const failOpen = async (ctx: Awaited<ReturnType<typeof setup>>) => {
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true, then: [ThenJob, { tag: 'a' }] });

      await ctx.work({ maxJobs: 2 });

      return { id: dispatched.id, job: dispatched.jobIds[1]! };
    };

    it('refuses the failed member of a batch that cancelled itself, and keeps the entry and the batch as they are', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3));

      await ctx.work();
      const job = dispatched.jobIds[1]!;
      const before = await ctx.queue.findBatch(dispatched.id);

      expect(before).toMatchObject({ cancelled: true, failedJobs: 1, failedJobIds: [job] });
      await ctx.under.driver.clear?.('default');
      failing.clear();
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual(refusedLine(job));
      expect(lines[0]).toContain('cancelled');
      expect(lines[0]).toContain('stays failed');
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(dispatched.id)).toEqual(before);
    });

    it('refuses the failed member of a batch with allowFailures that was cancelled afterwards', async () => {
      await using ctx = await setup();
      const { id: batchId, job } = await failOpen(ctx);

      expect(await ctx.queue.cancelBatch(batchId)).toBe(true);
      await ctx.under.driver.clear?.('default');
      failing.clear();
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual(refusedLine(job));
      expect(lines[0]).toContain('cancelled');
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(batchId)).toMatchObject({ cancelled: true, failedJobs: 1, failedJobIds: [job] });
    });

    it('retries the other ids when one belongs to a cancelled batch, and exits 1', async () => {
      await using ctx = await setup();
      const { id: batchId, job: cancelled } = await failOpen(ctx);

      expect(await ctx.queue.cancelBatch(batchId)).toBe(true);
      await ctx.under.driver.clear?.('default');
      failing.add(7);
      await ctx.queue.dispatch(MemberJob, { n: 7 });
      await ctx.work();
      const plain = (await ctx.under.failed.all()).find((entry) => entry.uuid !== cancelled)!;

      failing.clear();
      await ctx.under.driver.clear?.('default');
      const { code, lines } = await retry(ctx.connections, [cancelled, plain.uuid], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(`${cancelled} belongs to the batch ${batchId}, which is cancelled`);
      expect(lines[1]).toContain(plain.uuid);
      expect(await ctx.under.failed.find(cancelled)).toBeDefined();
      expect(await ctx.under.failed.find(plain.uuid)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(1);
    });
  });

  describe('queue:retry and a cancelled batch with a job its store could not count', () => {
    it('retries the entry that was never counted, so that the skip counts it and finally runs, and refuses the one the batch counts as failed', async () => {
      await using ctx = await setup();
      const refusing = { on: true };
      const dispatched = await ctx.queue.batch(members(2), { finally: [FinallyJob, { tag: 'a' }] });
      const [uncounted, counted] = dispatched.jobIds as [string, string];
      const refuse = () => new BatchRefusedError('The stored batch cannot be read.');
      const { ack, fail } = {
        ack: ctx.under.driver.ack.bind(ctx.under.driver),
        fail: ctx.under.driver.fail.bind(ctx.under.driver),
      };

      vi.spyOn(ctx.under.driver, 'ack').mockImplementation(async (job, next, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw refuse();

        return ack(job, next, settlement);
      });
      vi.spyOn(ctx.under.driver, 'fail').mockImplementation(async (job, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw refuse();

        return fail(job, settlement);
      });
      // The first member runs, but its store refuses to count it: an entry that no batch lists.
      await ctx.work({ maxJobs: 1 });
      const entry = await ctx.under.failed.find(uncounted);

      expect(entry?.exception).toContain('refused to count it');
      expect(JSON.parse(entry!.payload)).toMatchObject({ outcome: 'succeeded' });
      refusing.on = false;
      // The second fails without allowFailures: the batch cancels itself and lists it.
      failing.add(1);
      await ctx.work({ maxJobs: 1 });
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        cancelled: true,
        finished: false,
        failedJobIds: [counted],
      });
      failing.clear();
      calls.length = 0;
      const refused = await retry(ctx.connections, [counted], ctx.under.clock);

      expect(refused.code).toBe(1);
      expect(refused.lines).toEqual([
        expect.stringContaining(`${counted} belongs to the batch ${dispatched.id}, which is cancelled`),
      ]);
      expect(await ctx.under.failed.find(counted)).toBeDefined();
      const retried = await retry(ctx.connections, [uncounted], ctx.under.clock);

      expect(retried.code).toBe(0);
      expect(await ctx.under.failed.find(uncounted)).toBeUndefined();
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ finished: true, failedJobIds: [counted] });
    });
  });

  describe('queue:retry and a cancelled batch with a failure its store could not count', () => {
    /** A batch whose first member failed while its store refused to count the failure, then (unless `cancel` is false) cancelled, with its second member skipped. */
    const uncountedFailure = async (
      ctx: Awaited<ReturnType<typeof setup>>,
      options: { readonly cancel?: boolean; readonly catch?: boolean } = {},
    ) => {
      const refusing = { on: true };
      const dispatched = await ctx.queue.batch(members(2), {
        finally: [FinallyJob, { tag: 'a' }],
        ...(options.catch ? { catch: [CatchJob, { tag: 'c' }] } : {}),
      });
      const job = dispatched.jobIds[0]!;
      const fail = ctx.under.driver.fail.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'fail').mockImplementation(async (reserved, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw new BatchRefusedError('The stored batch cannot be read.');

        return fail(reserved, settlement);
      });
      failing.add(0);
      await ctx.work({ maxJobs: 1 });
      refusing.on = false;
      failing.clear();
      if (options.cancel !== false) expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
      await ctx.work();
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        cancelled: options.cancel !== false,
        finished: false,
        pendingJobs: 1,
        failedJobs: 0,
        failedJobIds: [],
      });
      const entry = (await ctx.under.failed.find(job))!;

      expect(entry.exception).toContain('member 0 failed');
      expect(JSON.parse(entry.payload)).toMatchObject({ outcome: 'failed' });
      calls.length = 0;

      return { id: dispatched.id, job, entry };
    };

    it('queues it again and keeps its entry, and the worker counts it as failed without running it, so finally runs', async () => {
      await using ctx = await setup();
      const { id, job, entry } = await uncountedFailure(ctx);
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([
        expect.stringContaining(`its batch ${id} is cancelled, so a worker counts it as failed without running it`),
      ]);
      expect(await ctx.under.failed.find(job)).toEqual(entry);
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: true, failedJobs: 1, failedJobIds: [job] });
      expect((await ctx.under.failed.find(job))?.exception).toBe(entry.exception);
    });

    it('runs catch late, when the worker counts the failure for the first time, as the store would have when it failed', async () => {
      await using ctx = await setup();
      const { id, job } = await uncountedFailure(ctx, { catch: true });

      expect(calls).toEqual([]);
      expect((await retry(ctx.connections, [job], ctx.under.clock)).code).toBe(0);
      await ctx.work();
      expect(calls).toEqual(['catch:c', 'finally:a']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: true, failedJobIds: [job] });
    });

    it('removes the entry when the batch is cancelled between the check and the push, and the worker that counts the job as failed writes it anew', async () => {
      await using ctx = await setup();
      const { id, job } = await uncountedFailure(ctx, { cancel: false });
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        expect(await ctx.queue.cancelBatch(id)).toBe(true);

        return push(...args);
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([expect.stringMatching(/^Queued test\.member .* again on batch-x\/default$/)]);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: true, failedJobs: 1, failedJobIds: [job] });
      expect((await ctx.under.failed.find(job))?.exception).toContain(
        `queue:retry queued it again while its batch ${id} was cancelled`,
      );
    });

    it('removes the entry of a failure that ran and succeeded before the batch was cancelled behind the push', async () => {
      await using ctx = await setup();
      const refusing = { on: true };
      const dispatched = await ctx.queue.batch(members(2));
      const job = dispatched.jobIds[0]!;
      const fail = ctx.under.driver.fail.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'fail').mockImplementation(async (reserved, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw new BatchRefusedError('The stored batch cannot be read.');

        return fail(reserved, settlement);
      });
      failing.add(0);
      await ctx.work({ maxJobs: 1 });
      refusing.on = false;
      failing.clear();
      // The second member stays open, so that the batch can still be cancelled after the retry ran.
      await ctx.under.driver.clear?.('default');
      calls.length = 0;
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      // A fast worker runs the retry between the push and the second read, and the batch is cancelled after that.
      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        const pushed = await push(...args);

        await ctx.work();
        expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);

        return pushed;
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([expect.stringMatching(/^Queued test\.member .* again on batch-x\/default$/)]);
      expect(calls).toEqual(['member:0']);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        cancelled: true,
        pendingJobs: 1,
        failedJobs: 0,
        failedJobIds: [],
      });
    });

    it('leaves the job unacknowledged and the batch as it was when its entry cannot be written', async () => {
      await using ctx = await setup();
      const { id, job } = await uncountedFailure(ctx);

      expect((await retry(ctx.connections, [job], ctx.under.clock)).code).toBe(0);
      vi.spyOn(ctx.under.failed, 'record').mockRejectedValueOnce(new Error('the failed jobs are down'));
      // `fail` is spied on already by the setup: only the calls from here on count.
      const ack = vi.spyOn(ctx.under.driver, 'ack');
      const fail = vi.spyOn(ctx.under.driver, 'fail');

      ack.mockClear();
      fail.mockClear();

      await expect(ctx.work()).rejects.toThrow('the failed jobs are down');
      expect(ack).not.toHaveBeenCalled();
      expect(fail).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: false, pendingJobs: 1, failedJobs: 0, failedJobIds: [] });
    });

    it('keeps the entry whose outcome this release does not know, and the worker counts it as failed', async () => {
      await using ctx = await setup();
      const { id, job, entry } = await uncountedFailure(ctx);
      const later = { ...entry, payload: JSON.stringify({ ...JSON.parse(entry.payload), outcome: 'later' }) };

      await ctx.under.failed.record(later);
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([expect.stringContaining(`its batch ${id} is cancelled`)]);
      expect(await ctx.under.failed.find(job)).toEqual(later);
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: true, failedJobs: 1, failedJobIds: [job] });
      expect((await ctx.under.failed.find(job))?.exception).toBe(entry.exception);
    });

    it('takes the entry of a release before, which says nothing of how the job ended, and the worker skips the job', async () => {
      await using ctx = await setup();
      const { id, job, entry } = await uncountedFailure(ctx);
      const { outcome: _outcome, ...before } = JSON.parse(entry.payload) as Record<string, unknown>;

      await ctx.under.failed.record({ ...entry, payload: JSON.stringify(before) });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([expect.stringMatching(/^Queued test\.member .* again on batch-x\/default$/)]);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ finished: true, failedJobs: 0, failedJobIds: [] });
    });
  });

  describe('queue:retry and a batch that is cancelled while the job is queued again', () => {
    it('keeps the entry of a failure the batch counts, exits 1, and the worker counts it as failed without running it', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true });

      await ctx.work({ maxJobs: 2 });
      failing.clear();
      const job = dispatched.jobIds[1]!;
      const entry = (await ctx.under.failed.find(job))!;
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      // The cancel lands after the check of `queue:retry` and before its push.
      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);

        return push(...args);
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([
        expect.stringContaining(
          `${job} was queued again on batch-x/default, but its entry stays in queue:failed: meanwhile it belongs to the batch ${dispatched.id}, which is cancelled`,
        ),
      ]);
      expect(await ctx.under.failed.find(job)).toEqual(entry);
      calls.length = 0;
      await ctx.work();
      expect(calls).toEqual([]);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true, failedJobs: 1, failedJobIds: [job] });
      expect((await ctx.under.failed.find(job))?.exception).toBe(entry.exception);
    });

    it('says that a newer failure stays, and exits 0, when the job failed again and cancelled its batch before the second read', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true });

      await ctx.work({ maxJobs: 2 });
      const job = dispatched.jobIds[1]!;
      const entry = (await ctx.under.failed.find(job))!;
      const newer = { ...entry, exception: 'Error: member 1 failed again', failedAt: entry.failedAt + 1 };
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      // What a fast worker does between the push and the second read: it runs the job, records the new failure, and the batch is cancelled.
      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        const pushed = await push(...args);

        await ctx.under.failed.record(newer);
        expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);

        return pushed;
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([
        expect.stringMatching(/^Queued test\.member .* again on batch-x\/default$/),
        `A newer failure of ${job} was recorded meanwhile and stays in queue:failed.`,
      ]);
      expect(await ctx.under.failed.find(job)).toEqual(newer);
    });

    it('says that the entry was removed meanwhile, and exits 1, when it is gone by the second read', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true });

      await ctx.work({ maxJobs: 2 });
      failing.clear();
      const job = dispatched.jobIds[1]!;
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
        await ctx.under.failed.forget(job);

        return push(...args);
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([
        expect.stringContaining(
          `${job} was queued again on batch-x/default, and its entry was removed meanwhile: it belongs to the batch ${dispatched.id}, which is cancelled`,
        ),
      ]);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
    });

    it('keeps the entry when the batch cannot be read after the push', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const store = await storeOf(ctx.under.driver);
      const find = store.find.bind(store);
      const push = ctx.under.driver.push.bind(ctx.under.driver);
      let pushed = false;

      vi.spyOn(ctx.under.driver, 'push').mockImplementationOnce(async (...args) => {
        pushed = true;

        return push(...args);
      });
      vi.spyOn(store, 'find').mockImplementation(async (id) => {
        if (pushed) throw new BatchRefusedError('The stored batch cannot be read.');

        return find(id);
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([
        expect.stringContaining(
          `${job} was queued again on batch-x/default, but its entry stays in queue:failed: meanwhile it belongs to the batch`,
        ),
      ]);
      expect(lines[0]).toContain('could not be read (The stored batch cannot be read.)');
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(1);
    });
  });

  describe('queue:retry and a store that lists fewer failed ids than it counts', () => {
    it('refuses a failed member of a cancelled batch, because it cannot tell whether the batch counts the job, and keeps the entry', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3));

      await ctx.work();
      const job = dispatched.jobIds[1]!;
      const store = await storeOf(ctx.under.driver);
      const find = store.find.bind(store);

      vi.spyOn(store, 'find').mockImplementation(async (id) => {
        const found = await find(id);

        return found === undefined ? undefined : { ...found, failedJobIds: [] };
      });
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true, failedJobs: 1 });
      await ctx.under.driver.clear?.('default');
      failing.clear();
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([
        expect.stringContaining(
          `${job} belongs to the batch ${dispatched.id}, which is cancelled and does not list all its failed jobs`,
        ),
      ]);
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });
  });

  describe('queue:prune-batches and a batch with a failed job', () => {
    const prune = async (ctx: Awaited<ReturnType<typeof setup>>) => {
      const lines: string[] = [];
      const output = {
        success: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
        warn: (line: string) => lines.push(line),
        line: (line = '') => lines.push(line),
      };
      const code = await new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-batches-'),
        args: [],
        options: { connection: 'batch-x' },
        output,
        spawn: async () => 0,
      } as never);

      return { code, lines };
    };

    it("keeps it past --hours, so a queue:retry within the failed jobs' window still finds the batch and then runs", async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), {
        allowFailures: true,
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      await ctx.work();
      ctx.under.clock.travel(25 * 3600);
      expect((await prune(ctx)).code).toBe(0);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 1, failedJobs: 1, finished: true });
      // What `queue:retry` does: the stored record goes back on the queue and the failed entry goes.
      failing.clear();
      const failed = (await ctx.under.failed.find(dispatched.jobIds[1]!))!;

      await ctx.under.driver.push('default', failed.payload, 0);
      await ctx.under.failed.forget(failed.uuid);
      calls.length = 0;
      await ctx.work();
      expect(calls).toEqual(['member:1', 'then:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
    });

    it('refuses queue:retry for a job whose batch the prune removed after a renewed failure kept its entry, and keeps the entry', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const hour = 3600;

      ctx.under.clock.travel(100 * hour);
      expect((await retry(ctx.connections, [job], ctx.under.clock)).code).toBe(0);
      await ctx.work();
      expect(await ctx.under.failed.find(job)).toBeDefined();
      ctx.under.clock.travel(69 * hour);
      expect(await ctx.under.failed.prune(ctx.under.clock.now() - 168 * hour * 1000)).toBe(0);
      expect((await prune(ctx)).code).toBe(0);
      expect(
        await ctx.queue.findBatch(
          (await ctx.under.failed.find(job).then((found) => JSON.parse(found!.payload) as { batch: { id: string } })).batch.id,
        ),
      ).toBeUndefined();
      calls.length = 0;
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([expect.stringContaining(`${job} belongs to the batch`)]);
      expect(lines[0]).toContain('is gone');
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('retries the other ids when one belongs to a batch that is gone, and exits 1', async () => {
      await using ctx = await setup();
      const gone = await failOnce(ctx);

      failing.add(7);
      await ctx.queue.dispatch(MemberJob, { n: 7 });
      await ctx.work();
      const plain = (await ctx.under.failed.all()).find((entry) => entry.uuid !== gone)!;

      ctx.under.clock.travel(200 * 3600);
      await prune(ctx);
      for (const ids of [[gone, plain.uuid], ['all']]) {
        const { code, lines } = await retry(ctx.connections, ids, ctx.under.clock);

        expect(code).toBe(1);
        expect(lines.some((line) => line.includes(`${gone} belongs to the batch`))).toBe(true);
        expect(await ctx.under.failed.find(gone)).toBeDefined();
        expect(await ctx.under.failed.find(plain.uuid)).toBeUndefined();
        expect(await ctx.queue.size('default')).toBe(1);
        await ctx.under.driver.clear?.('default');
        await ctx.under.failed.record(plain);
      }
    });

    it('refuses a job of a batch when the connection keeps no batches, or its batch cannot be read, and keeps the entry', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const pushed: string[] = [];
      const cases = [
        [undefined, 'keeps no batches'],
        [async () => undefined, 'keeps no batches'],
        [async () => ({ find: async () => Promise.reject(new QueueError('unreadable')) }), 'could not be read (unreadable)'],
        [async () => ({ find: async () => Promise.reject(new Error('down')) }), 'could not be read (down)'],
      ] as const;

      for (const [composition, line] of cases) {
        const stub = { push: async (_queue: string, payload: string) => void pushed.push(payload), composition };
        const connections = {
          default: 'batch-x',
          find: () => ({ driver: 'custom' }),
          names: () => ['batch-x'],
          options: () => ({ driver: 'custom', queue: 'default' }),
          driver: () => stub,
          failed: () => ctx.under.failed,
        } as unknown as QueueConnections;
        const { code, lines } = await retry(connections, [job], ctx.under.clock);

        expect(code).toBe(1);
        expect(lines).toEqual([expect.stringContaining(line)]);
        expect(lines[0]).toContain('stays failed');
        expect(await ctx.under.failed.find(job)).toBeDefined();
      }

      expect(pushed).toEqual([]);
    });

    it('refuses a record whose batch field does not read as a batch id', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const entry = (await ctx.under.failed.find(job))!;
      const broken = { ...JSON.parse(entry.payload), v: 99, batch: { id: 'x', member: job } };

      await ctx.under.failed.record({ ...entry, payload: JSON.stringify(broken) });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(1);
      expect(lines).toEqual([expect.stringContaining('does not read as a batch id')]);
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('guards a record of a newer release by its plain batch field: retried while the batch is stored, refused once it is gone', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const entry = (await ctx.under.failed.find(job))!;
      const original = JSON.parse(entry.payload) as { batch: { id: string } };

      await ctx.under.failed.record({ ...entry, payload: JSON.stringify({ ...original, v: 99 }) });
      const retried = await retry(ctx.connections, [job], ctx.under.clock);

      expect(retried.code).toBe(0);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(1);
      await ctx.under.driver.clear?.('default');
      await ctx.under.failed.record({ ...entry, payload: JSON.stringify({ ...original, v: 99 }) });
      ctx.under.clock.travel(200 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(original.batch.id)).toBeUndefined();
      const refused = await retry(ctx.connections, [job], ctx.under.clock);

      expect(refused.code).toBe(1);
      expect(refused.lines).toEqual([expect.stringContaining('is gone')]);
      expect(await ctx.under.failed.find(job)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('retries a record of a newer release that names neither a batch nor a flow', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const entry = (await ctx.under.failed.find(job))!;
      const { batch: _batch, ...plain } = JSON.parse(entry.payload) as Record<string, unknown>;

      await ctx.under.failed.record({ ...entry, payload: JSON.stringify({ ...plain, v: 99 }) });
      const { code } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(1);
    });

    it('retries a job of a batch that is still stored, and then runs', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);

      ctx.under.clock.travel(25 * 3600);
      await prune(ctx);
      failing.clear();
      calls.length = 0;
      expect((await retry(ctx.connections, [job], ctx.under.clock)).code).toBe(0);
      await ctx.work();
      expect(calls).toEqual(['member:1', 'then:a']);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
    });

    it('removes it once --failed-hours (168 by default) has passed', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true, then: [ThenJob, { tag: 'a' }] });

      await ctx.work();
      ctx.under.clock.travel(167 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(dispatched.id)).toBeDefined();
      ctx.under.clock.travel(2 * 3600);
      expect((await prune(ctx)).lines).toEqual([expect.stringMatching(/^Pruned 1 batch /)]);
      expect(await ctx.queue.findBatch(dispatched.id)).toBeUndefined();
    });
  });

  it('shows a continuation and a member the batch they belong to, and any other job none', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(1), { then: [ThenJob, { tag: 'a' }] });

    await ctx.work();
    expect(seen.get('member:0')).toMatchObject({ id: dispatched.id, found: { id: dispatched.id, pendingJobs: 1 } });
    expect(seen.get('then:a')).toMatchObject({ id: dispatched.id, found: { id: dispatched.id, finished: true } });
    expect(fakeJobContext().batch).toBeUndefined();
  });

  it('writes the members as version 2 records with their own id, and the continuations as version 2 records that follow the batch, without availableAt', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));
    const dispatched = await ctx.queue.batch(
      [
        [ResultMemberJob, { n: 2 }],
        [MemberJob, { n: 1 }],
      ],
      {
        delay: 30,
        priority: 3,
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'b' }],
        finally: [FinallyJob, { tag: 'c' }],
      },
    );

    expect(created).toHaveLength(1);
    const { batches, jobs } = created[0]!;

    expect(jobs).toHaveLength(2);
    expect(batches).toHaveLength(1);
    const batch = batches[0]!;

    expect(batch).toMatchObject({ id: dispatched.id, kind: 'batch', total: 2, allowFailures: false });
    for (const [index, push] of jobs.entries()) {
      const record = JSON.parse(push.payload) as Record<string, unknown>;

      // A job with `static result` is a member like any other: the result is written with its settlement.
      expect(record).toMatchObject({
        v: 2,
        uuid: dispatched.jobIds[index],
        batch: { id: dispatched.id, member: dispatched.jobIds[index] },
        priority: 3,
        availableAt: ctx.under.clock.now() + 30_000,
      });
      expect(record).not.toHaveProperty('follows');
      expect(push).toMatchObject({ queue: 'default', delaySeconds: 30, priority: 3 });
    }

    // Whatever a store keeps for the continuations is a record object, version 2, that follows the batch and has no `availableAt` of its own (the store sets it when it queues them).
    for (const name of ['then', 'catch', 'finally'] as const) {
      const push = batch[name]!;
      const record = JSON.parse(push.payload) as unknown;

      expect(record).toEqual(expect.objectContaining({ v: 2, follows: dispatched.id, job: `test.${name}` }));
      expect(record).not.toHaveProperty('availableAt');
      expect(record).not.toHaveProperty('batch');
      // The shape a store may insist on (the Redis driver writes `availableAt` in front of the first field): a JSON object with fields, as text.
      expect(typeof push.payload).toBe('string');
      expect(push.payload.startsWith('{"')).toBe(true);
      expect(Object.keys(record as object).length).toBeGreaterThan(1);
      expect(push).toMatchObject({ queue: 'default', priority: 3 });
    }
  });

  it('keeps the payload of a continuation encrypted for a class with static encrypted, bound to version 2', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));

    await ctx.queue.batch(members(1), { then: [SecretThenJob, { secret: 'hunter2' }] });
    const stored = created[0]!.batches[0]!.then!.payload;

    expect(stored).not.toContain('hunter2');
    const record = JSON.parse(stored) as { v: number; encrypted: boolean; data: string };

    expect(record).toMatchObject({ v: 2, encrypted: true });
    const cipher = await ctx.connections.cipher();
    const { uuid } = JSON.parse(stored) as { uuid: string };

    expect(JSON.parse(await cipher.decrypt(record.data, cipherContext('test.secret-then', 2, uuid)))).toEqual({
      secret: 'hunter2',
    });
    await expect(cipher.decrypt(record.data, cipherContext('test.secret-then', 1))).rejects.toThrow();
    await expect(cipher.decrypt(record.data, 'queue:v2:test.secret-then')).rejects.toThrow();
    await ctx.work();
    expect(calls).toContain('secret-then:hunter2');
  });

  it('counts a member with a result once, and keeps the result', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ResultMemberJob, { n: 21 }]], { then: [ThenJob, { tag: 'a' }] });

    await ctx.work();
    expect(await ctx.queue.result(ResultMemberJob, dispatched.jobIds[0]!)).toEqual({ doubled: 42 });
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 0, finished: true });
    expect(calls).toEqual(['result-member:21', 'then:a']);
  });

  it('counts a member that discards itself as ended, and a member that retries only when it ends', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(
      [
        [DiscardingMemberJob, {}],
        [RetryingMemberJob, {}],
      ],
      { then: [ThenJob, { tag: 'a' }] },
    );

    await ctx.work();
    expect(calls).toEqual(['discarding-member', 'retrying-member:1', 'retrying-member:2', 'then:a']);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, finished: true });
  });

  it('drops a member whose batch is gone without running it, with one warning for the batch', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] });
    const store = await storeOf(ctx.under.driver);

    expect(await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 })).toMatchObject({
      batches: 1,
    });
    expect(await ctx.queue.findBatch(dispatched.id)).toBeUndefined();
    expect(await ctx.work()).toMatchObject({ failed: 0, processed: 2 });
    expect(calls).toEqual([]);
    expect(await ctx.queue.size('default')).toBe(0);
    expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes(`The batch ${dispatched.id}`))).toHaveLength(
      1,
    );
  });

  it('removes the members that still wait when a cancelled batch is pruned: only the failed one ever ran', async () => {
    await using ctx = await setup();
    failing.add(99);
    const dispatched = await ctx.queue.batch(
      [
        [MemberJob, { n: 99 }],
        [MemberJob, { n: 1 }],
        [MemberJob, { n: 2 }],
      ],
      { then: [ThenJob, { tag: 'a' }] },
    );

    expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 1 });
    const store = await storeOf(ctx.under.driver);

    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true });
    expect(await store.prune({ now: ctx.under.clock.now(), cancelledBefore: ctx.under.clock.now() + 1 })).toMatchObject({
      batches: 1,
    });
    await ctx.work();
    expect(calls).toEqual(['member:99']);
    expect(await ctx.queue.size('default')).toBe(0);
  });

  it('counts a job once when its claim expired: a late acknowledgement settles nothing', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ManyTriesJob, { n: 0 }]], {
      then: [ThenJob, { tag: 'a' }],
      finally: [FinallyJob, { tag: 'a' }],
    });
    const stale = (await ctx.under.driver.reserve(['default']))!;

    ctx.under.clock.travel({ seconds: 91 });
    await ctx.work();
    expect(calls).toEqual(['many-tries:0', 'then:a', 'finally:a']);
    // The first worker comes back with its claim: another one has acknowledged the job.
    const worker = ctx.connections.worker('batch-x', 10);

    expect(await worker.process(stale)).toBe('processed');
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
      totalJobs: 1,
      pendingJobs: 0,
      processedJobs: 1,
      failedJobs: 0,
    });
    expect(await ctx.queue.size('default')).toBe(0);
    expect(calls.filter((call) => call.startsWith('then') || call.startsWith('finally'))).toEqual(['then:a', 'finally:a']);
    // And a failure of the stale claim counts no more than its success did.
    expect(
      await ctx.under.driver.fail(stale, {
        batch: { id: dispatched.id, member: dispatched.jobIds[0]!, outcome: 'failed', job: dispatched.jobIds[0]! },
      }),
    ).toBe(false);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
  });

  it('puts a member of a batch in a format it does not read back, and after the hold ends it without counting and without rejecting', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(1), { then: [ThenJob, { tag: 'a' }] });

    await ctx.under.markBatchFormat(dispatched.id, 2);
    const before = await ctx.under.rawBatch(dispatched.id);

    expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(await ctx.under.rawBatch(dispatched.id)).toBe(before);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 1, reserved: 0 });
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.startsWith('Holding test.member'))).toBe(true);
    // Six hours on, the hold ends: the job fails, and the store that refuses to count it neither keeps it claimed nor is touched.
    ctx.under.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual([]);
    expect(await ctx.under.failed.all()).toHaveLength(1);
    expect(await ctx.queue.size('default')).toBe(0);
    expect(await ctx.under.rawBatch(dispatched.id)).toBe(before);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.includes('refused to count'))).toBe(true);
  });

  it('keeps the claim of a member when the store fails with something that is no QueueError, and runs it once the store answers', async () => {
    await using ctx = await setup();
    await ctx.queue.batch([[ManyTriesJob, { n: 0 }]]);
    const store = await storeOf(ctx.under.driver);
    const state = vi.spyOn(store, 'state').mockRejectedValueOnce(new Error('the database is down'));

    await expect(ctx.work()).rejects.toThrow('the database is down');
    expect(calls).toEqual([]);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
    state.mockRestore();
    ctx.under.clock.travel({ seconds: 91 });
    await ctx.work();
    expect(calls).toEqual(['many-tries:0']);
  });

  it('fails a member whose record names another job as its member, unsettled', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const batch = crypto.randomUUID();
    const victim = crypto.randomUUID();
    const record = {
      v: 2,
      uuid: crypto.randomUUID(),
      job: 'test.member',
      data: { n: 9 },
      tries: 1,
      backoff: [],
      dispatchedAt: ctx.under.clock.now(),
      availableAt: ctx.under.clock.now(),
      batch: { id: batch, member: victim },
    };

    await store.create(
      [{ id: batch, kind: 'batch', total: 1, allowFailures: false }],
      [{ queue: 'default', payload: JSON.stringify(record), delaySeconds: 0 }],
    );
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual([]);
    expect(await store.find(batch)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
    expect(await ctx.under.failed.all()).toHaveLength(1);
  });

  it('holds a member, naming the connection, while its connection keeps no batches, and fails it uncounted after the hold', async () => {
    await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
    // The same memory queue, through a driver that keeps no store: a deploy may be in between, so the member waits.
    const writer = await boot(ctx.under);

    await using _writer = writer;
    const dispatched = await writer.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] });

    expect(await ctx.work()).toMatchObject({ released: 2, failed: 0 });
    expect(calls).toEqual([]);
    expect(
      ctx.lines.some(
        (line) =>
          line.level === 'warn' &&
          line.message.startsWith('Holding test.member') &&
          line.message.includes('the batch-x queue connection keeps no batches'),
      ),
    ).toBe(true);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 2, reserved: 0 });
    ctx.under.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 2 });
    expect(await ctx.under.failed.all()).toHaveLength(2);
    expect(await ctx.under.driver.size('default')).toBe(0);
    expect(await ctx.queue.findBatch(dispatched.id).catch((error: unknown) => error)).toBeInstanceOf(QueueError);
    expect(await (await storeOf(ctx.under.driver)).find(dispatched.id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
  });

  it('acknowledges a member again without its count when the store says the settlement can never be written (a QueueError), and warns once', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(1), { then: [ThenJob, { tag: 'a' }] });
    const ack = vi.spyOn(ctx.under.driver, 'ack').mockRejectedValueOnce(new QueueError('The stored batch cannot be read.'));

    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(ack.mock.calls[0]![2]).toMatchObject({ batch: { id: dispatched.id, outcome: 'succeeded' } });
    expect(ack.mock.calls[1]![2]).toBeUndefined();
    expect(await ctx.queue.size('default')).toBe(0);
    expect(ctx.lines.filter((line) => line.message.includes('refused to count'))).toHaveLength(1);
    // Never writable is no refusal a newer release could answer: no entry of the failed jobs, the job is simply acknowledged.
    expect(await ctx.under.failed.all()).toEqual([]);
  });

  describe('queue:retry and a failure that a worker records between its push and its removal', () => {
    /** After the real push, records a new entry for the same job, as a worker that claimed the pushed record and failed it for good would. */
    function failsAfterPush(ctx: Awaited<ReturnType<typeof setup>>, read: FailedJob): void {
      const newer: FailedJob = { ...read, failedAt: read.failedAt + 1000, exception: 'Error: failed again' };
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementation(async (queue, payload, delay, options) => {
        const id = await push(queue, payload, delay, options);

        await ctx.under.failed.record({ ...newer, payload });

        return id;
      });
    }

    it('removes the entry of a job it queued again', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect([code, lines]).toEqual([0, [expect.stringContaining(`Queued test.member (${job}) again`)]]);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
    });

    it('keeps a failure that was recorded after the push, says so, and still reports the job as queued', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const read = (await ctx.under.failed.find(job))!;

      failsAfterPush(ctx, read);
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect(code).toBe(0);
      expect(lines).toEqual([
        expect.stringContaining(`Queued test.member (${job}) again`),
        expect.stringContaining('newer failure'),
      ]);
      const kept = (await ctx.under.failed.find(job))!;

      expect(kept).toMatchObject({ uuid: job, exception: 'Error: failed again', failedAt: read.failedAt + 1000 });
      expect(JSON.parse(kept.payload)).toMatchObject({ uuid: job, availableAt: ctx.under.clock.now() });
    });

    it('says nothing of a newer failure when the entry was forgotten between the push and the removal', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementation(async (queue, payload, delay, options) => {
        const id = await push(queue, payload, delay, options);

        await ctx.under.failed.forget(job);

        return id;
      });
      const { code, lines } = await retry(ctx.connections, [job], ctx.under.clock);

      expect([code, lines]).toEqual([0, [expect.stringContaining(`Queued test.member (${job}) again`)]]);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
    });

    it('queues a job once for an id given twice, and removes its entry', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const before = await ctx.queue.size('default');
      const { code, lines } = await retry(ctx.connections, [job, job], ctx.under.clock);

      expect([code, lines]).toEqual([0, [expect.stringContaining(`Queued test.member (${job}) again`)]]);
      expect(await ctx.queue.size('default')).toBe(before + 1);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
    });

    it('reports an unknown id given twice once', async () => {
      await using ctx = await setup();
      const { code, lines } = await retry(ctx.connections, ['nope', 'nope'], ctx.under.clock);

      expect([code, lines]).toEqual([1, ['No failed job with the id nope.']]);
    });

    it('keeps a failure that was recorded after the push for a job of no batch', async () => {
      await using ctx = await setup();
      failing.add(7);
      await ctx.queue.dispatch(MemberJob, { n: 7 });
      await ctx.work();
      const read = (await ctx.under.failed.all())[0]!;

      expect(JSON.parse(read.payload).batch).toBeUndefined();
      failsAfterPush(ctx, read);
      const { code, lines } = await retry(ctx.connections, [read.uuid], ctx.under.clock);

      expect([code, lines]).toEqual([
        0,
        [expect.stringContaining(`Queued test.member (${read.uuid}) again`), expect.stringContaining('newer failure')],
      ]);
      expect(await ctx.under.failed.find(read.uuid)).toMatchObject({
        uuid: read.uuid,
        exception: 'Error: failed again',
        failedAt: read.failedAt + 1000,
      });
      expect(await ctx.queue.size('default')).toBe(1);
    });

    it('keeps the entry when the push throws', async () => {
      await using ctx = await setup();
      const job = await failOnce(ctx);
      const read = (await ctx.under.failed.find(job))!;

      vi.spyOn(ctx.under.driver, 'push').mockRejectedValue(new Error('the queue is down'));
      await expect(retry(ctx.connections, [job], ctx.under.clock)).rejects.toThrow('the queue is down');
      expect(await ctx.under.failed.find(job)).toEqual(read);
    });
  });

  describe('a store that refuses a settlement a newer release could write (a BatchRefusedError)', () => {
    /** Makes the driver refuse every settlement that carries a batch part, as long as `refusing.on` holds; the rest goes through. */
    function refuseCounting(driver: QueueDriver, refusing: { on: boolean }) {
      const { ack, fail } = { ack: driver.ack.bind(driver), fail: driver.fail.bind(driver) };
      const refuse = () =>
        new BatchRefusedError(
          'The stored batch cannot be read: it has a format version this release does not read. Nothing was changed.',
        );

      vi.spyOn(driver, 'ack').mockImplementation(async (job, next, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw refuse();

        return ack(job, next, settlement);
      });
      vi.spyOn(driver, 'fail').mockImplementation(async (job, settlement) => {
        if (refusing.on && settlement?.batch !== undefined) throw refuse();

        return fail(job, settlement);
      });
    }

    it('holds a member whose batch the store refuses to read (state() throws a BatchRefusedError), as it holds one in a newer format', async () => {
      await using ctx = await setup();
      await ctx.queue.batch(members(1));
      const store = await storeOf(ctx.under.driver);

      vi.spyOn(store, 'state').mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'));
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ released: 1, failed: 0 });
      expect(calls).toEqual([]);
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 1, reserved: 0 });
    });

    /** Plants a batch of one member that is a `CountedJob` with a chained successor and a unique lock, written by hand as a release that keeps both in a batch would. */
    async function plantCounted(ctx: { under: QueueUnderTest }) {
      const store = await storeOf(ctx.under.driver);
      const id = crypto.randomUUID();
      const uuid = crypto.randomUUID();
      const now = ctx.under.clock.now();
      const link = {
        v: 2,
        uuid: crypto.randomUUID(),
        job: 'test.member',
        data: { n: 5 },
        tries: 1,
        backoff: [],
        dispatchedAt: now,
      };
      const record = {
        v: 2,
        uuid,
        job: 'test.counted',
        data: {},
        tries: 3,
        backoff: [],
        dispatchedAt: now,
        availableAt: now,
        batch: { id, member: uuid },
        chain: [link],
        unique: { lock: 'queue:unique:test.counted:k', key: 'k', for: 60, until: 'done' },
      };

      await store.create(
        [{ id, kind: 'batch', total: 1, allowFailures: false }],
        [{ queue: 'default', payload: JSON.stringify(record), delaySeconds: 0 }],
      );

      return { id, uuid };
    }

    it('acknowledges a job that ran without its count when the store refuses it, and records why in the failed jobs: it runs once, whatever its tries', async () => {
      await using ctx = await setup({ reporter: true });
      const { id, uuid } = await plantCounted(ctx);

      refuseCounting(ctx.under.driver, { on: true });
      // The job and its chained successor ran, each once: the job has three tries, and none of them is used again.
      expect(await ctx.work()).toMatchObject({ processed: 2, failed: 0, released: 0 });
      expect(calls).toEqual(['counted', 'member:5']);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ ready: 0, delayed: 0, reserved: 0 });
      // It ran successfully, so it is reported as processed and not as failed: no failed() hook, no event, no error line, one warning.
      expect(processedEvents).toContain('test.counted');
      expect(failedEvents).toEqual([]);
      expect(reported).toEqual([]);
      expect(ctx.lines.filter((line) => line.level === 'error')).toEqual([]);
      expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused to count'))).toHaveLength(1);
      // The entry says why, and holds the record as it was queued, with its batch, so that `queue:retry` finds the batch.
      const entries = await ctx.under.failed.all();

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ uuid, job: 'test.counted', queue: 'default' });
      expect(entries[0]!.exception).toMatch(/ran successfully.*store refused to count it for its batch.*queue:retry/s);
      expect(JSON.parse(entries[0]!.payload)).toMatchObject({ uuid, batch: { id, member: uuid }, unique: { key: 'k' } });
      // The chain went on with the acknowledgement, so the entry does not carry it: a retry must not hand it on a second time.
      expect(JSON.parse(entries[0]!.payload)).not.toHaveProperty('chain');
      // The result is kept and readable, the chain went on, and the unique lock was freed (no cache here, so the attempt says so).
      expect(await ctx.queue.result(CountedJob, uuid)).toEqual({ ok: true });
      expect(
        ctx.lines.some(
          (line) => line.level === 'warn' && line.message.startsWith('Could not free the unique lock of test.counted'),
        ),
      ).toBe(true);
      // The batch is as it was: nothing counted the job.
      expect(await ctx.queue.findBatch(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, finished: false });
    });

    it('runs the job once more and counts it when it is retried after the store reads the batch', async () => {
      await using ctx = await setup();
      const refusing = { on: true };
      const { id, uuid } = await plantCounted(ctx);

      refuseCounting(ctx.under.driver, refusing);
      await ctx.work();
      const [entry] = await ctx.under.failed.all();

      refusing.on = false;
      // What `queue:retry` does.
      await ctx.under.driver.push('default', entry!.payload, 0);
      await ctx.under.failed.forget(uuid);
      calls.length = 0;
      await ctx.work();
      // The chained job ran with the first run, and does not run again with the retry.
      expect(calls).toEqual(['counted']);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ pendingJobs: 0, finished: true });
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    it('keeps a failure that a worker records after the retry of this entry was pushed', async () => {
      await using ctx = await setup();
      const refusing = { on: true };
      const { uuid } = await plantCounted(ctx);

      refuseCounting(ctx.under.driver, refusing);
      await ctx.work();
      const read = (await ctx.under.failed.find(uuid))!;

      expect(read.exception).toContain('refused to count it');
      refusing.on = false;
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementation(async (queue, payload, delay, options) => {
        const id = await push(queue, payload, delay, options);

        await ctx.under.failed.record({ ...read, payload, failedAt: read.failedAt + 1000, exception: 'Error: failed for good' });

        return id;
      });
      const { code } = await retry(ctx.connections, [uuid], ctx.under.clock);

      expect(code).toBe(0);
      expect(await ctx.under.failed.find(uuid)).toMatchObject({ exception: 'Error: failed for good' });
      expect(await ctx.queue.size('default')).toBe(1);
    });

    it('writes the entry before it acknowledges: a failed record keeps the claim and acknowledges nothing', async () => {
      await using ctx = await setup();
      await plantCounted(ctx);
      const ack = vi.spyOn(ctx.under.driver, 'ack').mockRejectedValue(new BatchRefusedError('The stored batch cannot be read.'));

      vi.spyOn(ctx.under.failed, 'record').mockRejectedValueOnce(new Error('the failed jobs are down'));
      await expect(ctx.work()).rejects.toThrow('the failed jobs are down');
      // The one call that was refused: no second, uncounted acknowledgement followed.
      expect(ack).toHaveBeenCalledTimes(1);
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    it('keeps its entry when the acknowledgement without the count finds the claim lost, and warns that it may be stale', async () => {
      await using ctx = await setup();
      const { uuid } = await plantCounted(ctx);

      vi.spyOn(ctx.under.driver, 'ack')
        .mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'))
        .mockResolvedValueOnce(false);
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ processed: 1, failed: 0 });
      expect(calls).toEqual(['counted']);
      // Without a delete that compares and removes in one step, the entry stays: a retry may run the job once more, but no entry written after it is removed.
      expect((await ctx.under.failed.find(uuid))?.exception).toContain('ran successfully, but its store refused to count it');
      expect(
        ctx.lines.some(
          (line) =>
            line.level === 'warn' &&
            line.message.includes('finished after its claim expired') &&
            line.message.includes('may be stale'),
        ),
      ).toBe(true);
      expect(
        ctx.lines.some(
          (line) => line.level === 'warn' && line.message.includes('its claim was lost before it could be acknowledged'),
        ),
      ).toBe(true);
    });

    it('never removes an entry by the id of the job after the claim was lost: an entry another worker writes later is the only way left to retry the job', async () => {
      await using ctx = await setup();
      const { uuid } = await plantCounted(ctx);
      const forget = vi.spyOn(ctx.under.failed, 'forget');

      vi.spyOn(ctx.under.driver, 'ack')
        .mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'))
        .mockResolvedValueOnce(false);
      await ctx.work({ maxJobs: 1 });
      // Entries are removed by the job's id alone, so any removal here could take an entry another worker wrote after this one.
      expect(forget).not.toHaveBeenCalled();
      expect(await ctx.under.failed.find(uuid)).toBeDefined();
    });

    it('keeps its entry and warns that it may be stale when the acknowledgement without the count fails, and the job is claimed again', async () => {
      await using ctx = await setup();
      const { uuid } = await plantCounted(ctx);

      vi.spyOn(ctx.under.driver, 'ack')
        .mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'))
        .mockRejectedValueOnce(new Error('the store went away'));
      await expect(ctx.work({ maxJobs: 1 })).rejects.toThrow('the store went away');
      expect(await ctx.under.failed.find(uuid)).toBeDefined();
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
      expect(
        ctx.lines.some(
          (line) =>
            line.level === 'warn' &&
            line.message.includes('could not be acknowledged without its count') &&
            line.message.includes('may be stale'),
        ),
      ).toBe(true);
    });

    it('keeps an entry that another worker wrote meanwhile when the acknowledgement without the count finds the claim lost', async () => {
      await using ctx = await setup();
      const { uuid } = await plantCounted(ctx);

      // The worker that holds the job now has written its own entry for it when this worker's second acknowledgement comes back false.
      vi.spyOn(ctx.under.driver, 'ack')
        .mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'))
        .mockImplementationOnce(async () => {
          await ctx.under.failed.record({
            uuid,
            connection: 'batch-x',
            queue: 'default',
            job: 'test.counted',
            payload: '{}',
            exception: 'Error: the entry of the other worker',
            failedAt: ctx.under.clock.now() + 5,
          });

          return false;
        });
      await ctx.work({ maxJobs: 1 });
      const entries = await ctx.under.failed.all();

      expect(entries).toHaveLength(1);
      expect(entries[0]!.exception).toBe('Error: the entry of the other worker');
    });

    it('warns once for each batch, however many of its members the store refuses to count: for a job that ran and for a failure', async () => {
      await using ctx = await setup();
      refuseCounting(ctx.under.driver, { on: true });
      // Jobs that ran: three members of one batch and two of another.
      await ctx.queue.batch(members(3));
      await ctx.queue.batch(members(2));
      await ctx.work();
      expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused to count'))).toHaveLength(2);
      // Failures: the same for the failed members of two other batches.
      ctx.lines.length = 0;
      for (const n of [10, 11, 12, 13, 14]) failing.add(n);
      await ctx.queue.batch([10, 11, 12].map((n) => [MemberJob, { n }] as const));
      await ctx.queue.batch([13, 14].map((n) => [MemberJob, { n }] as const));
      await ctx.work();
      expect(await ctx.under.failed.all()).toHaveLength(10);
      expect(
        ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused to count the failure')),
      ).toHaveLength(2);
    });

    it('leaves one copy of the job when `queue:retry` takes the entry between its record and the acknowledgement', async () => {
      await using ctx = await setup();
      const { uuid } = await plantCounted(ctx);

      refuseCounting(ctx.under.driver, { on: true });
      const record = ctx.under.failed.record.bind(ctx.under.failed);

      vi.spyOn(ctx.under.failed, 'record').mockImplementationOnce(async (job) => {
        await record(job);
        await ctx.under.driver.push('default', job.payload, 0);
        await ctx.under.failed.forget(uuid);
      });
      await ctx.work({ maxJobs: 1 });
      // The original is gone and the copy of the retry waits, once.
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 0 });
      expect(await ctx.queue.size('default')).toBe(2);
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    it('holds a skipped member of a cancelled batch, with its attempt given back, instead of acknowledging it uncounted', async () => {
      await using ctx = await setup();
      const refusing = { on: true };
      const dispatched = await ctx.queue.batch(members(1), { finally: [FinallyJob, { tag: 'a' }] });

      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
      refuseCounting(ctx.under.driver, refusing);
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ released: 1, failed: 0 });
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 1, reserved: 0 });
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 1, finished: false });
      expect(ctx.lines.some((line) => line.level === 'warn' && line.message.startsWith('Holding test.member'))).toBe(true);
      refusing.on = false;
      ctx.under.clock.travel({ seconds: 301 });
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 0, finished: true });
    });

    const failsForGood = [
      ['throws-to-the-end', ThrowsToTheEndJob, 2, 'it throws every time'],
      ['fails-itself', FailsItselfJob, 1, 'the job gave up'],
      ['max-exceptions', MaxExceptionsJob, 2, 'it throws again'],
      ['bad-result', BadResultJob, 1, 'result'],
    ] as const;

    it.each(failsForGood)(
      'fails test.%s for good uncounted when the store refuses the count of the failure: it runs no more often than it may, the entry has the real error, nothing is held',
      async (name, job, runs, why) => {
        await using ctx = await setup({ reporter: true });
        const dispatched = await ctx.queue.batch([[job, {}]]);

        refuseCounting(ctx.under.driver, { on: true });
        expect(await ctx.work()).toMatchObject({ failed: 1 });
        // The job ran as often as its tries, its limits or itself said, and not once more.
        expect(calls.filter((call) => !call.startsWith('failed-hook'))).toEqual(Array.from({ length: runs }, () => name));
        // It left the queue with the entry of the failed jobs, which has the real error, and failed(), the event and the error line are as for any failure.
        expect(await ctx.under.driver.counts?.('default')).toMatchObject({ ready: 0, delayed: 0, reserved: 0 });
        const entries = await ctx.under.failed.all();

        expect(entries).toHaveLength(1);
        expect(entries[0]!.exception).toContain(why);
        expect(calls.filter((call) => call.startsWith('failed-hook'))).toHaveLength(1);
        expect(calls.find((call) => call.startsWith('failed-hook'))).toContain(why);
        expect(failedEvents).toEqual([`test.${name}`]);
        // The reporters are told once, with the log line of the failure.
        expect(reported).toHaveLength(1);
        expect(reported[0]!.context.log?.message).toMatch(new RegExp(`^Failed test\\.${name}`));
        // One warning for the batch says what to do, and the batch is as it was: nothing counted the failure.
        const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused to count'));

        expect(warnings).toHaveLength(1);
        expect(warnings[0]!.message).toContain('queue:retry');
        expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, cancelled: false });
      },
    );

    it('calls no failed() hook and reports no failure when the acknowledgement of the uncounted failure finds the claim lost', async () => {
      await using ctx = await setup({ reporter: true });
      await ctx.queue.batch([[FailsItselfJob, {}]]);
      vi.spyOn(ctx.under.driver, 'fail')
        .mockRejectedValueOnce(new BatchRefusedError('The stored batch cannot be read.'))
        .mockResolvedValueOnce(false);
      await ctx.work({ maxJobs: 1 });
      expect(calls).toEqual(['fails-itself']);
      expect(failedEvents).toEqual([]);
      expect(reported).toEqual([]);
      // The entry stays, as for any failure whose claim is lost: the worker that holds the job decides about it.
      expect(await ctx.under.failed.all()).toHaveLength(1);
    });

    it('keeps the claim when the store fails with anything but a BatchRefusedError while it counts a failure', async () => {
      await using ctx = await setup();
      await ctx.queue.batch([[FailsItselfJob, {}]]);
      vi.spyOn(ctx.under.driver, 'fail').mockRejectedValueOnce(new Error('the database is down'));
      await expect(ctx.work({ maxJobs: 1 })).rejects.toThrow('the database is down');
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
      expect(failedEvents).toEqual([]);
      expect(calls).toEqual(['fails-itself']);
    });

    it('leaves one copy of the job when `queue:retry` takes the entry between its record and the removal of an uncounted failure', async () => {
      await using ctx = await setup();
      await ctx.queue.batch([[FailsItselfJob, {}]]);
      refuseCounting(ctx.under.driver, { on: true });
      const record = ctx.under.failed.record.bind(ctx.under.failed);

      vi.spyOn(ctx.under.failed, 'record').mockImplementationOnce(async (job) => {
        await record(job);
        await ctx.under.driver.push('default', job.payload, 0);
        await ctx.under.failed.forget(job.uuid);
      });
      await ctx.work({ maxJobs: 1 });
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 0 });
      expect(await ctx.queue.size('default')).toBe(1);
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    it('fails a member that is kept from counting uncounted, recorded, once the hold of six hours ends', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch(members(1), { finally: [FinallyJob, { tag: 'a' }] });

      await ctx.queue.cancelBatch(dispatched.id);
      refuseCounting(ctx.under.driver, { on: true });
      await ctx.work({ maxJobs: 1 });
      ctx.under.clock.travel({ hours: 7 });
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      expect(await ctx.under.failed.all()).toHaveLength(1);
      expect(await ctx.queue.size('default')).toBe(0);
    });
  });

  it('holds a member that comes back after its tries while the connection keeps no batches, instead of failing it uncounted at once', async () => {
    await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
    // The same memory queue, through a driver that keeps no store: a deploy may be in between, so even a job past its tries waits for a worker that can count it.
    await using writer = await boot(ctx.under);
    const dispatched = await writer.queue.batch([[ManyTriesJob, { n: 0 }]], { then: [ThenJob, { tag: 'a' }] });

    // Three claims that ran out without an outcome use up the three tries.
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await ctx.under.driver.reserve(['default']))?.attempts).toBe(attempt);
      ctx.under.clock.travel({ seconds: 91 });
    }

    expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(await ctx.under.failed.all()).toEqual([]);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 1, reserved: 0 });
    expect(
      ctx.lines.some(
        (line) =>
          line.level === 'warn' &&
          line.message.startsWith('Holding test.many-tries') &&
          line.message.includes('keeps no batches'),
      ),
    ).toBe(true);
    ctx.under.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(await ctx.under.failed.all()).toHaveLength(1);
    expect(await (await storeOf(ctx.under.driver)).find(dispatched.id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
  });

  describe('a failed member of a cancelled batch that is on the queue again', () => {
    // The worker path: `queue:retry` refuses such a member, but a retry that was queued before the cancel is still there when the worker claims it.
    const failOnce = async (ctx: Awaited<ReturnType<typeof setup>>) => {
      failing.add(99);
      const dispatched = await ctx.queue.batch([
        [MemberJob, { n: 99 }],
        [MemberJob, { n: 1 }],
      ]);

      await ctx.work();
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true, failedJobs: 1, pendingJobs: 1 });
      failing.clear();

      return { id: dispatched.id, job: dispatched.jobIds[0]!, entry: (await ctx.under.failed.find(dispatched.jobIds[0]!))! };
    };

    it('is counted as failed without running, and its entry stays', async () => {
      await using ctx = await setup();
      const { id, job, entry } = await failOnce(ctx);

      expect(JSON.parse(entry.payload)).toMatchObject({ outcome: 'failed' });
      await ctx.under.driver.push('default', entry.payload, 0);
      await ctx.under.failed.forget(job);
      calls.length = 0;
      expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
      expect(calls).toEqual([]);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ pendingJobs: 1, failedJobs: 1, failedJobIds: [job] });
      const kept = await ctx.under.failed.find(job);

      expect(kept?.exception).toContain(`queue:retry queued it again while its batch ${id} was cancelled`);
      expect(JSON.parse(kept!.payload)).toMatchObject({ outcome: 'failed', batch: { id } });
      expect(ctx.lines.some((line) => line.level === 'info' && line.message.startsWith('Counted test.member as failed'))).toBe(
        true,
      );
    });

    it('keeps the error of the entry that is still there', async () => {
      await using ctx = await setup();
      const { id, job, entry } = await failOnce(ctx);

      await ctx.under.driver.push('default', entry.payload, 0);
      ctx.under.clock.travel(60);
      await ctx.work();
      const kept = await ctx.under.failed.find(job);

      // Written anew, so that a `queue:retry` removing the entry it read leaves this one.
      expect(kept?.exception).toBe(entry.exception);
      expect(kept?.failedAt).toBe(entry.failedAt + 60_000);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ pendingJobs: 1, failedJobs: 1, failedJobIds: [job] });
    });

    it('removes the entry again when the batch counted the job as ended already, because another copy of the retry succeeded', async () => {
      await using ctx = await setup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), { allowFailures: true });

      await ctx.work({ maxJobs: 2 });
      failing.clear();
      // The third member stays open, so that the batch can be cancelled after the retry succeeded.
      await ctx.under.driver.clear?.('default');
      const job = dispatched.jobIds[1]!;
      const entry = (await ctx.under.failed.find(job))!;

      // Two copies of the retry: the first runs and succeeds, the second meets the batch cancelled.
      await ctx.under.driver.push('default', entry.payload, 0);
      calls.length = 0;
      await ctx.work();
      expect(calls).toEqual(['member:1']);
      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
      await ctx.under.driver.push('default', entry.payload, 0);
      ctx.under.clock.travel(60);
      await ctx.work();
      expect(calls).toEqual(['member:1']);
      expect(await ctx.under.failed.find(job)).toBeUndefined();
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true, failedJobs: 0, failedJobIds: [] });
    });

    it('is skipped and counted as ended when its record says nothing of how it ended, as a release before wrote it', async () => {
      await using ctx = await setup();
      const { id, entry } = await failOnce(ctx);
      const { outcome: _outcome, ...before } = JSON.parse(entry.payload) as Record<string, unknown>;

      await ctx.under.driver.push('default', JSON.stringify(before), 0);
      calls.length = 0;
      await ctx.work();
      expect(calls).toEqual([]);
      expect(await ctx.queue.findBatch(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, failedJobIds: [] });
    });
  });

  it('leaves the batch as it was when a then fails', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(1), { then: [FailingThenJob, {}] });

    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual(['member:0', 'failing-then']);
    expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
      pendingJobs: 0,
      failedJobs: 0,
      failedJobIds: [],
      cancelled: false,
      finished: true,
    });
  });

  it('asks for no batch when an id is no UUID', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const find = vi.spyOn(store, 'find');
    const composition = vi.spyOn(ctx.under.driver, 'composition');

    for (const id of [
      '',
      'x',
      '../../etc',
      ' ',
      'C0000000-0000-4000-8000-000000000001',
      `${crypto.randomUUID()}\n`,
      '1'.repeat(10_000),
      5 as never,
      undefined as never,
    ]) {
      expect(await ctx.queue.findBatch(id), String(id)).toBeUndefined();
    }

    expect(find).not.toHaveBeenCalled();
    expect(composition).not.toHaveBeenCalled();
    expect(await ctx.queue.findBatch(crypto.randomUUID())).toBeUndefined();
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('reads a batch from the connection named, and refuses one that is not configured', async () => {
    await using ctx = await setup({ others: (queue) => ({ 'other-x': withoutStore(queue) }) });
    const dispatched = await ctx.queue.batch(members(1));

    expect(await ctx.queue.findBatch(dispatched.id, { connection: 'batch-x' })).toMatchObject({ id: dispatched.id });
    await expect(ctx.queue.findBatch(dispatched.id, { connection: 'nowhere' })).rejects.toThrow(/not configured/);
    await expect(ctx.queue.findBatch(dispatched.id, { connection: 'other-x' })).rejects.toThrow(/does not keep batches/);
  });

  describe('refuses before it writes anything', () => {
    it('an empty batch, a name over 255 characters, an allowFailures that is no boolean, a unique key, and a continuation that is no pair', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.batch([] as never)).rejects.toThrow('batch() needs at least one job.');
      await expect(ctx.queue.batch(undefined as never)).rejects.toThrow('batch() needs at least one job.');
      await expect(ctx.queue.batch(members(1), { name: 'x'.repeat(256) })).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.batch(members(1), { name: 5 as never })).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.batch(members(1), { allowFailures: 'yes' as never })).rejects.toThrow(
        'allowFailures of a batch is true or false.',
      );
      await expect(ctx.queue.batch(members(1), { unique: 'k' } as never)).rejects.toThrow('batch() queues no unique jobs');
      await expect(ctx.queue.batch(members(1), { then: ThenJob as never })).rejects.toThrow(
        'The then of a batch is a job class and its payload',
      );
      await expect(ctx.queue.batch([MemberJob] as never)).rejects.toThrow('Each job of a batch is a job class and its payload');
      await expect(ctx.queue.batch(members(1), { delay: -1 as never })).rejects.toThrow(/A delay must be seconds from 0/);
      await expect(ctx.queue.batch(members(1), { priority: 5000 })).rejects.toThrow(/A priority must be a whole number/);
      await expect(ctx.queue.batch(members(1), null as never)).rejects.toThrow('batch() takes its options in an object.');
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a payload that does not match, in a member or in a continuation, and a job that is not registered', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(
        ctx.queue.batch([
          [MemberJob, { n: 1 }],
          [MemberJob, { n: 'two' } as never],
        ]),
      ).rejects.toThrow(/does not match its schema/);
      await expect(ctx.queue.batch(members(2), { then: [ThenJob, { tag: 5 } as never] })).rejects.toThrow(
        /does not match its schema/,
      );
      await expect(ctx.queue.batch(members(1), { catch: [NotRegisteredJob, {}] })).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.batch([[NotRegisteredJob, {}]])).rejects.toThrow(/at most 255 characters/);
      await expect(
        ctx.queue.batch([
          [
            class Unknown {
              static readonly job = 'test.unknown';
              static readonly schema = v.object({});
              handle() {}
            },
            {},
          ],
        ]),
      ).rejects.toThrow(/not registered/);
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a continuation that names another connection than the members, even when the members name none', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.batch(members(1), { then: [ElsewhereJob, {}] })).rejects.toThrow(
        /batch\(\) queues its jobs and its then, catch and finally on one connection/,
      );
      await expect(ctx.queue.batch([[ElsewhereJob, {}]], { then: [ThenJob, { tag: 'a' }] })).rejects.toThrow(
        /on one connection, but they name different ones/,
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
      // Naming the connection puts every job on it.
      await expect(
        ctx.queue.batch([[ElsewhereJob, {}]], { connection: 'other-x', then: [ThenJob, { tag: 'a' }] }),
      ).resolves.toMatchObject({ totalJobs: 1 });
    });

    it('a connection whose driver keeps no batches', async () => {
      await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
      await expect(ctx.queue.batch(members(1))).rejects.toThrow(/The custom queue connection "batch-x" does not keep batches/);
      expect(await ctx.queue.size('default')).toBe(0);
    });
  });

  describe.runIf(kind === 'memory')('on the sync connection', () => {
    const syncSetup = (options: { database?: boolean } = {}) => setup({ ...options, env: { QUEUE_DRIVER: 'sync' } });
    const delayWarnings = (lines: readonly Line[]) =>
      lines.filter((line) => line.level === 'warn' && line.message.includes('ignores its delay'));

    it('runs every member and the continuations before it resolves, with a batch that is finished', async () => {
      await using ctx = await syncSetup();
      const dispatched = await ctx.queue.batch(members(3), {
        name: 'sync',
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      expect(calls).toEqual(['member:0', 'member:1', 'member:2', 'then:a', 'finally:a']);
      expect(dispatched).toMatchObject({
        name: 'sync',
        totalJobs: 3,
        pendingJobs: 0,
        failedJobs: 0,
        finished: true,
        cancelled: false,
        progress: 100,
      });
      expect(dispatched.jobIds).toHaveLength(3);
      // The batch lived in the dispatch only: the sync connection keeps nothing to read.
      expect(await ctx.queue.findBatch(dispatched.id)).toBeUndefined();
      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(false);
      // The members and the continuations saw their batch while it ran.
      expect(seen.get('member:0')).toMatchObject({ id: dispatched.id, found: expect.objectContaining({ id: dispatched.id }) });
      expect(seen.get('then:a')?.id).toBe(dispatched.id);
    });

    it('answers job.batch.cancelled() while it runs, and gates each member through the state of the batch', async () => {
      await using ctx = await syncSetup();
      const answers: boolean[] = [];

      actions.set('ask', async (job) => {
        answers.push(await job.batch!.cancelled());
      });
      failing.add(1);
      const dispatched = await ctx.queue.batch(
        [[ActionMemberJob, { name: 'ask' }], ...members(3), [ActionMemberJob, { name: 'ask' }]],
        { then: [ThenJob, { tag: 'a' }], catch: [CatchJob, { tag: 'a' }] },
      );

      // The member after the failure never started, because the batch was cancelled.
      expect(answers).toEqual([false]);
      expect(dispatched).toMatchObject({ cancelled: true, failedJobs: 1 });
    });

    /** The store of the batch that the sync connection builds for a dispatch, with what it is asked counted: it is the memory store of a driver nobody else holds. */
    function watchSyncStore() {
      const asked = { find: 0, state: 0 };
      const stores: QueueComposition[] = [];
      const original = MemoryQueueDriver.prototype.composition;
      const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (
        this: MemoryQueueDriver,
      ) {
        const store = await original.call(this);

        if (!stores.includes(store)) {
          stores.push(store);
          const find = store.find.bind(store);
          const state = store.state!.bind(store);

          vi.spyOn(store, 'find').mockImplementation(async (id) => (asked.find++, find(id)));
          vi.spyOn(store, 'state').mockImplementation(async (id) => (asked.state++, state(id)));
        }

        return store;
      });

      onTestFinished(() => spy.mockRestore());

      return { asked, stores };
    }

    it('gates each member through the state of its batch: the reads of find do not grow with the members', async () => {
      await using ctx = await syncSetup();
      const { asked } = watchSyncStore();
      const counts: { find: number; state: number }[] = [];

      for (const size of [4, 12]) {
        const before = { ...asked };

        await ctx.queue.batch(
          Array.from({ length: size }, () => [ActionMemberJob, { name: 'none' }] as const),
          { allowFailures: true },
        );
        counts.push({ find: asked.find - before.find, state: asked.state - before.state });
      }

      // One state read for each member; find only for the end of the dispatch (the batches that did not finish, and the batch it resolves with), whatever the size.
      expect(counts).toEqual([
        { find: 2, state: 4 },
        { find: 2, state: 12 },
      ]);
    });

    it('answers job.batch.cancelled() true in failed() once the failure cancelled the batch', async () => {
      await using ctx = await syncSetup();
      await ctx.queue.batch([
        [FailedReadsCancelledJob, { name: 'none' }],
        [FailedReadsCancelledJob, { name: 'none' }],
      ]);
      expect(failedAnswers).toEqual([true]);
    });

    it('answers job.batch.cancelled() true for a member and false for a continuation when the batch is gone', async () => {
      await using ctx = await syncSetup();
      const { stores } = watchSyncStore();
      const answers: boolean[] = [];

      actions.set('gone', async (job) => {
        await stores.at(-1)!.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
        answers.push(await job.batch!.cancelled());
      });
      actions.set('then-gone', async (job) => {
        await stores.at(-1)!.prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 });
        answers.push(await job.batch!.cancelled());
      });
      // A batch that is gone ends the dispatch with an error (it did not finish), after the answers were given.
      await expect(ctx.queue.batch([[ActionMemberJob, { name: 'gone' }]])).rejects.toThrow(/did not finish/);
      await expect(ctx.queue.batch(members(1), { then: [ActionThenJob, { name: 'then-gone' }] })).rejects.toThrow(
        /did not finish/,
      );
      expect(answers).toEqual([true, false]);
    });

    it('runs catch and finally for a member that fails, does not throw, and resolves with a cancelled batch', async () => {
      await using ctx = await syncSetup();
      failing.add(1);
      const dispatched = await ctx.queue.batch(members(3), {
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      // The member after the failed one never started: the batch was cancelled.
      expect(calls).toEqual(['member:0', 'member:1', 'catch:a', 'finally:a']);
      expect(dispatched).toMatchObject({
        cancelled: true,
        finished: true,
        failedJobs: 1,
        failedJobIds: [dispatched.jobIds[1]],
        pendingJobs: 1,
      });
    });

    it('runs every member of a batch with allowFailures, and never then while one has failed', async () => {
      await using ctx = await syncSetup();
      failing.add(0);
      const dispatched = await ctx.queue.batch(members(2), {
        allowFailures: true,
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      expect(calls).toEqual(['member:0', 'member:1', 'catch:a', 'finally:a']);
      expect(dispatched).toMatchObject({ cancelled: false, finished: true, failedJobs: 1, pendingJobs: 1 });
    });

    it('throws the failure of a continuation once everything has run', async () => {
      await using ctx = await syncSetup();
      await expect(
        ctx.queue.batch(members(1), { then: [FailingThenJob, {}], finally: [FinallyJob, { tag: 'a' }] }),
      ).rejects.toThrow('then failed');
      expect(calls).toEqual(['member:0', 'failing-then', 'finally:a']);
    });

    it('lets a member add jobs to its batch, which count and run before the then', async () => {
      await using ctx = await syncSetup();
      actions.set('add', async (job) => {
        await job.batch!.add([
          [MemberJob, { n: 10 }],
          [MemberJob, { n: 11 }],
        ]);
      });
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]], { then: [ThenJob, { tag: 'a' }] });

      expect(calls).toEqual(['action:add', 'member:10', 'member:11', 'then:a']);
      expect(dispatched).toMatchObject({ totalJobs: 3, pendingJobs: 0, finished: true });
    });

    it('runs nothing before the commit of a transaction, and nothing at all after a rollback', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] });
          expect(calls).toEqual([]);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(calls).toEqual([]);
      await connections.transaction(async () => {
        await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] });
        expect(calls).toEqual([]);
      });
      expect(calls).toEqual(['member:0', 'member:1', 'then:a']);
    });

    it('ignores a delay with one warning, however many members have the job', async () => {
      await using ctx = await syncSetup();
      await ctx.queue.batch(members(3), { delay: 30, then: [ThenJob, { tag: 'a' }] });
      expect(calls).toEqual(['member:0', 'member:1', 'member:2', 'then:a']);
      expect(delayWarnings(ctx.lines)).toHaveLength(1);
      expect(delayWarnings(ctx.lines)[0]!.message).toContain('test.member');
      await ctx.queue.batch(members(1), { delay: 30 });
      expect(delayWarnings(ctx.lines)).toHaveLength(1);
    });

    it('says nothing about a batch without a delay, and refuses a delay that is none before it runs anything', async () => {
      await using ctx = await syncSetup();
      await ctx.queue.batch(members(1));
      expect(delayWarnings(ctx.lines)).toEqual([]);
      await expect(ctx.queue.batch(members(1), { delay: -1 as never })).rejects.toThrow(/A delay must be seconds from 0/);
      expect(calls).toEqual(['member:0']);
    });

    it('throws a failing catch, and a failing finally, and the first of two when both fail', async () => {
      await using ctx = await syncSetup();
      failing.add(0);
      await expect(ctx.queue.batch(members(1), { catch: [FailingCatchJob, {}] })).rejects.toThrow('catch failed');
      await expect(ctx.queue.batch(members(1), { finally: [FailingFinallyJob, {}] })).rejects.toThrow('finally failed');
      calls.length = 0;
      await expect(
        ctx.queue.batch(members(1), { catch: [FailingCatchJob, {}], finally: [FailingFinallyJob, {}] }),
      ).rejects.toThrow('catch failed');
      // The second still ran.
      expect(calls).toEqual(['member:0', 'failing-catch', 'failing-finally']);
    });

    it('resolves with the batch as queued inside a transaction, and lets transaction() throw what a continuation throws at the commit', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);
      let inside: Awaited<ReturnType<typeof ctx.queue.batch>> | undefined;

      await expect(
        connections.transaction(async () => {
          inside = await ctx.queue.batch(members(1), { then: [FailingThenJob, {}] });
        }),
      ).rejects.toThrow('then failed');
      expect(inside).toMatchObject({ finished: false, totalJobs: 1, pendingJobs: 1 });
      expect(calls).toEqual(['member:0', 'failing-then']);
    });

    it('refuses a transaction the app began itself, and runs nothing', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);

      await expect(
        connections
          .get()
          .transaction()
          .execute((trx) => ctx.queue.using(trx).batch(members(1))),
      ).rejects.toThrow(/cannot run a batch or flow for a transaction you began yourself/);
      expect(calls).toEqual([]);
    });

    it('refuses job.batch.add() from failed() as a worker does, and runs the batch on', async () => {
      await using ctx = await syncSetup();
      actions.set('failed', async (job) => {
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
      });
      const dispatched = await ctx.queue.batch(
        [
          [FailedAddsJob, {}],
          [FailedAddsJob, {}],
        ],
        { allowFailures: true },
      );

      expect(thrown).toHaveLength(2);
      expect((thrown[0] as Error).message).toBe('Jobs are added to a batch while its job runs, not from failed().');
      expect(calls).toEqual([]);
      expect(dispatched).toMatchObject({ totalJobs: 2, failedJobs: 2, finished: true });
    });

    it('emits JobQueued for the jobs a member adds', async () => {
      await using ctx = await syncSetup();
      let added: string[] = [];

      actions.set('add', async (job) => {
        added = await job.batch!.add([
          [MemberJob, { n: 10 }],
          [MemberJob, { n: 11 }],
        ]);
      });
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]]);

      expect(added).toHaveLength(2);
      expect(queuedEvents.map((event) => event.jobId)).toEqual([...dispatched.jobIds, ...added]);
    });

    it('logs the failure of a member without its payload', async () => {
      await using ctx = await syncSetup();
      actions.set('boom', () => {
        throw new Error('boom');
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'boom' }]]);
      const errors = ctx.lines.filter((line) => line.level === 'error');

      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe('Failed test.action-member: boom');
    });

    it('keeps running when a member sets the clock back', async () => {
      await using ctx = await syncSetup();
      actions.set('back', () => {
        ctx.under.clock.travel({ seconds: -1 });
      });
      const dispatched = await ctx.queue.batch(
        [
          [ActionMemberJob, { name: 'back' }],
          [MemberJob, { n: 1 }],
        ],
        { then: [ThenJob, { tag: 'a' }] },
      );

      expect(calls).toEqual(['action:back', 'member:1', 'then:a']);
      expect(dispatched).toMatchObject({ finished: true, pendingJobs: 0 });
    });

    it('logs a member that fails on a schema by its fields, never the value', async () => {
      await using ctx = await syncSetup();
      const secret = ['hunter', '2-secret'].join('');

      actions.set('schema', () => {
        v.parse(v.number(), secret);
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'schema' }]]);
      const errors = ctx.lines.filter((line) => line.level === 'error');

      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toBe(
        'Failed test.action-member: The data of test.action-member does not match its schema (fields: (root)).',
      );
      expect(errors[0]!.message).not.toContain(secret);
    });

    it('throws instead of resolving when the run ends with jobs left', async () => {
      await using ctx = await syncSetup();
      const spy = vi.spyOn(MemoryQueueDriver.prototype, 'reserveAny').mockResolvedValueOnce(undefined);

      onTestFinished(() => spy.mockRestore());
      await expect(ctx.queue.batch(members(2))).rejects.toThrow(
        /ended before everything ran: 2 jobs left, and the batch .* did not finish/,
      );
      expect(calls).toEqual([]);
    });

    it('throws instead of resolving when the batch did not finish, with the first job error as the cause', async () => {
      await using ctx = await syncSetup();
      // A store that drops the settlement of every acknowledgement leaves the batch unfinished with no job left.
      const ack = MemoryQueueDriver.prototype.ack;
      const spy = vi.spyOn(MemoryQueueDriver.prototype, 'ack').mockImplementation(function (this: MemoryQueueDriver, job, next) {
        return ack.call(this, job, next);
      });

      onTestFinished(() => spy.mockRestore());
      // The first member fails and cancels the batch; the second is skipped, and that count is dropped.
      failing.add(0);
      const rejected = await ctx.queue.batch(members(2), { catch: [FailingCatchJob, {}] }).catch((error: unknown) => error);

      expect(rejected).toBeInstanceOf(QueueError);
      expect((rejected as Error).message).toMatch(/0 jobs left, and the batch .* did not finish/);
      expect(((rejected as Error).cause as Error).message).toBe('catch failed');
    });

    it('emits JobQueued for the members', async () => {
      await using ctx = await syncSetup();
      const dispatched = await ctx.queue.batch(members(2));

      expect(queuedEvents.map((event) => event.jobId)).toEqual(dispatched.jobIds);
    });
  });
  it('puts the members on the queue option, else their own, and a continuation on its own queue, else the option, else the default', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));

    await ctx.queue.batch(
      [
        [MemberJob, { n: 0 }],
        [OtherQueueMemberJob, {}],
      ],
      { queue: 'bulk', then: [OtherQueueMemberJob, {}], finally: [FinallyJob, { tag: 'a' }] },
    );
    const { batches, jobs } = created[0]!;

    // Like bulk(): the option wins for a member; a continuation takes its class's queue first.
    expect(jobs.map((job) => job.queue)).toEqual(['bulk', 'bulk']);
    expect(batches[0]!.then!.queue).toBe('own');
    expect(batches[0]!.finally!.queue).toBe('bulk');
    await ctx.queue.batch([[OtherQueueMemberJob, {}]], { finally: [FinallyJob, { tag: 'a' }] });
    expect(created[1]!.jobs.map((job) => job.queue)).toEqual(['own']);
    expect(created[1]!.batches[0]!.finally!.queue).toBe('default');
  });

  it('fires JobQueued for each member outside a transaction, with the ids the batch returns', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] });

    expect(queuedEvents.map((event) => event.jobId)).toEqual(dispatched.jobIds);
    expect(queuedEvents.map((event) => event.job)).toEqual(['test.member', 'test.member']);
  });

  describe('inside a transaction', () => {
    it('queues nothing and keeps no batch on a rollback, and creates the batch with the commit', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      let rolledBack: string | undefined;

      await expect(
        connections.transaction(async () => {
          rolledBack = (await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] })).id;
          // Held until the commit: nothing is queued and no batch exists yet.
          expect(await ctx.queue.size('default')).toBe(0);
          expect(await ctx.queue.findBatch(rolledBack)).toBeUndefined();
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(rolledBack!)).toBeUndefined();
      expect(await ctx.work()).toMatchObject({ processed: 0 });

      let committed: string | undefined;

      await connections.transaction(async () => {
        committed = (await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] })).id;
        expect(await ctx.queue.findBatch(committed)).toBeUndefined();
      });
      expect(await ctx.queue.size('default')).toBe(2);
      expect(await ctx.queue.findBatch(committed!)).toMatchObject({ totalJobs: 2, pendingJobs: 2 });
      await ctx.work();
      expect(calls).toEqual(['member:0', 'member:1', 'then:a']);
    });

    it('fires JobQueued for each member after the commit, and none after a rollback', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);
      const queued = () => queuedEvents;

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await ctx.queue.batch(members(2));
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(queued()).toEqual([]);
      let ids: readonly string[] = [];

      await connections.transaction(async () => {
        ids = (await ctx.queue.batch(members(2))).jobIds;
        expect(queued()).toEqual([]);
      });
      expect(queued().map((event) => event.jobId)).toEqual(ids);
      expect(queued().map((event) => event.job)).toEqual(['test.member', 'test.member']);
    });
  });

  describe('the gate and cancelled()', () => {
    /** Counts what the store is asked, and lets it through; `state` is left out of the count when the store has none. */
    function ask(store: QueueComposition): { find: number; state: number } {
      const asked = { find: 0, state: 0 };
      const find = store.find.bind(store);

      vi.spyOn(store, 'find').mockImplementation(async (id) => (asked.find++, find(id)));
      if (store.state !== undefined) {
        const state = store.state.bind(store);

        vi.spyOn(store, 'state').mockImplementation(async (id) => (asked.state++, state(id)));
      }

      return asked;
    }

    it('lets every member through the state of its batch alone: the members and the failed ids are never read, however many ended', async () => {
      await using ctx = await setup();
      const asked = ask(await storeOf(ctx.under.driver));

      await ctx.queue.batch(
        Array.from({ length: 4 }, () => [ActionMemberJob, { name: 'none' }] as const),
        { allowFailures: true },
      );
      await ctx.work();
      expect(asked.find).toBe(0);
      expect(asked.state).toBe(4);
    });

    it('answers job.batch.cancelled() from the state of the batch: false while it runs, true once cancelled, with no member read', async () => {
      await using ctx = await setup();
      const asked = ask(await storeOf(ctx.under.driver));
      const answers: boolean[] = [];

      actions.set('ask', async (job) => {
        answers.push(await job.batch!.cancelled());
        await ctx.queue.cancelBatch(job.batch!.id);
        answers.push(await job.batch!.cancelled());
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'ask' }]], {
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });
      await ctx.work();
      expect(answers).toEqual([false, true]);
      // The gate of the member and its two answers (the continuation reads `get()`, which is the whole batch).
      expect(asked.state).toBe(3);
      expect(asked.find).toBe(0);
    });

    it('answers job.batch.cancelled() true for a member whose batch is gone, and false for a continuation of a batch that is gone', async () => {
      await using ctx = await setup();
      const answers: boolean[] = [];

      actions.set('then', async (job) => {
        answers.push(await job.batch!.cancelled());
      });
      await ctx.queue.batch(members(1), { then: [ActionThenJob, { name: 'then' }] });
      await ctx.work();
      expect(answers).toEqual([false]);
      const store = await storeOf(ctx.under.driver);
      const gone = await ctx.queue.batch([[ActionMemberJob, { name: 'gone' }]]);

      actions.set('gone', async (job) => {
        await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
        answers.push(await job.batch!.cancelled());
        expect(await job.batch!.get()).toBeUndefined();
      });
      await ctx.work();
      expect(await ctx.queue.findBatch(gone.id)).toBeUndefined();
      // A member of a batch that is gone is dropped by the gate when it comes up, so a running one stops as well; a continuation has no batch it could be dropped from.
      expect(answers).toEqual([false, true]);
      // The batch of a continuation, gone while it runs.
      actions.set('then-gone', async (job) => {
        await store.prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 });
        answers.push(await job.batch!.cancelled());
      });
      await ctx.queue.batch(members(1), { then: [ActionThenJob, { name: 'then-gone' }] });
      await ctx.work();
      expect(answers).toEqual([false, true, false]);
    });

    it('answers job.batch.cancelled() true in failed() after the failure cancelled the batch, and true when the batch is gone by then', async () => {
      await using ctx = await setup();
      await ctx.queue.batch([[FailedReadsCancelledJob, { name: 'none' }]]);
      await ctx.work();
      expect(failedAnswers).toEqual([true]);
      const store = await storeOf(ctx.under.driver);

      actions.set(
        'prune',
        async () => void (await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 })),
      );
      await ctx.queue.batch([[FailedReadsCancelledJob, { name: 'prune' }]], { allowFailures: true });
      await ctx.work();
      expect(failedAnswers).toEqual([true, true]);
    });

    it('gives a member of a gone batch true and a store without state() the same answers, from find', async () => {
      const answers: boolean[] = [];

      await using ctx = await setup({
        driver: (queue) => ({
          ...queue.driver,
          push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
          reserve: (queues) => queue.driver.reserve(queues),
          ack: (job, next, settlement) => queue.driver.ack(job, next, settlement),
          release: (job, delay, options) => queue.driver.release(job, delay, options),
          fail: (job, settlement) => queue.driver.fail(job, settlement),
          size: (name) => queue.driver.size(name),
          queues: () => queue.driver.queues(),
          composition: async () => {
            const store = await queue.driver.composition!();

            return store === undefined ? undefined : { ...store, state: undefined };
          },
        }),
      });
      const store = await storeOf(ctx.under.driver);

      actions.set('gone', async (job) => {
        answers.push(await job.batch!.cancelled());
        await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
        answers.push(await job.batch!.cancelled());
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'gone' }]]);
      await ctx.work();
      expect(answers).toEqual([false, true]);
    });

    it('answers job.batch.cancelled() false in a continuation that a worker runs on a connection that keeps no batches', async () => {
      await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
      await using writer = await boot(ctx.under);
      const answers: boolean[] = [];

      actions.set('then', async (job) => void answers.push(await job.batch!.cancelled()));
      await writer.queue.batch(members(1), { then: [ActionThenJob, { name: 'then' }] });
      // The one member runs where the batch is kept; the worker without a store then takes the continuation, which has no gate.
      await writer.work({ maxJobs: 1 });
      expect(await ctx.work()).toMatchObject({ processed: 1, failed: 0 });
      expect(answers).toEqual([false]);
    });

    it.runIf(kind === 'memory')(
      'answers job.batch.cancelled() false, for a member and for a continuation, when the runner is given no way to read a batch',
      async () => {
        await using ctx = await setup();
        const container = ctx.application.container;
        const runner = new JobRunner(container, container.make(JobRegistry), () => ctx.connections.cipher());
        const answers: boolean[] = [];

        actions.set('ask', async (job) => void answers.push(await job.batch!.cancelled()));
        const id = crypto.randomUUID();
        const uuid = crypto.randomUUID();
        const record = {
          v: 2,
          uuid,
          job: 'test.action-member',
          data: { name: 'ask' },
          tries: 1,
          backoff: [],
          dispatchedAt: ctx.under.clock.now(),
        };

        for (const extra of [{ batch: { id, member: uuid } }, { follows: id }]) {
          const prepared = await runner.prepare(JSON.stringify({ ...record, ...extra }));

          if (prepared.kind !== 'ready') throw new Error(`The record is not ready: ${prepared.kind}`);
          await runner.run(prepared, {
            attempt: 1,
            queue: 'default',
            connection: 'test',
            signal: new AbortController().signal,
            bookkeeping: () => {},
          });
        }

        expect(answers).toEqual([false, false]);
      },
    );

    it('turns a refusal of the find that a store without state() falls back to into a BatchRefusedError, as state() throws it', async () => {
      const errors: unknown[] = [];
      let refusing = false;

      await using ctx = await setup({
        driver: (queue) => ({
          ...queue.driver,
          push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
          reserve: (queues) => queue.driver.reserve(queues),
          ack: (job, next, settlement) => queue.driver.ack(job, next, settlement),
          release: (job, delay, options) => queue.driver.release(job, delay, options),
          fail: (job, settlement) => queue.driver.fail(job, settlement),
          size: (name) => queue.driver.size(name),
          queues: () => queue.driver.queues(),
          composition: async () => {
            const store = await queue.driver.composition!();

            return store === undefined
              ? undefined
              : {
                  ...store,
                  state: undefined,
                  find: (id: string) =>
                    refusing ? Promise.reject(new QueueError('The stored batch cannot be read.')) : store.find(id),
                };
          },
        }),
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'ask' }]]);
      // The gate passes, then the batch turns unreadable under the job.
      actions.set('ask', async (job) => {
        refusing = true;
        await job.batch!.cancelled().catch((error: unknown) => void errors.push(error));
        refusing = false;
      });
      await ctx.work();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(BatchRefusedError);
      expect(errors[0]).not.toBeInstanceOf(QueueError);
    });
  });

  describe('cancelling a batch', () => {
    it('skips the members that wait, still runs finally, and never runs then', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch(members(3), {
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: true, cancelledAt: ctx.under.clock.now() });
      await ctx.work();
      expect(calls).toEqual(['finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        pendingJobs: 0,
        processedJobs: 3,
        finished: true,
        cancelled: true,
      });
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('lets the member that runs finish, and skips the ones after it', async () => {
      await using ctx = await setup();
      let cancelled: boolean | undefined;
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'cancel' }], ...members(2)], {
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      actions.set('cancel', async (job) => {
        cancelled = await ctx.queue.cancelBatch(job.batch!.id);
      });
      expect(await ctx.work()).toMatchObject({ failed: 0 });
      expect(cancelled).toBe(true);
      expect(calls).toEqual(['action:cancel', 'finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        pendingJobs: 0,
        failedJobs: 0,
        cancelled: true,
        finished: true,
      });
    });

    it('is false for a batch that has finished, one that is cancelled already, and one that is unknown', async () => {
      await using ctx = await setup();
      const done = await ctx.queue.batch(members(1), { then: [ThenJob, { tag: 'a' }] });

      await ctx.work();
      expect(await ctx.queue.cancelBatch(done.id)).toBe(false);
      expect(await ctx.queue.findBatch(done.id)).toMatchObject({ finished: true, cancelled: false });
      const open = await ctx.queue.batch(members(1));

      expect(await ctx.queue.cancelBatch(open.id)).toBe(true);
      expect(await ctx.queue.cancelBatch(open.id)).toBe(false);
      expect(await ctx.queue.cancelBatch(crypto.randomUUID())).toBe(false);
    });

    it('asks for no store when an id is no UUID', async () => {
      await using ctx = await setup();
      const store = await storeOf(ctx.under.driver);
      const cancel = vi.spyOn(store, 'cancel');
      const composition = vi.spyOn(ctx.under.driver, 'composition');

      for (const id of [
        '',
        'x',
        '../../etc',
        ' ',
        'C0000000-0000-4000-8000-000000000001',
        `${crypto.randomUUID()}\n`,
        '1'.repeat(10_000),
        5 as never,
        undefined as never,
      ]) {
        expect(await ctx.queue.cancelBatch(id), String(id)).toBe(false);
      }

      expect(cancel).not.toHaveBeenCalled();
      expect(composition).not.toHaveBeenCalled();
      expect(await ctx.queue.cancelBatch(crypto.randomUUID())).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('acts on the connection named, and refuses one that is not configured or keeps no batches', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': withoutStore(queue) }) });
      const dispatched = await ctx.queue.batch(members(1));

      await expect(ctx.queue.cancelBatch(dispatched.id, { connection: 'nowhere' })).rejects.toThrow(/not configured/);
      await expect(ctx.queue.cancelBatch(dispatched.id, { connection: 'other-x' })).rejects.toThrow(/does not keep batches/);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: false });
      expect(await ctx.queue.cancelBatch(dispatched.id, { connection: 'batch-x' })).toBe(true);
    });

    it('refuses what is no options object, or has a key other than connection, instead of cancelling on the default connection', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch(members(1));
      const cancel = ctx.queue.cancelBatch as (id: string, options?: unknown) => Promise<boolean>;

      await expect(cancel.call(ctx.queue, dispatched.id, 'batch-x')).rejects.toBeInstanceOf(TypeError);
      await expect(cancel.call(ctx.queue, dispatched.id, { conection: 'batch-x' })).rejects.toThrow(
        /takes the connection in an options object/,
      );
      await expect(cancel.call(ctx.queue, dispatched.id, null)).rejects.toBeInstanceOf(TypeError);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: false });
      const fake = new QueueFake(ctx.application.container);

      await expect(
        (fake.cancelBatch as (id: string, options?: unknown) => Promise<boolean>).call(fake, dispatched.id, {
          conection: 'batch-x',
        }),
      ).rejects.toBeInstanceOf(TypeError);
    });

    it('refuses inside connections.transaction() and with using(trx), and leaves the batch as it was', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);
      const dispatched = await ctx.queue.batch(members(1));

      await expect(connections.transaction(() => ctx.queue.cancelBatch(dispatched.id))).rejects.toThrow(
        /cannot run inside a transaction.*after connections.transaction\(\) has returned/,
      );
      await expect(
        connections
          .get()
          .transaction()
          .execute((trx) => ctx.queue.using(trx).cancelBatch(dispatched.id)),
      ).rejects.toBeInstanceOf(QueueError);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: false });
      // An id that names nothing is false before anything else, and the fake refuses as the queue does.
      expect(await connections.transaction(() => ctx.queue.cancelBatch('nope'))).toBe(false);
      const fake = new QueueFake(ctx.application.container);

      await expect(connections.transaction(() => fake.cancelBatch(dispatched.id))).rejects.toBeInstanceOf(QueueError);
      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
    });

    it('is false on the sync connection, which keeps no batches', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      expect(await ctx.queue.cancelBatch(crypto.randomUUID())).toBe(false);
    });
  });

  describe('adding jobs to a batch', () => {
    it('counts the jobs it adds and moves then behind them', async () => {
      await using ctx = await setup();
      let ids: string[] = [];
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]], {
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      actions.set('add', async (job) => {
        ids = await job.batch!.add([
          [MemberJob, { n: 10 }],
          [OtherQueueMemberJob, {}],
          [MemberJob, { n: 11 }],
        ]);
        expect(await job.batch!.get()).toMatchObject({ totalJobs: 4, pendingJobs: 4 });
        // The job that adds has not ended: then cannot be due.
        expect(calls).toEqual(['action:add']);
      });
      await ctx.work();
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
      // The job on its own queue waits for a worker of that queue; then waits for it.
      expect(calls).toEqual(['action:add', 'member:10', 'member:11']);
      expect(seen.get('member:10')).toMatchObject({ id: dispatched.id });
      expect(await ctx.queue.size('own')).toBe(1);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({
        totalJobs: 4,
        pendingJobs: 1,
        processedJobs: 3,
        finished: false,
      });
      await ctx.connections.worker('batch-x', 10).run({ queues: ['own'], stopWhenEmpty: true });
      await ctx.work();
      expect(calls).toEqual(['action:add', 'member:10', 'member:11', 'other-queue-member', 'then:a', 'finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 4, pendingJobs: 0, finished: true });
    });

    it('writes the jobs it adds as version 2 records that count to the batch under their own id, and tells the events', async () => {
      await using ctx = await setup();
      let ids: string[] = [];
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]]);

      actions.set('add', async (job) => {
        ids = await job.batch!.add([[MemberJob, { n: 10 }]]);
        const job0 = await ctx.under.driver.reserve(['default']);
        const record = JSON.parse(job0!.payload) as Record<string, unknown>;

        expect(record).toMatchObject({
          v: 2,
          uuid: ids[0],
          job: 'test.member',
          batch: { id: dispatched.id, member: ids[0] },
          availableAt: ctx.under.clock.now(),
        });
        await ctx.under.driver.release(job0!, 0);
      });
      queuedEvents.length = 0;
      await ctx.work();
      expect(queuedEvents.filter((event) => event.job === 'test.member')).toMatchObject([
        { jobId: ids[0], connection: 'batch-x', queue: 'default' },
      ]);
    });

    it('refuses a job after the batch was cancelled, and queues nothing', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'cancel-then-add' }]], {
        finally: [FinallyJob, { tag: 'a' }],
      });

      actions.set('cancel-then-add', async (job) => {
        await ctx.queue.cancelBatch(job.batch!.id);
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('takes no more jobs');
      expect(calls).toEqual(['action:cancel-then-add', 'finally:a']);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, pendingJobs: 0, cancelled: true });
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it.each(['then', 'catch', 'finally'] as const)('refuses a job from a %s, which follows its batch', async (name) => {
      await using ctx = await setup();
      failing.add(0);
      const dispatched = await ctx.queue.batch(members(1), { allowFailures: true, [name]: [ActionThenJob, { name: 'add' }] });

      if (name !== 'catch') failing.clear();
      actions.set('add', async (job) => {
        expect(job.batch?.id).toBe(dispatched.id);
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('follows its batch');
      expect(calls).toContain('action-then:add');
      expect(calls).not.toContain('member:10');
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, finished: true });
    });

    it('refuses a job from failed() of a member', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch([[FailedAddsJob, {}]], { allowFailures: true });

      actions.set('failed', async (job) => {
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('not from failed()');
      expect(calls).not.toContain('member:10');
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, failedJobs: 1 });
    });

    it('refuses a batch that is gone', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add-gone' }]]);

      actions.set('add-gone', async (job) => {
        const store = await storeOf(ctx.under.driver);

        await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('takes no more jobs');
      expect(await ctx.queue.findBatch(dispatched.id)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a class that names another connection, a payload that does not match, and an empty list — before it changes the batch', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'bad' }]]);

      actions.set('bad', async (job) => {
        const refuse = (jobs: unknown) =>
          (job.batch!.add as (jobs: unknown) => Promise<string[]>)(jobs).catch((error: unknown) => void thrown.push(error));

        await refuse([[ElsewhereJob, {}]]);
        await refuse([[MemberJob, { n: 'x' }]]);
        await refuse([]);
        await refuse([[MemberJob]]);
        await refuse('nope');
      });
      await ctx.work();
      expect(thrown).toHaveLength(5);
      const [elsewhere, payload, empty, pair, text] = thrown as Error[];

      expect(elsewhere).toBeInstanceOf(QueueError);
      expect(elsewhere!.message).toBe(
        'test.elsewhere runs on the queue connection "other-x", but the batch lives on "batch-x": a batch keeps its jobs on one connection.',
      );
      expect(payload).toBeInstanceOf(JobPayloadError);
      expect(empty).toBeInstanceOf(QueueError);
      expect(empty!.message).toBe('add() needs at least one job.');
      expect(pair).toBeInstanceOf(QueueError);
      expect(pair!.message).toBe('Each job to add is a job class and its payload: [SendMailJob, { … }].');
      expect(text).toBeInstanceOf(QueueError);
      expect(text!.message).toBe('add() needs at least one job.');
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, finished: true });
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('queues nothing inside connections.transaction(), with a QueueError that says when to call it', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'in-transaction' }]]);

      queuedEvents.length = 0;
      actions.set('in-transaction', async (job) => {
        await connections
          .transaction(async () => {
            await job.batch!.add([[MemberJob, { n: 10 }]]);
          })
          .catch((error: unknown) => void thrown.push(error));
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('after connections.transaction() has returned');
      expect(calls).toEqual(['action:in-transaction']);
      expect(queuedEvents.filter((event) => event.job === 'test.member')).toEqual([]);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, finished: true });
    });

    it('gives the jobs it adds the priority of the member that adds them, and none when the batch has none', async () => {
      await using ctx = await setup();
      const records: Record<string, unknown>[] = [];

      actions.set('add', async (job) => {
        await job.batch!.add([[MemberJob, { n: 10 }]]);
        const next = await ctx.under.driver.reserve(['default']);

        records.push(JSON.parse(next!.payload) as Record<string, unknown>);
        await ctx.under.driver.ack(next!);
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]], { priority: -7 });
      await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]]);
      await ctx.work();
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ job: 'test.member', priority: -7, availableAt: ctx.under.clock.now() });
      expect(records[1]).toMatchObject({ job: 'test.member' });
      expect(records[1]).not.toHaveProperty('priority');
    });

    it('orders a job it adds by the priority of the member that adds it: before a job of priority 0 that was queued first', async () => {
      await using ctx = await setup();
      let first: number | undefined;

      actions.set('add', async (job) => {
        await ctx.queue.dispatch(MemberJob, { n: 1 });
        await job.batch!.add([[MemberJob, { n: 2 }]]);
        first = (JSON.parse((await ctx.under.driver.reserve(['default']))!.payload) as { data: { n: number } }).data.n;
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]], { priority: -7 });
      await ctx.work();
      expect(first).toBe(2);
    });

    it('refuses to add when the connection lost its store meanwhile', async () => {
      let keeps = true;

      await using ctx = await setup({
        driver: (queue) => ({
          ...queue.driver,
          push: (name, payload, delay, options) => queue.driver.push(name, payload, delay, options),
          reserve: (queues) => queue.driver.reserve(queues),
          ack: (job, next, settlement) => queue.driver.ack(job, next, settlement),
          release: (job, delay, options) => queue.driver.release(job, delay, options),
          fail: (job, settlement) => queue.driver.fail(job, settlement),
          size: (name) => queue.driver.size(name),
          queues: () => queue.driver.queues(),
          composition: () => (keeps ? queue.driver.composition!() : Promise.resolve(undefined)),
        }),
      });
      await ctx.queue.batch([[ActionMemberJob, { name: 'lose' }]]);
      actions.set('lose', async (job) => {
        keeps = false;
        await job.batch!.add([[MemberJob, { n: 10 }]]).catch((error: unknown) => void thrown.push(error));
        keeps = true;
      });
      await ctx.work();
      expect(thrown).toHaveLength(1);
      expect((thrown[0] as Error).message).toContain('keeps no batches: its driver has no store for them.');
      expect(calls).toEqual(['action:lose']);
    });

    it('adds again when the member that added runs again', async () => {
      await using ctx = await setup();
      const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add-and-fail' }]]);

      actions.set('add-and-fail', async (job) => {
        await job.batch!.add([[MemberJob, { n: 10 }]]);
        if (job.attempt === 1) throw new Error('first attempt');
      });
      await ctx.work();
      expect(calls.filter((call) => call === 'member:10')).toHaveLength(2);
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ totalJobs: 3, pendingJobs: 0, finished: true });
    });
  });

  describe('the fake', () => {
    it('checks as the real queue does, runs the batch with work() and reads it with findBatch()', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      failing.add(1);
      const dispatched = await fake.batch(members(3), {
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });

      expect(await fake.findBatch(dispatched.id)).toMatchObject({ totalJobs: 3, pendingJobs: 3 });
      expect(fake.dispatchedBatches()).toEqual([dispatched]);
      await fake.work();
      expect(calls).toEqual(['member:0', 'member:1', 'catch:a', 'finally:a']);
      expect(await fake.findBatch(dispatched.id)).toMatchObject({ cancelled: true, failedJobIds: [dispatched.jobIds[1]] });
      expect(await fake.findBatch('nope')).toBeUndefined();
      await expect(fake.batch([] as never)).rejects.toThrow('batch() needs at least one job.');
      await expect(fake.batch(members(1), { catch: [ElsewhereJob, {}] })).rejects.toThrow(/one connection/);
      await expect(fake.findBatch(dispatched.id, { connection: 'nowhere' })).rejects.toThrow(/not configured/);
      expect(fake.dispatchedBatches()).toHaveLength(1);
    });

    it('cancels a batch with the real rules, and refuses a connection that is not configured', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const dispatched = await fake.batch(members(2), { then: [ThenJob, { tag: 'a' }], finally: [FinallyJob, { tag: 'a' }] });

      expect(await fake.cancelBatch('nope')).toBe(false);
      expect(await fake.cancelBatch(dispatched.id)).toBe(true);
      expect(await fake.cancelBatch(dispatched.id)).toBe(false);
      await expect(fake.cancelBatch(dispatched.id, { connection: 'nowhere' })).rejects.toThrow(/not configured/);
      await fake.work();
      expect(calls).toEqual(['finally:a']);
      expect(await fake.findBatch(dispatched.id)).toMatchObject({ cancelled: true, finished: true });
    });

    it('cancels nothing on the sync connection', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);

      expect(await fake.cancelBatch(crypto.randomUUID())).toBe(false);
    });

    it('lets a member add a class that names the default connection, which work() runs on a name of its own', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const dispatched = await fake.batch([[ActionMemberJob, { name: 'add' }]], { then: [ThenJob, { tag: 'a' }] });

      actions.set('add', (job) => job.batch!.add([[DefaultNamedJob, {}]]));
      await fake.work();
      expect(calls).toEqual(['action:add', 'default-named', 'then:a']);
      expect(await fake.findBatch(dispatched.id)).toMatchObject({ totalJobs: 2, finished: true });
    });

    it('refuses a class pinned to another connection than the batch lives on, as the real queue does', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const fake = new QueueFake(ctx.application.container);
      const dispatched = await fake.batch([[ActionMemberJob, { name: 'add' }]]);

      actions.set('add', (job) => job.batch!.add([[ElsewhereJob, {}]]).catch((error: unknown) => void thrown.push(error)));
      await fake.work();
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toBe(
        'test.elsewhere runs on the queue connection "other-x", but the batch lives on "batch-x": a batch keeps its jobs on one connection.',
      );
      expect(await fake.findBatch(dispatched.id)).toMatchObject({ totalJobs: 1, finished: true });
    });

    it('lets a member add jobs to its batch when work() runs it', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const dispatched = await fake.batch([[ActionMemberJob, { name: 'add' }]], { then: [ThenJob, { tag: 'a' }] });

      actions.set('add', (job) => job.batch!.add([[MemberJob, { n: 10 }]]));
      await fake.work();
      expect(calls).toEqual(['action:add', 'member:10', 'then:a']);
      expect(await fake.findBatch(dispatched.id)).toMatchObject({ totalJobs: 2, pendingJobs: 0, finished: true });
    });

    it('takes a batch on the sync connection, records it and runs it in work(), and keeps it out of findBatch() as the real queue does', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);

      calls.length = 0;
      const dispatched = await fake.batch(members(2), { then: [ThenJob, { tag: 's' }] });

      expect(calls).toEqual([]);
      fake
        .assertBatched((batch) => batch.id === dispatched.id && batch.connection === 'sync' && batch.jobs.length === 2)
        .assertBatchCount(1);
      await fake.work();
      expect(calls).toEqual(['member:0', 'member:1', 'then:s']);
      expect(await fake.findBatch(dispatched.id)).toBeUndefined();
      expect(await fake.cancelBatch(dispatched.id)).toBe(false);
    });

    it('refuses a batch on the sync connection for a transaction you began yourself, as the real queue does', async () => {
      await using ctx = await setup({ database: true, env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);
      const connections = ctx.application.container.make(Connections);

      await expect(
        connections
          .get()
          .transaction()
          .execute((trx) => (fake.using(trx) as QueueFake).batch(members(1))),
      ).rejects.toThrow(/cannot run a batch or flow for a transaction you began yourself/);
      fake.assertNothingBatched();
    });

    it('creates the batch inside a transaction only with the commit', async () => {
      await using ctx = await setup({ database: true });
      const fake = new QueueFake(ctx.application.container);
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await fake.batch(members(1));
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(fake.dispatchedBatches()).toEqual([]);
      expect(fake.pending()).toEqual([]);
      await connections.transaction(() => fake.batch(members(1)));
      expect(fake.dispatchedBatches()).toHaveLength(1);
      expect(fake.pending()).toHaveLength(1);
    });

    it('lists a batch with its jobs, options and continuations as dispatched, and not among dispatched()', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      expect(fake.batches()).toEqual([]);
      const dispatched = await fake.batch(members(2), {
        name: 'import',
        delay: 30,
        priority: 0,
        queue: 'imports',
        allowFailures: true,
        then: [ThenJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'c' }],
      });
      const [listed, ...others] = fake.batches();

      expect(others).toEqual([]);
      expect(listed).toMatchObject({
        id: dispatched.id,
        name: 'import',
        allowFailures: true,
        queue: 'imports',
        connection: ctx.application.container.make(QueueConnections).default,
        catch: undefined,
      });
      expect(
        listed!.jobs.map(({ job, payload, id, queue, delaySeconds }) => ({ job, payload, id, queue, delaySeconds })),
      ).toEqual([
        { job: MemberJob, payload: { n: 0 }, id: dispatched.jobIds[0], queue: 'imports', delaySeconds: 30 },
        { job: MemberJob, payload: { n: 1 }, id: dispatched.jobIds[1], queue: 'imports', delaySeconds: 30 },
      ]);
      expect(listed!.then).toMatchObject({ job: ThenJob, payload: { tag: 'a' }, delaySeconds: 0, chain: [], unique: undefined });
      expect(listed!.finally).toMatchObject({ job: FinallyJob, payload: { tag: 'c' } });
      expect(listed!.then!.id).not.toBe(listed!.finally!.id);
      expect(fake.dispatched(MemberJob)).toEqual([]);
      expect(fake.dispatched(ThenJob)).toEqual([]);
    });

    it('gives a batch the defaults: no name, a failure cancels it, the queue of its connection, no continuation', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      await fake.batch(members(1));
      expect(fake.batches()[0]).toMatchObject({
        name: undefined,
        allowFailures: false,
        then: undefined,
        catch: undefined,
        finally: undefined,
        queue: 'default',
      });
    });

    it('asserts a batch was dispatched, and names what was batched when it was not', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      expect(() => fake.assertBatched()).toThrow(AssertionError);
      expect(() => fake.assertBatched()).toThrow('Expected a batch to be dispatched. Batched: nothing.');
      await fake.batch(members(2), { name: 'first' });
      await fake.batch([[ThenJob, { tag: 'x' }]]);
      expect(fake.assertBatched()).toBe(fake);
      fake
        .assertBatched((batch) => batch.name === 'first')
        .assertBatched((batch) => batch.jobs.length === 1 && batch.jobs[0]!.job === ThenJob);
      expect(() => fake.assertBatched((batch) => batch.name === 'second')).toThrow(
        'Expected a batch matching the given test to be dispatched. Batched: "first" [MemberJob {"n":0}, MemberJob {"n":1}]; [ThenJob {"tag":"x"}].',
      );
    });

    it('asserts how many batches were dispatched, and that none was', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      fake.assertNothingBatched().assertBatchCount(0);
      expect(() => fake.assertBatchCount(1)).toThrow('Expected 1 batch to be dispatched, dispatched 0. Batched: nothing.');
      await fake.batch(members(1), { name: 'one' });
      fake.assertBatchCount(1);
      expect(() => fake.assertNothingBatched()).toThrow(
        'Expected no batch to be dispatched. Batched: "one" [MemberJob {"n":0}].',
      );
      expect(() => fake.assertBatchCount(2)).toThrow(
        'Expected 2 batches to be dispatched, dispatched 1. Batched: "one" [MemberJob {"n":0}].',
      );
      await fake.batch(members(1));
      fake.assertBatchCount(2);
      expect(() => fake.assertBatchCount(1)).toThrow(/^Expected 1 batch to be dispatched, dispatched 2\./);
    });

    it('lists a flow with its parent, children and nested flows as dispatched, and not among dispatched()', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const node = fake.flowNode(ThenJob, { tag: 'inner' }, members(1), { name: 'inner', onChildFailure: 'continue' });
      const sent = await fake.flow(ThenJob, { tag: 'outer' }, members(2), { name: 'outer', delay: 10, flows: [node] });
      const [listed, ...others] = fake.flows();

      expect(others).toEqual([]);
      expect(listed).toMatchObject({
        id: sent.id,
        name: 'outer',
        onChildFailure: 'fail',
        parent: { job: ThenJob, payload: { tag: 'outer' }, id: sent.jobId, delaySeconds: 0 },
      });
      expect(listed!.children.map(({ job, payload, id, delaySeconds }) => ({ job, payload, id, delaySeconds }))).toEqual([
        { job: MemberJob, payload: { n: 0 }, id: sent.childIds[0], delaySeconds: 10 },
        { job: MemberJob, payload: { n: 1 }, id: sent.childIds[1], delaySeconds: 10 },
      ]);
      expect(listed!.flows).toHaveLength(1);
      expect(listed!.flows[0]).toMatchObject({
        id: sent.flows[0]!.id,
        name: 'inner',
        onChildFailure: 'continue',
        parent: { payload: { tag: 'inner' }, id: sent.flows[0]!.jobId },
        flows: [],
      });
      expect(listed!.flows[0]!.children.map(({ id }) => id)).toEqual(sent.flows[0]!.childIds);
      expect(fake.dispatched(ThenJob)).toEqual([]);
      expect(fake.dispatched(MemberJob)).toEqual([]);
    });

    it('asserts a flow with a parent was dispatched, also a nested one, and names the parents of the flows when it was not', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      expect(() => fake.assertFlowDispatched(ThenJob)).toThrow(
        'Expected a flow with the parent ThenJob (test.then) to be dispatched. Flows: nothing.',
      );
      const node = fake.flowNode(CatchJob, { tag: 'inner' }, members(1));

      await fake.flow(ThenJob, { tag: 'outer' }, members(2), { flows: [node] });
      expect(fake.assertFlowDispatched(ThenJob)).toBe(fake);
      fake
        .assertFlowDispatched(ThenJob, (flow) => flow.children.length === 2)
        .assertFlowDispatched(CatchJob)
        .assertFlowDispatched(CatchJob, (flow) => flow.children.length === 1);
      expect(() => fake.assertFlowDispatched(FinallyJob)).toThrow(
        'Expected a flow with the parent FinallyJob (test.finally) to be dispatched. Flows: ThenJob {"tag":"outer"}; CatchJob {"tag":"inner"}.',
      );
      expect(() => fake.assertFlowDispatched(ThenJob, (flow) => flow.children.length === 5)).toThrow(
        'Expected a flow with the parent ThenJob (test.then) matching the given test to be dispatched. Flows: ThenJob {"tag":"outer"}; CatchJob {"tag":"inner"}.',
      );
      // A child is no parent.
      expect(() => fake.assertFlowDispatched(MemberJob)).toThrow(/^Expected a flow with the parent MemberJob/);
    });

    it('records a batch and a flow inside a transaction with the commit, and none after a rollback', async () => {
      await using ctx = await setup({ database: true });
      const fake = new QueueFake(ctx.application.container);
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await fake.batch(members(1));
          await fake.flow(ThenJob, { tag: 'a' }, members(1));
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      fake.assertNothingBatched();
      expect(fake.flows()).toEqual([]);
      await connections.transaction(async () => {
        await fake.batch(members(1));
        await fake.flow(ThenJob, { tag: 'a' }, members(1));
        // Nothing is recorded before the commit.
        fake.assertNothingBatched();
        expect(fake.flows()).toEqual([]);
      });
      fake.assertBatchCount(1).assertFlowDispatched(ThenJob);
      expect(fake.batches()[0]!.jobs[0]!.inTransaction).toBe(true);
      expect(fake.flows()[0]!.children[0]!.inTransaction).toBe(true);
    });

    it('records the queue, connection, priority and delay of each job of a batch as the queue gives them', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      await fake.batch(
        [
          [OtherQueueMemberJob, {}],
          [DefaultNamedJob, {}],
        ],
        {
          priority: 3,
          delay: 5,
          then: [OtherQueueMemberJob, {}],
          catch: [MemberJob, { n: 1 }],
          finally: [DefaultNamedJob, {}],
        },
      );
      const [plain] = fake.batches();
      const view = (entry: DispatchedJob | undefined) =>
        entry && { queue: entry.queue, connection: entry.connection, priority: entry.priority, delaySeconds: entry.delaySeconds };

      // A member runs on its class's queue, a job without one on the connection's; the connection is the one a class names.
      expect(plain!.jobs.map(view)).toEqual([
        { queue: 'own', connection: 'batch-x', priority: 3, delaySeconds: 5 },
        { queue: undefined, connection: 'batch-x', priority: 3, delaySeconds: 5 },
      ]);
      // A continuation waits for the batch: no delay of its own.
      expect([plain!.then, plain!.catch, plain!.finally].map(view)).toEqual([
        { queue: 'own', connection: 'batch-x', priority: 3, delaySeconds: 0 },
        { queue: undefined, connection: 'batch-x', priority: 3, delaySeconds: 0 },
        { queue: undefined, connection: 'batch-x', priority: 3, delaySeconds: 0 },
      ]);
      expect(plain).toMatchObject({ connection: 'batch-x', queue: 'default' });

      await fake.batch(
        [
          [OtherQueueMemberJob, {}],
          [MemberJob, { n: 1 }],
        ],
        { queue: 'bulk', then: [OtherQueueMemberJob, {}], catch: [MemberJob, { n: 2 }] },
      );
      const [, named] = fake.batches();

      // The queue option wins for a member; a continuation keeps its class's queue before the option.
      expect(named!.jobs.map(view)).toMatchObject([{ queue: 'bulk' }, { queue: 'bulk' }]);
      expect([named!.then, named!.catch].map(view)).toMatchObject([{ queue: 'own' }, { queue: 'bulk' }]);
      expect(named).toMatchObject({ queue: 'bulk' });
    });

    it("records the same for a flow: its parent on its class's queue before the option, its children on the option first", async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const node = fake.flowNode(
        OtherQueueMemberJob,
        {},
        [
          [MemberJob, { n: 5 }],
          [OtherQueueMemberJob, {}],
        ],
        { name: 'inner' },
      );

      await fake.flow(
        OtherQueueMemberJob,
        {},
        [
          [MemberJob, { n: 1 }],
          [OtherQueueMemberJob, {}],
          [DefaultNamedJob, {}],
        ],
        { priority: 2, delay: 7, queue: 'bulk', flows: [node] },
      );
      const [flow] = fake.flows();
      const view = (entry: DispatchedJob) => ({
        queue: entry.queue,
        connection: entry.connection,
        priority: entry.priority,
        delaySeconds: entry.delaySeconds,
      });

      expect(view(flow!.parent)).toEqual({ queue: 'own', connection: 'batch-x', priority: 2, delaySeconds: 0 });
      expect(flow!.children.map(view)).toEqual([
        { queue: 'bulk', connection: 'batch-x', priority: 2, delaySeconds: 7 },
        { queue: 'bulk', connection: 'batch-x', priority: 2, delaySeconds: 7 },
        { queue: 'bulk', connection: 'batch-x', priority: 2, delaySeconds: 7 },
      ]);
      expect(flow).toMatchObject({ connection: 'batch-x', queue: 'bulk' });
      const inner = flow!.flows[0]!;

      expect(view(inner.parent)).toEqual({ queue: 'own', connection: 'batch-x', priority: 2, delaySeconds: 0 });
      expect(inner.children.map(view)).toEqual([
        { queue: 'bulk', connection: 'batch-x', priority: 2, delaySeconds: 7 },
        { queue: 'bulk', connection: 'batch-x', priority: 2, delaySeconds: 7 },
      ]);
      expect(inner).toMatchObject({ connection: 'batch-x', queue: 'bulk' });

      await fake.flow(ThenJob, { tag: 'p' }, [[MemberJob, { n: 2 }]]);
      expect(fake.flows()[1]).toMatchObject({
        queue: 'default',
        parent: { queue: undefined, priority: 0 },
        children: [{ queue: undefined, priority: 0, delaySeconds: 0 }],
      });
    });

    it('records the ids the jobs of a batch and of a flow run with, continuations and parents included', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      failing.add(1);
      await fake.batch(members(2), {
        allowFailures: true,
        then: [ThenJob, { tag: 'a' }],
        catch: [CatchJob, { tag: 'a' }],
        finally: [FinallyJob, { tag: 'a' }],
      });
      await fake.work();
      const [batch] = fake.batches();

      expect(batch!.jobs.map(({ id }) => id)).toEqual([ranWith.get('member:0'), ranWith.get('member:1')]);
      expect(batch!.catch!.id).toBe(ranWith.get('catch:a'));
      expect(batch!.finally!.id).toBe(ranWith.get('finally:a'));
      expect(batch!.then!.id).not.toBe(batch!.catch!.id);
      // `then` waits for a batch without a failure: run one more that has none.
      ranWith.clear();
      failing.clear();
      await fake.batch(members(1), { then: [ThenJob, { tag: 'b' }] });
      await fake.work();
      expect(fake.batches()[1]!.then!.id).toBe(ranWith.get('then:b'));

      ranWith.clear();
      const node = fake.flowNode(ThenJob, { tag: 'inner' }, [[MemberJob, { n: 7 }]]);

      await fake.flow(ThenJob, { tag: 'outer' }, [[MemberJob, { n: 6 }]], { flows: [node] });
      await fake.work();
      const [flow] = fake.flows();

      expect(flow!.parent.id).toBe(ranWith.get('then:outer'));
      expect(flow!.children[0]!.id).toBe(ranWith.get('member:6'));
      expect(flow!.flows[0]!.parent.id).toBe(ranWith.get('then:inner'));
      expect(flow!.flows[0]!.children[0]!.id).toBe(ranWith.get('member:7'));
    });

    it('finds a flow by the parent of a nested flow two levels down', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const deep = fake.flowNode(FinallyJob, { tag: 'deep' }, members(1));
      const middle = fake.flowNode(CatchJob, { tag: 'middle' }, members(1), { flows: [deep] });

      await fake.flow(ThenJob, { tag: 'top' }, members(1), { flows: [middle] });
      expect(fake.flows()).toHaveLength(1);
      fake
        .assertFlowDispatched(FinallyJob)
        .assertFlowDispatched(FinallyJob, (flow) => flow.flows.length === 0 && flow.parent.payload !== undefined);
      expect(() => fake.assertFlowDispatched(FinallyJob, (flow) => flow.flows.length === 1)).toThrow(
        'Expected a flow with the parent FinallyJob (test.finally) matching the given test to be dispatched. Flows: ThenJob {"tag":"top"}; CatchJob {"tag":"middle"}; FinallyJob {"tag":"deep"}.',
      );
    });

    // Only the database driver writes into a transaction; on the other kinds both sides refuse `using(trx)` (dispatch-parity.test.ts).
    it.runIf(kind === 'sqlite' || kind === 'pgsql')(
      'records through queue.using(trx) of connections.transaction() with the commit, as in-transaction jobs, and none after a rollback',
      async () => {
        await using ctx = await setup({ database: true });
        const fake = new QueueFake(ctx.application.container);
        const connections = ctx.application.container.make(Connections);

        class Rollback extends Error {}
        await expect(
          connections.transaction(async (trx) => {
            await (fake.using(trx) as QueueFake).batch(members(1));
            await (fake.using(trx) as QueueFake).flow(ThenJob, { tag: 'a' }, members(1));
            throw new Rollback();
          }),
        ).rejects.toBeInstanceOf(Rollback);
        fake.assertNothingBatched();
        expect(fake.flows()).toEqual([]);
        await connections.transaction(async (trx) => {
          await (fake.using(trx) as QueueFake).batch(members(1), { then: [ThenJob, { tag: 'a' }] });
          await (fake.using(trx) as QueueFake).flow(ThenJob, { tag: 'a' }, members(1));
          fake.assertNothingBatched();
          expect(fake.flows()).toEqual([]);
        });
        fake.assertBatchCount(1).assertFlowDispatched(ThenJob);
        const [batch] = fake.batches();

        expect(
          [...batch!.jobs, batch!.then!, fake.flows()[0]!.parent, ...fake.flows()[0]!.children].map(
            (entry) => entry.inTransaction,
          ),
        ).toEqual([true, true, true, true]);
      },
    );

    it('refuses job.batch.add() inside connections.transaction() in the context of a job tested on its own', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);
      const job = fakeJobContext({ batch: { id: crypto.randomUUID() } });

      await expect(connections.transaction(() => job.batch!.add(members(1)))).rejects.toThrow(
        'job.batch.add() queues its jobs at once, so it cannot run inside connections.transaction()',
      );
      expect(job.added).toEqual([]);
    });

    describe('the negative assertions see what batches and flows queued', () => {
      /** Each way a batch or flow queues a job: what it queues, and how the message says so. */
      const ways: readonly (readonly [string, (fake: QueueFake) => Promise<unknown>, JobClass, string])[] = [
        ['a member of a batch', (fake) => fake.batch([[ThenJob, { tag: 'm' }]]), ThenJob, 'as a member of batch '],
        [
          'the then of a batch',
          (fake) => fake.batch(members(1), { then: [ThenJob, { tag: 'm' }] }),
          ThenJob,
          'as the then of batch ',
        ],
        [
          'the catch of a batch',
          (fake) => fake.batch(members(1), { catch: [ThenJob, { tag: 'm' }] }),
          ThenJob,
          'as the catch of batch ',
        ],
        [
          'the finally of a batch',
          (fake) => fake.batch(members(1), { finally: [ThenJob, { tag: 'm' }] }),
          ThenJob,
          'as the finally of batch ',
        ],
        ['the parent of a flow', (fake) => fake.flow(ThenJob, { tag: 'm' }, members(1)), ThenJob, 'as the parent of flow '],
        [
          'a child of a flow',
          (fake) => fake.flow(FinallyJob, { tag: 'p' }, [[ThenJob, { tag: 'm' }]]),
          ThenJob,
          'as a child of flow ',
        ],
        [
          'a child of a nested flow',
          (fake) =>
            fake.flow(FinallyJob, { tag: 'p' }, members(1), {
              flows: [fake.flowNode(CatchJob, { tag: 'n' }, [[ThenJob, { tag: 'm' }]])],
            }),
          ThenJob,
          'as a child of flow ',
        ],
        [
          'a child of a flow nested two levels down',
          (fake) =>
            fake.flow(FinallyJob, { tag: 'p' }, members(1), {
              flows: [
                fake.flowNode(CatchJob, { tag: 'n' }, members(1), {
                  flows: [fake.flowNode(FinallyJob, { tag: 'd' }, [[ThenJob, { tag: 'm' }]])],
                }),
              ],
            }),
          ThenJob,
          'as a child of flow ',
        ],
        [
          'the parent of a flow nested two levels down',
          (fake) =>
            fake.flow(FinallyJob, { tag: 'p' }, members(1), {
              flows: [
                fake.flowNode(CatchJob, { tag: 'n' }, members(1), { flows: [fake.flowNode(ThenJob, { tag: 'm' }, members(1))] }),
              ],
            }),
          ThenJob,
          'as the parent of flow ',
        ],
        [
          'the parent of a nested flow',
          (fake) =>
            fake.flow(FinallyJob, { tag: 'p' }, members(1), { flows: [fake.flowNode(ThenJob, { tag: 'm' }, members(1))] }),
          ThenJob,
          'as the parent of flow ',
        ],
      ];

      it.each(ways)(
        'fails assertNothingDispatched(), assertNotDispatched() and assertDispatchedTimes(Job, 0) for %s, and names how',
        async (_name, queue, job, how) => {
          await using ctx = await setup();
          const fake = new QueueFake(ctx.application.container);

          fake.assertNothingDispatched().assertNotDispatched(job).assertDispatchedTimes(job, 0);
          await queue(fake);
          const message = (check: () => unknown) => {
            try {
              check();
            } catch (error) {
              expect(error).toBeInstanceOf(AssertionError);

              return (error as Error).message;
            }

            throw new Error('the assertion passed');
          };

          expect(message(() => fake.assertNothingDispatched())).toMatch(
            new RegExp(
              `^Expected no job to be dispatched\\. Dispatched: .*ThenJob \\{"tag":"m"\\} \\(queued ${how}[0-9a-f-]{36}\\)`,
            ),
          );
          expect(message(() => fake.assertNotDispatched(job))).toMatch(
            new RegExp(
              `^Expected no ThenJob \\(test\\.then\\) to be dispatched, found 1: \\{"tag":"m"\\} \\(queued ${how}[0-9a-f-]{36}\\)\\.$`,
            ),
          );
          expect(message(() => fake.assertDispatchedTimes(job, 0))).toMatch(
            new RegExp(
              `^Expected 0 × ThenJob \\(test\\.then\\), dispatched 0, but 1 queued in a batch or flow: \\{"tag":"m"\\} \\(queued ${how}[0-9a-f-]{36}\\)\\.$`,
            ),
          );
          // The positive ones still see single dispatches only.
          expect(fake.dispatched(job)).toEqual([]);
          expect(() => fake.assertDispatched(job)).toThrow(AssertionError);
          expect(() => fake.assertDispatchedTimes(job, 1)).toThrow(AssertionError);
        },
      );

      it('counts a single dispatch for assertDispatchedTimes(Job, 1) and not a job a batch queued, while 0 names the batch', async () => {
        await using ctx = await setup();
        const fake = new QueueFake(ctx.application.container);

        await fake.dispatch(ThenJob, { tag: 'solo' });
        await fake.batch([[ThenJob, { tag: 'm' }]]);
        fake.assertDispatchedTimes(ThenJob, 1);
        expect(() => fake.assertDispatchedTimes(ThenJob, 2)).toThrow(/^Expected 2 × ThenJob \(test\.then\), dispatched 1\./);
        expect(() => fake.assertDispatchedTimes(ThenJob, 0)).toThrow(/^Expected 0 × ThenJob \(test\.then\), dispatched 1\./);
        expect(() => fake.assertNotDispatched(ThenJob, { tag: 'm' })).toThrow(
          /found 1: \{"tag":"m"\} \(queued as a member of batch [0-9a-f-]{36}\)\.$/,
        );
        fake.assertNotDispatched(ThenJob, { tag: 'zzz' });
        const batched = new QueueFake(ctx.application.container);

        await batched.batch([[ThenJob, { tag: 'm' }]]);
        expect(() => batched.assertDispatchedTimes(ThenJob, 0)).toThrow(
          /^Expected 0 × ThenJob \(test\.then\), dispatched 0, but 1 queued in a batch or flow: \{"tag":"m"\} \(queued as a member of batch [0-9a-f-]{36}\)\.$/,
        );
        expect(() => batched.assertDispatchedTimes(ThenJob, 1)).toThrow(/^Expected 1 × ThenJob \(test\.then\), dispatched 0\./);
      });

      it('applies the payload part, a match function and the queue filter of assertNotDispatched() to what batches queued', async () => {
        await using ctx = await setup();
        const fake = new QueueFake(ctx.application.container);

        await fake.batch([[OtherQueueMemberJob, {}]], { delay: 30 });
        await fake.batch(members(2));
        fake
          .assertNotDispatched(MemberJob, { n: 5 })
          .assertNotDispatched(MemberJob, (payload) => payload.n > 5)
          .assertNotDispatched(MemberJob, undefined, { queue: 'own' })
          .assertNotDispatched(OtherQueueMemberJob, undefined, { queue: 'default' });
        expect(() => fake.assertNotDispatched(MemberJob, { n: 1 })).toThrow(
          'Expected no MemberJob (test.member) matching the given payload to be dispatched, found 1: {"n":1} (queued as a member of batch ',
        );
        expect(() => fake.assertNotDispatched(MemberJob, (payload) => payload.n === 0)).toThrow(
          /found 1: \{"n":0\} \(queued as a member of batch/,
        );
        expect(() => fake.assertNotDispatched(OtherQueueMemberJob, undefined, { queue: 'own', delay: 30 })).toThrow(
          /^Expected no OtherQueueMemberJob \(test\.other-queue-member\) on the queue "own" and with a delay of 30 s to be dispatched, found 1: \{\} \(queued as a member of batch /,
        );
        expect(() => fake.assertDispatchedTimes(MemberJob, 0, { n: 0 })).toThrow(
          /^Expected 0 × MemberJob \(test\.member\), dispatched 0, but 1 queued in a batch or flow: \{"n":0\} \(queued as a member of batch /,
        );
        fake.assertDispatchedTimes(MemberJob, 0, { n: 9 });
      });

      it('fails assertNothingDispatched() for a handler that queues a batch where a single job was expected', async () => {
        await using ctx = await setup();
        const fake = new QueueFake(ctx.application.container);

        // The refusal path of the webhook recipe: nothing queued. A handler that batches its work instead of dispatching one job is not nothing.
        fake.assertNothingDispatched();
        await fake.batch([[MemberJob, { n: 1 }]], { name: 'receipts' });
        expect(() => fake.assertNothingDispatched()).toThrow(
          /^Expected no job to be dispatched\. Dispatched: MemberJob \{"n":1\} \(queued as a member of batch [0-9a-f-]{36}\)\.$/,
        );
        fake.assertBatched((batch) => batch.name === 'receipts');
      });

      it('lists dispatches and queued jobs together in assertNothingDispatched()', async () => {
        await using ctx = await setup();
        const fake = new QueueFake(ctx.application.container);

        await fake.dispatch(FinallyJob, { tag: 'solo' });
        await fake.batch(members(1));
        expect(() => fake.assertNothingDispatched()).toThrow(
          /^Expected no job to be dispatched\. Dispatched: FinallyJob \{"tag":"solo"\}; MemberJob \{"n":0\} \(queued as a member of batch [0-9a-f-]{36}\)\.$/,
        );
      });
    });

    it('keeps no record of a batch or flow the real checks refuse', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      await expect(fake.batch([] as never)).rejects.toThrow(QueueError);
      await expect(fake.batch(members(1), { catch: [ElsewhereJob, {}] })).rejects.toThrow(/one connection/);
      await expect(fake.flow(ThenJob, { tag: 1 } as never, members(1))).rejects.toThrow(
        'The payload of test.then does not match its schema: ',
      );
      fake.assertNothingBatched();
      expect(fake.flows()).toEqual([]);
    });
  });
});

describe('a batch as an app sees it', () => {
  const stored = {
    v: 1,
    id: crypto.randomUUID(),
    kind: 'batch' as const,
    totalJobs: 300,
    pendingJobs: 1,
    failedJobs: 0,
    failedJobIds: [],
    allowFailures: false,
    createdAt: 5,
  };

  it('rounds the progress down, so 100 means every job is processed', () => {
    expect(toBatch(stored)).toMatchObject({
      processedJobs: 299,
      progress: 99,
      finished: false,
      cancelled: false,
      name: undefined,
      cancelledAt: undefined,
      finishedAt: undefined,
    });
    expect(toBatch({ ...stored, pendingJobs: 0, finishedAt: 9 })).toMatchObject({ progress: 100, finished: true, finishedAt: 9 });
    expect(toBatch({ ...stored, totalJobs: 0, pendingJobs: 0 }).progress).toBe(100);
    expect(toBatch({ ...stored, cancelledAt: 7, name: 'x', failedJobs: 1, failedJobIds: ['a'] })).toMatchObject({
      cancelled: true,
      cancelledAt: 7,
      name: 'x',
      failedJobIds: ['a'],
    });
  });

  it('copies the ids of the failed jobs', () => {
    const ids = ['a'];
    const batch = toBatch({ ...stored, failedJobs: 1, failedJobIds: ids });

    ids.push('b');
    expect(batch.failedJobIds).toEqual(['a']);
  });
});

// The database driver of the app itself: with `QUEUE_DRIVER=database` it joins the transaction of `connections.transaction()`, so the batch is part of it.
// On MySQL (when MARMEON_TEST_MYSQL_URL is set) the app selects it with `DB_DRIVER=mysql`, as in reliability.test.ts.
describe.each([...databaseKinds, ...(process.env.MARMEON_TEST_MYSQL_URL === undefined ? [] : (['mysql'] as const))])(
  "batches on the app's own %s database queue",
  (kind) => {
    async function setup(batches: boolean) {
      calls.length = 0;
      queuedEvents.length = 0;
      const { target, drop } = await freshTarget(kind, { batches, priorities: true });
      const name = 'database';
      const { logger, lines } = recorder();
      const application = await createApplication(
        {
          root: tempDir('marmeon-queue-batches-'),
          discover: false,
          providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
          modules: [{ name: 'test', jobs: JOBS }],
        },
        {
          env: { APP_KEY: KEY, NODE_ENV: 'test', ...targetEnv(target as SharedTarget) },
          override: (container) => container.instance(Logger, logger),
        },
      );
      const connections = application.container.make(QueueConnections);

      return {
        application,
        lines,
        queue: application.container.make(Queue),
        driver: connections.driver(name),
        work: () => connections.worker(name, 10).run({ queues: ['default'], stopWhenEmpty: true }),
        [Symbol.asyncDispose]: async () => {
          await application[Symbol.asyncDispose]();
          await drop();
        },
      };
    }

    it('creates the batch and its jobs with the commit of the transaction, and keeps nothing after a rollback', async () => {
      await using ctx = await setup(true);
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      let rolledBack: string | undefined;

      await expect(
        connections.transaction(async () => {
          rolledBack = (await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] })).id;
          // Part of the transaction: it sees its batch and its jobs.
          expect(await ctx.queue.findBatch(rolledBack)).toMatchObject({ totalJobs: 2 });
          expect(await ctx.queue.size('default')).toBe(2);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await ctx.queue.findBatch(rolledBack!)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(0);
      let committed: string | undefined;

      await connections.transaction(async () => {
        committed = (await ctx.queue.batch(members(2), { then: [ThenJob, { tag: 'a' }] })).id;
      });
      expect(await ctx.queue.findBatch(committed!)).toMatchObject({ totalJobs: 2, pendingJobs: 2 });
      await ctx.work();
      expect(calls).toEqual(['member:0', 'member:1', 'then:a']);
    });

    it('creates a batch through a transaction the app began itself: visible inside, gone after a rollback, there after the commit, and no JobQueued', async () => {
      await using ctx = await setup(true);
      const db = ctx.application.container.make(Connections).get();

      class Rollback extends Error {}
      let rolledBack: string | undefined;

      await expect(
        db.transaction().execute(async (trx) => {
          const queue = ctx.queue.using(trx);

          rolledBack = (await queue.batch(members(2))).id;
          expect(await queue.findBatch(rolledBack)).toMatchObject({ totalJobs: 2 });
          expect(await queue.size('default')).toBe(2);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await ctx.queue.findBatch(rolledBack!)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(0);
      let committed: string | undefined;

      await db.transaction().execute(async (trx) => {
        committed = (await ctx.queue.using(trx).batch(members(2), { then: [ThenJob, { tag: 'a' }] })).id;
      });
      expect(await ctx.queue.findBatch(committed!)).toMatchObject({ totalJobs: 2, pendingJobs: 2 });
      expect(await ctx.queue.size('default')).toBe(2);
      // Nothing reports the end of a transaction the app began: no event, as for a dispatch.
      expect(queuedEvents).toEqual([]);
    });

    it('refuses cancelBatch() inside a transaction, with the savepoint of connections.transaction() and with using(trx), and the batch stays uncancelled', async () => {
      await using ctx = await setup(true);
      const connections = ctx.application.container.make(Connections);
      const db = connections.get();
      const dispatched = await ctx.queue.batch(members(2));

      await expect(connections.transaction(() => ctx.queue.cancelBatch(dispatched.id))).rejects.toBeInstanceOf(QueueError);
      await expect(db.transaction().execute((trx) => ctx.queue.using(trx).cancelBatch(dispatched.id))).rejects.toThrow(
        /cannot run inside a transaction/,
      );
      expect(await ctx.queue.findBatch(dispatched.id)).toMatchObject({ cancelled: false });
      expect(await ctx.queue.cancelBatch(dispatched.id)).toBe(true);
    });

    const noStore = (what: 'batches' | 'flows', rest = '') =>
      new RegExp(`cannot keep ${what} yet: the tables .*make:queue-table${rest}`, 's');

    it('says which migration to run when the tables are missing, for batch(), findBatch() and a worker that finds a member', async () => {
      await using ctx = await setup(false);
      await expect(ctx.queue.batch(members(1))).rejects.toThrow(noStore('batches'));
      await expect(ctx.queue.findBatch(crypto.randomUUID())).rejects.toThrow(noStore('batches'));
      await expect(ctx.queue.cancelBatch(crypto.randomUUID())).rejects.toThrow(
        noStore('batches', '.*There is no batch to cancel'),
      );
      expect(await ctx.queue.size('default')).toBe(0);
      // A member of a batch that a process with the tables queued: this one holds it and says why.
      const uuid = crypto.randomUUID();
      const now = Date.now();

      await ctx.driver.push(
        'default',
        JSON.stringify({
          v: 2,
          uuid,
          job: 'test.member',
          data: { n: 1 },
          tries: 1,
          backoff: [],
          dispatchedAt: now,
          availableAt: now,
          batch: { id: crypto.randomUUID(), member: uuid },
        }),
        0,
      );
      expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
      expect(calls).toEqual([]);
      expect(
        ctx.lines.some(
          (line) =>
            line.level === 'warn' &&
            line.message.startsWith('Holding test.member') &&
            /the tables .*make:queue-table/.test(line.message),
        ),
      ).toBe(true);
    });

    it('says which migration to run when the tables are missing, for flow() and a worker that finds the parent of a flow', async () => {
      await using ctx = await setup(false);
      await expect(ctx.queue.flow(ThenJob, { tag: 'p' }, [[MemberJob, { n: 1 }]] as const)).rejects.toThrow(noStore('flows'));
      expect(await ctx.queue.size('default')).toBe(0);
      // The parent of a flow that a process with the tables queued: this one holds it and says why.
      const uuid = crypto.randomUUID();
      const now = Date.now();

      await ctx.driver.push(
        'default',
        JSON.stringify({
          v: 2,
          uuid,
          job: 'test.then',
          data: { tag: 'p' },
          tries: 1,
          backoff: [],
          dispatchedAt: now,
          parentOf: crypto.randomUUID(),
        }),
        0,
      );
      expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
      expect(calls).toEqual([]);
      expect(
        ctx.lines.some(
          (line) =>
            line.level === 'warn' &&
            line.message.startsWith('Holding test.then') &&
            /keeps no flows: the tables .*make:queue-table/.test(line.message),
        ),
      ).toBe(true);
    });
  },
);
