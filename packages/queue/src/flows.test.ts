import { join } from 'node:path';
import { Clock, createApplication, listen, Logger, type ServiceProviderClass } from '@marmeon/core';
import { DatabaseServiceProvider, Connections } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { composingQueue, queueKindsAndMysql, silent, type QueueKind, type QueueUnderTest } from './__fixtures__/targets.ts';
import { FlowFailedError } from './batches.ts';
import { BatchRefusedError } from './driver.ts';
import { QueueRetryCommand } from './commands/failed.ts';
import { QueuePruneBatchesCommand } from './commands/prune-batches.ts';
import { QueueConnections } from './connections.ts';
import type { FailedJobStore, NewBatch, QueueComposition, QueueDriver, QueuedPush } from './driver.ts';
import { JobQueued } from './events.ts';
import { QueueFake } from './fake.ts';
import { fakeJobContext } from './fake-context.ts';
import {
  JobFailed,
  JobRegistry,
  JobResultError,
  Queue,
  QueueError,
  QueueServiceProvider,
  Worker,
  type ChildOutcome,
  type JobContext,
  type JobPayload,
} from './index.ts';
import { JobRunner } from './runner.ts';
import { cipherContext } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Flows: `queue.flow()` queues children and a parent that runs once the children ran. The worker tests run on every driver that keeps batches; a
// driver gets its flag here when its store passes the table of drivers/composition.test.ts.

/** Whether a driver offers `composition()` — the flag a driver's step turns on. */
const COMPOSES: Record<QueueKind | 'mysql', boolean> = { memory: true, sqlite: true, pgsql: true, redis: true, mysql: true };
// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`), through the driver of the database queue.
const kinds = queueKindsAndMysql.filter((kind) => COMPOSES[kind]);

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

const calls: string[] = [];
/** The charts (by `n`) that fail for good. */
const failing = new Set<number>();
/** The charts (by `n`) that fail their first attempt only. */
const flaky = new Set<number>();
/** What a parent saw when it ran, in order. */
const reports: { children: readonly ChildOutcome[]; charts: unknown[] }[] = [];
/** What a parent's `failed()` was told, in order. */
const failures: { error: Error; children: readonly ChildOutcome[] }[] = [];
/** What a test makes a parent do besides reading, by name. */
const actions = new Map<string, (job: JobContext, n?: number) => unknown>();
/** What an action threw, in order. */
const thrown: unknown[] = [];
/** What a job outside a flow saw. */
const probed: { children: readonly ChildOutcome[]; charts: unknown[] }[] = [];
/** What reading the charts threw in a parent. */
const readFailures: unknown[] = [];
/** What a parent of a nested flow saw when it ran, in order. */
const summaries: { children: readonly ChildOutcome[]; sections: unknown[]; charts: unknown[] }[] = [];
/** What `failed()` of the parents of a nested flow was told, in order. */
const nestedFailures: { job: 'section' | 'summary'; error: Error }[] = [];

class ChartJob {
  static readonly job = 'test.chart';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ size: v.number() });
  static readonly tries = 2;
  static readonly backoff = [5];
  async handle(payload: JobPayload<typeof ChartJob>, job: JobContext): Promise<{ size: number }> {
    calls.push(`chart:${payload.n}`);
    await actions.get('chart')?.(job, payload.n);
    if (flaky.has(payload.n) && job.attempt === 1) throw new Error(`chart ${payload.n} is flaky`);
    if (failing.has(payload.n)) job.fail(`chart ${payload.n} failed`);

    return { size: payload.n * 10 };
  }
}

/** Keeps a result of another shape and another name than a chart. */
class LabelJob {
  static readonly job = 'test.label';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ label: v.string() });
  handle(payload: JobPayload<typeof LabelJob>): { label: string } {
    calls.push(`label:${payload.n}`);

    return { label: `label-${payload.n}` };
  }
}

/** A child that keeps no result. */
class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({ n: v.number() });
  handle(payload: JobPayload<typeof PlainJob>): void {
    calls.push(`plain:${payload.n}`);
  }
}

/** The same name as `ChartJob`, a stricter result: what a later release of the class might ask for. */
class StrictChartJob {
  static readonly job = 'test.chart';
  static readonly schema = v.object({ n: v.number() });
  static readonly result = v.object({ size: v.pipe(v.number(), v.minValue(1000)) });
  handle(): { size: number } {
    return { size: 1000 };
  }
}

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ tag: v.string() });
  // More than one try: a parent whose claim expired comes back and must still run.
  static readonly tries = 3;
  async handle(payload: JobPayload<typeof ReportJob>, job: JobContext): Promise<void> {
    calls.push(`report:${payload.tag}`);
    const children = await job.children();
    let charts: unknown[] = [];

    try {
      charts = await job.childResults(ChartJob);
    } catch (error) {
      readFailures.push(error);
    }

    reports.push({ children, charts });
    await actions.get('report')?.(job);
  }

  async failed(_payload: unknown, error: Error, job: JobContext): Promise<void> {
    failures.push({ error, children: await job.children() });
  }
}

/** The parent of an inner flow: a child of the outer flow that keeps a result. */
class SectionJob {
  static readonly job = 'test.section';
  static readonly schema = v.object({ tag: v.string() });
  static readonly result = v.object({ total: v.number() });
  async handle(payload: JobPayload<typeof SectionJob>, job: JobContext): Promise<{ total: number }> {
    calls.push(`section:${payload.tag}`);
    await actions.get('section')?.(job);
    const sizes = await job.childResults(ChartJob);

    return { total: sizes.reduce((sum, chart) => sum + chart.size, 0) };
  }

  async failed(_payload: unknown, error: Error): Promise<void> {
    nestedFailures.push({ job: 'section', error });
  }
}

/** The parent of an outer flow whose children include the parent of an inner flow. */
class SummaryJob {
  static readonly job = 'test.summary';
  static readonly schema = v.object({ tag: v.string() });
  async handle(payload: JobPayload<typeof SummaryJob>, job: JobContext): Promise<void> {
    calls.push(`summary:${payload.tag}`);
    summaries.push({
      children: await job.children(),
      sections: await job.childResults(SectionJob),
      charts: await job.childResults(ChartJob),
    });
  }

  async failed(_payload: unknown, error: Error): Promise<void> {
    nestedFailures.push({ job: 'summary', error });
  }
}

/** A child that names its own queue. */
class OwnQueueChartJob {
  static readonly job = 'test.own-queue-chart';
  static readonly schema = v.object({ n: v.number() });
  static readonly queue = 'own-child';
  handle(): void {}
}

/** A parent of a nested flow that names its own queue. */
class OwnQueueSectionJob {
  static readonly job = 'test.own-queue-section';
  static readonly schema = v.object({});
  static readonly queue = 'own-section';
  handle(): void {}
}

/** A parent whose payload is kept encrypted. */
class SecretReportJob {
  static readonly job = 'test.secret-report';
  static readonly schema = v.object({ secret: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof SecretReportJob>): void {
    calls.push(`secret-report:${payload.secret}`);
  }
}

/** A child whose payload is kept encrypted. */
class SecretChartJob {
  static readonly job = 'test.secret-chart';
  static readonly schema = v.object({ secret: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof SecretChartJob>): void {
    calls.push(`secret-chart:${payload.secret}`);
  }
}

class OwnQueueReportJob {
  static readonly job = 'test.own-queue-report';
  static readonly schema = v.object({});
  static readonly queue = 'own';
  handle(): void {
    calls.push('own-queue-report');
  }
}

/** A job that is no parent: it reads what a parent reads. */
class ProbeJob {
  static readonly job = 'test.probe';
  static readonly schema = v.object({});
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    calls.push('probe');
    await actions.get('probe')?.(job);
    probed.push({ children: await job.children(), charts: await job.childResults(ChartJob) });
  }
}

class ElsewhereJob {
  static readonly job = 'test.elsewhere';
  static readonly schema = v.object({});
  static readonly connection = 'other-x';
  handle(): void {
    calls.push('elsewhere');
  }
}

class NotRegisteredJob {
  static readonly job = 'x'.repeat(256);
  static readonly schema = v.object({});
  handle(): void {}
}

/** Records every `JobQueued`. */
const queuedEvents: JobQueued[] = [];

class QueuedRecorder {
  handle(event: JobQueued): void {
    queuedEvents.push(event);
  }
}

const JOBS = [
  ChartJob,
  LabelJob,
  PlainJob,
  ReportJob,
  SectionJob,
  SummaryJob,
  OwnQueueChartJob,
  OwnQueueSectionJob,
  SecretReportJob,
  SecretChartJob,
  OwnQueueReportJob,
  ProbeJob,
  ElsewhereJob,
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

  Object.defineProperty(Package, 'name', { value: 'FlowsPackage' });

  return Package as unknown as ServiceProviderClass;
}

/** An app on the driver of `queue`, the clock of `queue` and a logger that keeps what it is told. */
async function boot(
  queue: QueueUnderTest,
  options: { driver?: QueueDriver; others?: Record<string, QueueDriver>; database?: boolean; env?: Record<string, string> } = {},
) {
  const { logger, lines } = recorder();
  const root = tempDir('marmeon-queue-flows-');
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
      modules: [{ name: 'test', jobs: JOBS, listeners: [listen(JobQueued, QueuedRecorder)] }],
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

/** The driver of `queue` with a store but no ordering by priority, as a custom driver may be. */
function withoutPriority(queue: QueueUnderTest): QueueDriver {
  return { ...withoutStore(queue), composition: () => queue.driver.composition!() };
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

/** A list of `length` with holes except at the given indexes: what `[a, , b]` makes. */
function sparse(length: number, filled: readonly (readonly [number, unknown])[] = []): unknown[] {
  const list: unknown[] = [];

  list.length = length;
  for (const [index, value] of filled) list[index] = value;

  return list;
}

const charts = (count: number) => Array.from({ length: count }, (_, n) => [ChartJob, { n }] as const);

describe.each(kinds)('flows on the %s queue', (kind) => {
  async function setup(
    options: {
      driver?: (queue: QueueUnderTest) => QueueDriver;
      others?: (queue: QueueUnderTest) => Record<string, QueueDriver>;
      database?: boolean;
      env?: Record<string, string>;
    } = {},
  ) {
    calls.length = 0;
    queuedEvents.length = 0;
    failing.clear();
    flaky.clear();
    reports.length = 0;
    failures.length = 0;
    actions.clear();
    thrown.length = 0;
    probed.length = 0;
    readFailures.length = 0;
    summaries.length = 0;
    nestedFailures.length = 0;
    const queue = await composingQueue(kind);

    queue.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(queue, {
      ...(options.driver ? { driver: options.driver(queue) } : {}),
      ...(options.others ? { others: options.others(queue) } : {}),
      ...(options.database ? { database: true } : {}),
      ...(options.env ? { env: options.env } : {}),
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

  it('runs the parent after three children and gives it their results in the order of the children, however they ended', async () => {
    await using ctx = await setup();
    // The first child needs a second attempt, 5 seconds later, so the children end in the order 1, 2, 0.
    flaky.add(0);
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3), { name: 'report' });

    expect(flow.childIds).toHaveLength(3);
    expect(flow.jobId).not.toBe(flow.id);
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({
      kind: 'flow',
      name: 'report',
      totalJobs: 3,
      pendingJobs: 3,
      allowFailures: false,
    });
    expect(await ctx.queue.size('default')).toBe(3);
    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(calls).toEqual(['chart:0', 'chart:1', 'chart:2']);
    expect(reports).toEqual([]);
    ctx.under.clock.travel({ seconds: 6 });
    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(calls).toEqual(['chart:0', 'chart:1', 'chart:2', 'chart:0', 'report:a']);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.charts).toEqual([{ size: 0 }, { size: 10 }, { size: 20 }]);
    expect(reports[0]!.children).toEqual(flow.childIds.map((id) => ({ id, job: 'test.chart', status: 'processed' })));
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, finished: true, cancelled: false });
    expect(await ctx.queue.size('default')).toBe(0);
    expect(await ctx.under.failed.all()).toEqual([]);
  });

  it('fails the parent without running it when a child fails: failed() runs with a FlowFailedError, failed_jobs holds it, and the other children are skipped', async () => {
    await using ctx = await setup();
    failing.add(0);
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3));

    expect(await ctx.work()).toMatchObject({ failed: 2 });
    // The parent never ran; the children after the failed one were skipped.
    expect(calls).toEqual(['chart:0']);
    expect(reports).toEqual([]);
    expect(failures).toHaveLength(1);
    const { error, children } = failures[0]!;

    expect(error).toBeInstanceOf(FlowFailedError);
    expect(error).toBeInstanceOf(QueueError);
    expect((error as FlowFailedError).failedJobIds).toEqual([flow.childIds[0]]);
    expect(error.message).toContain(flow.childIds[0]!);
    expect(error.message).toContain('test.report did not run');
    expect(children.map((child) => child.status)).toEqual(['failed', 'processed', 'processed']);
    const failed = await ctx.under.failed.all();

    expect(failed.map((entry) => entry.uuid).toSorted()).toEqual([flow.childIds[0]!, flow.jobId].toSorted());
    expect(failed.find((entry) => entry.uuid === flow.jobId)).toMatchObject({ job: 'test.report' });
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({
      cancelled: true,
      failedJobs: 1,
      failedJobIds: [flow.childIds[0]],
      pendingJobs: 1,
    });
    expect(await ctx.queue.size('default')).toBe(0);
  });

  it('runs the parent with a failed child under onChildFailure continue, and leaves the failed child out of the results', async () => {
    await using ctx = await setup();
    failing.add(1);
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3), { onChildFailure: 'continue' });

    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual(['chart:0', 'chart:1', 'chart:2', 'report:a']);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.children.map(({ id, status }) => [id, status])).toEqual([
      [flow.childIds[0], 'processed'],
      [flow.childIds[1], 'failed'],
      [flow.childIds[2], 'processed'],
    ]);
    expect(reports[0]!.charts).toEqual([{ size: 0 }, { size: 20 }]);
    expect(failures).toEqual([]);
    expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.childIds[1]]);
  });

  it('fails the parent without running it when the flow is cancelled, and names the cancel', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

    expect(await ctx.queue.cancelBatch(flow.id)).toBe(true);
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    // The children were skipped, the parent failed without a run.
    expect(calls).toEqual([]);
    expect(reports).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error).toBeInstanceOf(FlowFailedError);
    expect((failures[0]!.error as FlowFailedError).failedJobIds).toEqual([]);
    expect(failures[0]!.error.message).toContain('it was cancelled');
    expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, finished: true, pendingJobs: 0 });
  });

  it('does not run the parent of a flow that is gone, drops it and warns once for the flow', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

    expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 0 });
    // The parent waits on the queue; the flow is pruned before it is claimed.
    expect(await ctx.queue.size('default')).toBe(1);
    const store = await storeOf(ctx.under.driver);

    expect(await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 })).toMatchObject({
      batches: 1,
    });
    expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
    expect(calls).toEqual(['chart:0']);
    expect(reports).toEqual([]);
    expect(failures).toEqual([]);
    expect(await ctx.under.failed.all()).toEqual([]);
    expect(await ctx.queue.size('default')).toBe(0);
    expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes(`The flow ${flow.id}`))).toHaveLength(1);
  });

  describe('queue:prune-batches and a flow whose parent has not run', () => {
    const prune = async (ctx: Awaited<ReturnType<typeof setup>>, options: Record<string, unknown> = {}) => {
      const output = { success: () => {}, error: () => {}, warn: () => {}, line: () => {} };

      return new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x', ...options },
        output,
        spawn: async () => 0,
      } as never);
    };

    it('keeps the flow while the parent waits, lets the parent read its children, and removes the flow after --hours from the end of the parent', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

      expect(await ctx.work({ maxJobs: 2 })).toMatchObject({ failed: 0 });
      expect(await ctx.queue.size('default')).toBe(1);
      ctx.under.clock.travel(25 * 3600);
      expect(await prune(ctx)).toBe(0);
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      expect(calls).toContain('report:a');
      expect(reports[0]!.charts).toHaveLength(2);
      ctx.under.clock.travel(23 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      ctx.under.clock.travel(2 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });

    it('never removes a flow whose parent waits (a paused queue) in the default run, also with --failed-hours=0, but --unfinished does', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 0 });
      ctx.under.clock.travel(200 * 3600);
      await prune(ctx);
      await prune(ctx, { 'failed-hours': '0', hours: '0' });
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      await prune(ctx, { unfinished: '24', force: true });
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });

    it('keeps a cancelled flow whose parent is not claimed yet in the default run, and removes it with --cancelled', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.queue.cancelBatch(flow.id);
      ctx.under.clock.travel(200 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      await prune(ctx, { cancelled: '24', force: true });
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });

    it('removes a flow whose parent failed --failed-hours after the last failure, and after --hours from the end of a retried parent that then succeeded', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.queue.cancelBatch(flow.id);
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      ctx.under.clock.travel(167 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      ctx.under.clock.travel(2 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });

    it('moves the failure of a parent with each failure, and the end of a retried parent that succeeds takes over', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 0 });
      actions.set('report', () => {
        throw new Error('report failed');
      });
      // Three tries: the parent fails for good on its last attempt.
      await ctx.work();
      for (let guard = 0; guard < 5 && (await ctx.under.failed.all()).length === 0; guard++) {
        ctx.under.clock.travel(3600);
        await ctx.work();
      }

      expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
      ctx.under.clock.travel(100 * 3600);
      const entry = (await ctx.under.failed.find(flow.jobId))!;

      await ctx.under.driver.push('default', entry.payload, 0);
      await ctx.under.failed.forget(flow.jobId);
      for (let guard = 0; guard < 5 && (await ctx.under.failed.all()).length === 0; guard++) {
        await ctx.work();
        ctx.under.clock.travel(3600);
      }

      // The second failure moved the time: 100 hours on, the flow is not 168 hours past its last failure, though it is past the first one.
      ctx.under.clock.travel(80 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      actions.delete('report');
      const failed = (await ctx.under.failed.find(flow.jobId))!;

      await ctx.under.driver.push('default', failed.payload, 0);
      await ctx.under.failed.forget(flow.jobId);
      await ctx.work();
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      ctx.under.clock.travel(25 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });
  });

  describe('a store that refuses the note of a parent', () => {
    const refuses = (
      settlement: { parentOf?: string; batch?: { id: string } } | undefined,
      unreadable: { id?: string; batch?: string },
    ) =>
      (settlement?.parentOf !== undefined && settlement.parentOf === unreadable.id) ||
      (settlement?.batch !== undefined && settlement.batch.id === unreadable.batch);

    /** The driver of `queue` with a store that refuses the end of a flow's parent (a flow it cannot read), and counts everything else. */
    type Refusal = typeof QueueError | typeof BatchRefusedError;
    /** The error for a refused settlement: `flow` when its note names the unreadable flow, `batch` otherwise. */
    const refusal = (settlement: { parentOf?: string } | undefined, unreadable: { id?: string }, flow: Refusal, batch: Refusal) =>
      Promise.reject(
        new (settlement?.parentOf !== undefined && settlement.parentOf === unreadable.id ? flow : batch)(
          'The stored flow cannot be read. Nothing was changed.',
        ),
      );
    const refusingParents = (
      queue: QueueUnderTest,
      unreadable: { id?: string; batch?: string },
      flow: Refusal = QueueError,
      batch: Refusal = flow,
    ): QueueDriver => ({
      ...withoutStore(queue),
      composition: () => queue.driver.composition!(),
      ack: (job, next, settlement) =>
        !refuses(settlement, unreadable) ? queue.driver.ack(job, next, settlement) : refusal(settlement, unreadable, flow, batch),
      fail: (job, settlement) =>
        !refuses(settlement, unreadable) ? queue.driver.fail(job, settlement) : refusal(settlement, unreadable, flow, batch),
    });

    it('acknowledges a parent that is a member of an outer flow once, counts it for the outer flow, and warns once, naming the inner flow', async () => {
      const unreadable: { id?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      unreadable.id = inner.id;
      await ctx.work({ maxJobs: 1 });
      // Its parent is taken off the queue: the job below stands in for it.
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      calls.length = 0;
      reports.length = 0;
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 2 });
      expect(calls).toEqual(['report:mid', 'report:outer']);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 0, finished: true });
      expect(await ctx.queue.size('default')).toBe(0);
      const warnings = ctx.lines.filter((line) => line.level === 'warn');

      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain(`the flow ${inner.id}`);
      expect(warnings[0]!.message).toContain('kept as if its parent had not ended');
    });

    it('fails a parent that is a member of an outer flow once the same way: the failure is recorded and counted, with one warning naming the inner flow', async () => {
      const unreadable: { id?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      unreadable.id = inner.id;
      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]], {
        onChildFailure: 'continue',
      });
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), tries: 1, parentOf: inner.id }), 0);
      actions.set('report', () => {
        throw new Error('report failed');
      });
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 1 });
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ failedJobs: 1 });
      expect(await ctx.under.failed.find(JSON.parse(mid.payload).uuid)).toBeDefined();
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain(`the flow ${inner.id}`);
      expect(warnings[0]!.message).toContain('kept as if its parent had not ended');
    });

    it('drops a note that the store refuses with a BatchRefusedError (a flow a newer release may own) and still counts the parent for its outer flow', async () => {
      const unreadable: { id?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable, BatchRefusedError) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      unreadable.id = inner.id;
      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      calls.length = 0;
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 2 });
      expect(calls).toEqual(['report:mid', 'report:outer']);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 0, finished: true });
      expect(await ctx.under.failed.all()).toEqual([]);
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain(`the flow ${inner.id}`);
      expect(warnings[0]!.message).toContain('kept as if its parent had not ended');
    });

    it('drops a refused note the same way when the parent fails for good, and records and counts the failure with its real error', async () => {
      const unreadable: { id?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable, BatchRefusedError) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      unreadable.id = inner.id;
      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]], {
        onChildFailure: 'continue',
      });
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), tries: 1, parentOf: inner.id }), 0);
      actions.set('report', () => {
        throw new Error('report failed');
      });
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 1 });
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ failedJobs: 1 });
      expect((await ctx.under.failed.find(JSON.parse(mid.payload).uuid))?.exception).toContain('report failed');
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain(`the flow ${inner.id}`);
    });

    it('counts nothing for the outer batch when the store refuses its batch part with a BatchRefusedError: the job that ran is recorded for queue:retry and acknowledged without either part', async () => {
      const unreadable: { id?: string; batch?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable, BatchRefusedError) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      unreadable.batch = outer.id;
      calls.length = 0;
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      expect(calls).toEqual(['report:mid']);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 1 });
      const entry = await ctx.under.failed.find(JSON.parse(mid.payload).uuid);

      expect(entry?.exception).toContain('ran successfully, but its store refused to count it');
      // The readable inner flow got no note either: it is pruned like a flow whose parent has not ended, so a day later it is still there.
      ctx.under.clock.travel(25 * 3600);
      await new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x' },
        output: { success: () => {}, error: () => {}, warn: () => {}, line: () => {} },
        spawn: async () => 0,
      } as never);
      expect(await ctx.queue.findBatch(inner.id)).toBeDefined();
    });

    it('fails a parent whose outer batch part the store refuses with a BatchRefusedError: the real error is recorded, nothing is counted and the readable inner flow gets no note', async () => {
      const unreadable: { id?: string; batch?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable, BatchRefusedError) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]], {
        onChildFailure: 'continue',
      });
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), tries: 1, parentOf: inner.id }), 0);
      unreadable.batch = outer.id;
      actions.set('report', () => {
        throw new Error('report failed');
      });
      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 1 });
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
      expect((await ctx.under.failed.find(JSON.parse(mid.payload).uuid))?.exception).toContain('report failed');
      // With a note of the failure the inner flow would go after --failed-hours (168); without one it is kept like a flow whose parent has not ended.
      ctx.under.clock.travel(169 * 3600);
      await new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x' },
        output: { success: () => {}, error: () => {}, warn: () => {}, line: () => {} },
        spawn: async () => 0,
      } as never);
      expect(await ctx.queue.findBatch(inner.id)).toBeDefined();
    });

    it('drops a note refused with a BatchRefusedError when the outer batch part is one the store can never write, and warns once for each', async () => {
      const unreadable: { id?: string; batch?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable, BatchRefusedError, QueueError) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      Object.assign(unreadable, { id: inner.id, batch: outer.id });
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.under.failed.all()).toEqual([]);
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings.filter((line) => line.message.includes(`the batch ${outer.id}`))).toHaveLength(1);
      expect(warnings.filter((line) => line.message.includes(`the flow ${inner.id}`))).toHaveLength(1);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 1 });
    });

    it('rethrows an error that is no QueueError from the write without the flow, and blames no part', async () => {
      const unreadable: { id?: string; batch?: string } = {};
      const base = (queue: QueueUnderTest): QueueDriver => ({
        ...refusingParents(queue, unreadable),
        ack: (job, next, settlement) => {
          if (settlement?.parentOf !== undefined && settlement.parentOf === unreadable.id)
            return Promise.reject(new QueueError('The stored flow cannot be read. Nothing was changed.'));
          if (settlement?.batch !== undefined && settlement.parentOf === undefined && settlement.batch.id === unreadable.batch)
            return Promise.reject(new Error('disk full'));

          return queue.driver.ack(job, next, settlement);
        },
      });

      await using ctx = await setup({ driver: (queue) => base(queue) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      Object.assign(unreadable, { id: inner.id, batch: outer.id });
      await expect(ctx.work()).rejects.toThrow('disk full');
      expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'))).toEqual([]);
    });

    it('blames no flow and no batch for a result the store can never write', async () => {
      const refuseAll = (queue: QueueUnderTest): QueueDriver => ({
        ...withoutStore(queue),
        composition: () => queue.driver.composition!(),
        ack: (job, next, settlement) =>
          settlement === undefined
            ? queue.driver.ack(job, next)
            : Promise.reject(new QueueError('The store keeps no results. Nothing was changed.')),
      });

      await using ctx = await setup({ driver: (queue) => refuseAll(queue) });
      await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
      await expect(ctx.work()).rejects.toThrow('keeps no results');
      expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'))).toEqual([]);
    });

    it('warns once for each id when the store refuses the flow and the outer batch, and the job still ends', async () => {
      const unreadable: { id?: string; batch?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      Object.assign(unreadable, { id: inner.id, batch: outer.id });
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      expect(await ctx.queue.size('default')).toBe(0);
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings).toHaveLength(2);
      expect(warnings.filter((line) => line.message.includes(`the batch ${outer.id}`))).toHaveLength(1);
      const flowWarnings = warnings.filter((line) => line.message.includes(`the flow ${inner.id}`));

      expect(flowWarnings).toHaveLength(1);
      expect(flowWarnings[0]!.message).toContain('kept as if its parent had not ended');
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ pendingJobs: 1 });
    });

    it('still notes the end of a readable flow when the store refuses only the outer batch, and the warning names the batch', async () => {
      const unreadable: { id?: string; batch?: string } = {};

      await using ctx = await setup({ driver: (queue) => refusingParents(queue, unreadable) });
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      unreadable.batch = outer.id;
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      const warnings = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes('refused'));

      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain(`the batch ${outer.id}`);
      ctx.under.clock.travel(25 * 3600);
      const output = { success: () => {}, error: () => {}, warn: () => {}, line: () => {} };

      await new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x' },
        output,
        spawn: async () => 0,
      } as never);
      expect(await ctx.queue.findBatch(inner.id)).toBeUndefined();
    });
  });

  describe('queue:retry and the failure mark of a flow', () => {
    const retry = async (ctx: Awaited<ReturnType<typeof setup>>, ids: string[]) => {
      const lines: string[] = [];
      const output = {
        success: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
        warn: (line: string) => lines.push(line),
        line: (line = '') => lines.push(line),
      };
      const code = await new QueueRetryCommand(ctx.connections, ctx.under.clock, ctx.application).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: ids,
        options: {},
        output,
        spawn: async () => 0,
      } as never);

      return { code, lines };
    };
    const prune = async (ctx: Awaited<ReturnType<typeof setup>>) => {
      const output = { success: () => {}, error: () => {}, warn: () => {}, line: () => {} };

      return new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x' },
        output,
        spawn: async () => 0,
      } as never);
    };

    it('keeps a failure that a worker records after the parent was queued again, and the flow is marked as waiting again', async () => {
      await using ctx = await setup();
      failing.add(0);
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

      await ctx.work();
      const read = (await ctx.under.failed.find(flow.jobId))!;
      const reopen = vi.spyOn(await storeOf(ctx.under.driver), 'reopenParent');
      const push = ctx.under.driver.push.bind(ctx.under.driver);

      vi.spyOn(ctx.under.driver, 'push').mockImplementation(async (queue, payload, delay, options) => {
        const id = await push(queue, payload, delay, options);

        await ctx.under.failed.record({ ...read, payload, failedAt: read.failedAt + 1000, exception: 'Error: failed again' });

        return id;
      });
      const before = await ctx.queue.size('default');
      const { code, lines } = await retry(ctx, [flow.jobId]);

      expect(code).toBe(0);
      expect(lines).toEqual([expect.stringContaining(`(${flow.jobId}) again`), expect.stringContaining('newer failure')]);
      expect(await ctx.under.failed.find(flow.jobId)).toMatchObject({ exception: 'Error: failed again' });
      expect(await ctx.queue.size('default')).toBe(before + 1);
      expect(reopen.mock.calls).toEqual([[flow.id]]);
      await expect(reopen.mock.results[0]!.value).resolves.toBe(true);
    });

    it('keeps a flow whose failed parent was retried and waits again (a paused queue) for as long as it waits, and the parent then runs', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      expect(await ctx.work({ maxJobs: 1 })).toMatchObject({ failed: 0 });
      actions.set('report', () => {
        throw new Error('report failed');
      });
      for (let guard = 0; guard < 6 && (await ctx.under.failed.all()).length === 0; guard++) {
        await ctx.work();
        ctx.under.clock.travel(3600);
      }

      expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
      actions.delete('report');
      ctx.under.clock.travel(100 * 3600);
      expect((await retry(ctx, [flow.jobId])).code).toBe(0);
      // The queue is paused: the parent waits.
      for (const hours of [69, 231]) {
        ctx.under.clock.travel(hours * 3600);
        await prune(ctx);
        expect(await ctx.queue.findBatch(flow.id), `after ${hours} more hours`).toBeDefined();
      }

      calls.length = 0;
      expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
      expect(calls).toEqual(['report:a']);
    });

    it('keeps the entry and queues nothing when the flow cannot be reopened', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      const claimed = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(claimed);
      const entry = {
        uuid: flow.jobId,
        connection: 'batch-x',
        queue: 'default',
        job: 'test.report',
        payload: claimed.payload,
        exception: 'Error: boom',
        failedAt: ctx.under.clock.now(),
      };

      await ctx.under.failed.record(entry);
      const store = await storeOf(ctx.under.driver);
      const cases = [
        [async () => false, 'could not be marked as waiting again.'],
        [async () => Promise.reject(new QueueError('unreadable')), 'could not be marked as waiting again: unreadable.'],
        [
          async () => Promise.reject(new BatchRefusedError('a newer release owns it')),
          'could not be marked as waiting again: a newer release owns it.',
        ],
      ] as const;

      for (const [reopen, reason] of cases) {
        const spy = vi.spyOn(store, 'reopenParent').mockImplementationOnce(reopen);
        const { code, lines } = await retry(ctx, [entry.uuid]);

        spy.mockRestore();
        expect(code).toBe(1);
        expect(lines).toEqual([`The failed job ${entry.uuid} is not retried and stays failed: the flow ${reason}`]);
        expect(await ctx.under.failed.find(entry.uuid)).toBeDefined();
        expect(await ctx.queue.size('default')).toBe(0);
      }
    });

    it('keeps the entry and says the flow stays when the push fails after the flow was reopened', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      const claimed = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(claimed);
      const entry = {
        uuid: flow.jobId,
        connection: 'batch-x',
        queue: 'default',
        job: 'test.report',
        payload: claimed.payload,
        exception: 'Error: boom',
        failedAt: ctx.under.clock.now(),
      };

      await ctx.under.failed.record(entry);
      const spy = vi.spyOn(ctx.under.driver, 'push').mockRejectedValueOnce(new Error('queue down'));
      const { code, lines } = await retry(ctx, [entry.uuid]);

      spy.mockRestore();
      expect(code).toBe(1);
      expect(lines).toEqual([expect.stringContaining('queue down')]);
      expect(lines[0]).toContain(
        `Its flow ${flow.id} stays until the parent is retried again or queue:prune-batches --unfinished removes it`,
      );
      expect(await ctx.under.failed.find(entry.uuid)).toBeDefined();
    });
  });

  describe('a parent that is a member of an outer flow and ends without running', () => {
    /** An inner flow whose children ran, and an outer flow whose one member is a report job that is also the parent of the inner flow. */
    async function nested(ctx: Awaited<ReturnType<typeof setup>>) {
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);

      return { inner, outer };
    }

    const prune = async (ctx: Awaited<ReturnType<typeof setup>>, options: Record<string, unknown> = {}) => {
      const output = { success: () => {}, error: () => {}, warn: () => {}, line: () => {} };

      return new QueuePruneBatchesCommand(ctx.connections, ctx.under.clock).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: [],
        options: { connection: 'batch-x', ...options },
        output,
        spawn: async () => 0,
      } as never);
    };

    it('tells its own flow that it ended when its outer flow was cancelled and the job is skipped', async () => {
      await using ctx = await setup();
      const { inner, outer } = await nested(ctx);

      expect(await ctx.queue.cancelBatch(outer.id)).toBe(true);
      await ctx.work();
      expect(calls).not.toContain('report:mid');
      ctx.under.clock.travel(25 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(inner.id)).toBeUndefined();
      expect(await ctx.queue.findBatch(outer.id)).toBeDefined();
    });

    it('tells its own flow that it ended when its outer flow is gone and the job is dropped', async () => {
      await using ctx = await setup();
      // The outer flow is the older one, so that a prune of unfinished flows can take it alone.
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const cutoff = ctx.under.clock.now() + 1;
      const mid = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(mid);
      ctx.under.clock.travel(10);
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      await ctx.under.driver.push('default', JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id }), 0);
      await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), unfinishedBefore: cutoff });
      expect(await ctx.queue.findBatch(outer.id)).toBeUndefined();
      expect(await ctx.queue.findBatch(inner.id)).toBeDefined();
      await ctx.work();
      expect(calls).not.toContain('report:mid');
      ctx.under.clock.travel(25 * 3600);
      await prune(ctx);
      expect(await ctx.queue.findBatch(inner.id)).toBeUndefined();
    });
  });

  describe('queue:retry and a failed parent of a flow', () => {
    /** A flow whose children ran, and its parent as a failed job (its record taken off the queue). */
    async function failedParent(ctx: Awaited<ReturnType<typeof setup>>) {
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      const claimed = (await ctx.under.driver.reserve(['default']))!;

      await ctx.under.driver.ack(claimed);
      const entry = {
        uuid: flow.jobId,
        connection: 'batch-x',
        queue: 'default',
        job: 'test.report',
        payload: claimed.payload,
        exception: 'Error: boom',
        failedAt: ctx.under.clock.now(),
      };

      await ctx.under.failed.record(entry);

      return { flow, entry };
    }

    const retry = async (ctx: Awaited<ReturnType<typeof setup>>, ids: string[]) => {
      const lines: string[] = [];
      const output = {
        success: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
        warn: (line: string) => lines.push(line),
        line: (line = '') => lines.push(line),
      };
      const code = await new QueueRetryCommand(ctx.connections, ctx.under.clock, ctx.application).handle({
        root: tempDir('marmeon-queue-flows-'),
        args: ids,
        options: {},
        output,
        spawn: async () => 0,
      } as never);

      return { code, lines };
    };

    it('refuses a failed child of a cancelled flow, keeping the entry', async () => {
      await using ctx = await setup();
      failing.add(0);
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

      await ctx.work();
      await ctx.queue.cancelBatch(flow.id);
      const child = (await ctx.under.failed.all()).find((entry) => entry.job === 'test.chart')!;

      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true });
      failing.clear();
      await ctx.under.driver.clear?.('default');
      const { code, lines } = await retry(ctx, [child.uuid]);

      expect(code).toBe(1);
      expect(lines).toEqual([expect.stringContaining(`${child.uuid} belongs to the batch ${flow.id}, which is cancelled`)]);
      expect(lines[0]).toContain('stays failed');
      expect(await ctx.under.failed.find(child.uuid)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a failed parent of a nested flow whose outer flow is cancelled, keeping the entry', async () => {
      await using ctx = await setup();
      const inner = await ctx.queue.flow(ReportJob, { tag: 'inner' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await ctx.under.driver.ack((await ctx.under.driver.reserve(['default']))!);
      const outer = await ctx.queue.flow(ReportJob, { tag: 'outer' }, [[ReportJob, { tag: 'mid' }]]);
      const mid = (await ctx.under.driver.reserve(['default']))!;

      const member = (JSON.parse(mid.payload) as { batch: { member: string } }).batch.member;

      // The inner parent failed for good: the inner flow carries the failure mark, and the outer flow lists it as failed and cancels.
      expect(
        await ctx.under.driver.fail(mid, {
          parentOf: inner.id,
          batch: { id: outer.id, member, outcome: 'failed', job: outer.childIds[0]! },
        }),
      ).toBe(true);
      const payload = JSON.stringify({ ...JSON.parse(mid.payload), parentOf: inner.id });

      await ctx.under.failed.record({
        uuid: outer.childIds[0]!,
        connection: 'batch-x',
        queue: 'default',
        job: 'test.report',
        payload,
        exception: 'Error: boom',
        failedAt: ctx.under.clock.now(),
      });
      const store = await storeOf(ctx.under.driver);
      const reopen = vi.spyOn(store, 'reopenParent');

      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ cancelled: true, failedJobIds: [outer.childIds[0]] });
      await ctx.under.driver.clear?.('default');
      const { code, lines } = await retry(ctx, [outer.childIds[0]!]);

      expect(code).toBe(1);
      expect(lines).toEqual([expect.stringContaining(`belongs to the batch ${outer.id}, which is cancelled`)]);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.under.failed.find(outer.childIds[0]!)).toBeDefined();
      // Refused before the flow is reopened: the mark is still set, so a prune by `failedBefore` still takes the inner flow.
      expect(reopen).not.toHaveBeenCalled();
      await store.prune({ now: ctx.under.clock.now(), failedBefore: ctx.under.clock.now() + 1 });
      expect(await ctx.queue.findBatch(inner.id)).toBeUndefined();
    });

    it('still retries the failed parent of a cancelled flow: the flow is reopened, the parent queued, and it fails again', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

      expect(await ctx.queue.cancelBatch(flow.id)).toBe(true);
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      const store = await storeOf(ctx.under.driver);
      const reopen = vi.spyOn(store, 'reopenParent');
      const { code, lines } = await retry(ctx, [flow.jobId]);

      expect(code).toBe(0);
      expect(lines.join('\n')).not.toContain('stays failed');
      expect(reopen).toHaveBeenCalledWith(flow.id);
      expect(await ctx.under.failed.find(flow.jobId)).toBeUndefined();
      expect(await ctx.queue.size('default')).toBe(1);
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      expect(failures).toHaveLength(2);
      expect(reports).toEqual([]);
      expect(await ctx.under.failed.find(flow.jobId)).toBeDefined();
    });

    it('retries the parent while its flow is stored, and refuses it, keeping the entry, once the flow is gone', async () => {
      await using ctx = await setup();
      const { flow, entry } = await failedParent(ctx);

      expect((await retry(ctx, [entry.uuid])).code).toBe(0);
      expect(await ctx.queue.size('default')).toBe(1);
      await ctx.under.driver.clear?.('default');
      await ctx.under.failed.record(entry);
      await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
      const refused = await retry(ctx, [entry.uuid]);

      expect(refused.code).toBe(1);
      expect(refused.lines).toEqual([expect.stringContaining(`is the parent of the flow ${flow.id}, which is gone`)]);
      expect(await ctx.under.failed.find(entry.uuid)).toBeDefined();
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a parent whose flow id names a plain batch, and one of a newer release by its plain parentOf', async () => {
      await using ctx = await setup();
      const { flow, entry } = await failedParent(ctx);
      const batch = await ctx.queue.batch([[ChartJob, { n: 1 }]]);

      await ctx.under.failed.record({ ...entry, payload: JSON.stringify({ ...JSON.parse(entry.payload), parentOf: batch.id }) });
      const plain = await retry(ctx, [entry.uuid]);

      expect(plain.code).toBe(1);
      expect(plain.lines).toEqual([expect.stringContaining('is no flow')]);
      const before = await ctx.queue.size('default');

      await ctx.under.failed.record({
        ...entry,
        payload: JSON.stringify({ ...JSON.parse(entry.payload), v: 99, parentOf: crypto.randomUUID() }),
      });
      expect((await retry(ctx, [entry.uuid])).lines).toEqual([expect.stringContaining('which is gone')]);
      await ctx.under.failed.record({
        ...entry,
        payload: JSON.stringify({ ...JSON.parse(entry.payload), v: 99, parentOf: 'x' }),
      });
      expect((await retry(ctx, [entry.uuid])).lines).toEqual([expect.stringContaining('does not read as a flow id')]);
      expect(await ctx.queue.size('default')).toBe(before);
      await ctx.under.failed.record({
        ...entry,
        payload: JSON.stringify({ ...JSON.parse(entry.payload), v: 99, parentOf: flow.id }),
      });
      expect((await retry(ctx, [entry.uuid])).code).toBe(0);
    });
  });

  it('holds the parent, naming the connection, while its connection keeps no flows, and fails it without a run after the hold', async () => {
    await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
    // The same queue through a writer that keeps a store: the children end and queue the parent; the worker below cannot see the flow.
    const writer = await boot(ctx.under);

    await using _writer = writer;
    const flow = await writer.queue.flow(ReportJob, { tag: 'a' }, charts(1));

    expect(await writer.work({ maxJobs: 1 })).toMatchObject({ failed: 0 });
    expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual(['chart:0']);
    expect(
      ctx.lines.some(
        (line) =>
          line.level === 'warn' &&
          line.message.startsWith('Holding test.report') &&
          line.message.includes('the batch-x queue connection keeps no flows'),
      ),
    ).toBe(true);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 1, reserved: 0 });
    ctx.under.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual(['chart:0']);
    expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
    expect(await ctx.under.driver.size('default')).toBe(0);
  });

  it('holds the parent while the flow is in a format it does not read, and never writes the flow', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

    await ctx.work({ maxJobs: 1 });
    await ctx.under.markBatchFormat(flow.id, 2);
    const before = await ctx.under.rawBatch(flow.id);

    expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual(['chart:0']);
    expect(await ctx.under.rawBatch(flow.id)).toBe(before);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.startsWith('Holding test.report'))).toBe(true);
    ctx.under.clock.travel({ hours: 7 });
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(calls).toEqual(['chart:0']);
    expect(await ctx.under.rawBatch(flow.id)).toBe(before);
  });

  it('keeps the claim of a parent when the store fails with something that is no QueueError, and runs it once the store answers', async () => {
    await using ctx = await setup();
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
    await ctx.work({ maxJobs: 1 });
    const store = await storeOf(ctx.under.driver);
    const find = vi.spyOn(store, 'find').mockRejectedValueOnce(new Error('the database is down'));

    await expect(ctx.work()).rejects.toThrow('the database is down');
    expect(reports).toEqual([]);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
    find.mockRestore();
    ctx.under.clock.travel({ seconds: 91 });
    await ctx.work();
    expect(reports).toHaveLength(1);
  });

  it('drops a parent that names a batch, not a flow, without running it', async () => {
    await using ctx = await setup();
    const batch = await ctx.queue.batch(charts(1));
    const record = {
      v: 2,
      uuid: crypto.randomUUID(),
      job: 'test.report',
      data: { tag: 'x' },
      tries: 1,
      backoff: [],
      dispatchedAt: ctx.under.clock.now(),
      availableAt: ctx.under.clock.now(),
      parentOf: batch.id,
    };

    await ctx.under.driver.push('default', JSON.stringify(record), 0);
    await ctx.work({ maxJobs: 1 });
    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(reports).toEqual([]);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.includes(`The flow ${batch.id}`))).toBe(true);
  });

  it('counts a child without static result in children() but leaves it out of childResults', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [
      [ChartJob, { n: 1 }],
      [PlainJob, { n: 2 }],
      [ChartJob, { n: 3 }],
    ] as const);

    await ctx.work();
    expect(reports[0]!.children.map(({ id, job }) => [id, job])).toEqual([
      [flow.childIds[0], 'test.chart'],
      [flow.childIds[1], 'test.plain'],
      [flow.childIds[2], 'test.chart'],
    ]);
    expect(reports[0]!.charts).toEqual([{ size: 10 }, { size: 30 }]);
  });

  it('gives childResults the results of the children of its class only, each under its own schema', async () => {
    await using ctx = await setup();
    let labels: unknown[] = [];

    actions.set('report', async (job) => {
      labels = await job.childResults(LabelJob);
    });
    await ctx.queue.flow(ReportJob, { tag: 'a' }, [
      [LabelJob, { n: 1 }],
      [ChartJob, { n: 2 }],
      [LabelJob, { n: 3 }],
    ] as const);
    await ctx.work();
    expect(reports[0]!.charts).toEqual([{ size: 20 }]);
    expect(labels).toEqual([{ label: 'label-1' }, { label: 'label-3' }]);
  });

  it('throws a JobResultError inside the parent for a stored result that its class no longer accepts', async () => {
    await using ctx = await setup();
    actions.set('report', async (job) => {
      await job.childResults(StrictChartJob).catch((error: unknown) => void thrown.push(error));
    });
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
    await ctx.work();
    expect(thrown).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(JobResultError);
    expect((thrown[0] as Error).message).toContain('does not match its static result');
  });

  it('refuses childResults for a class that keeps no result, and a flow that is gone while the parent runs', async () => {
    await using ctx = await setup();
    actions.set('report', async (job) => {
      await job.childResults(PlainJob as never).catch((error: unknown) => void thrown.push(error));
      const store = await storeOf(ctx.under.driver);

      await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
      await job.children().catch((error: unknown) => void thrown.push(error));
      await job.childResults(ChartJob).catch((error: unknown) => void thrown.push(error));
    });
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
    await ctx.work();
    expect(thrown).toHaveLength(3);
    for (const error of thrown) expect(error).toBeInstanceOf(QueueError);
    expect((thrown[0] as Error).message).toContain('keeps no result');
    expect((thrown[1] as Error).message).toContain('is gone');
    expect((thrown[2] as Error).message).toContain('is gone');
  });

  it('gives a job outside a flow no children and no results', async () => {
    await using ctx = await setup();
    await ctx.queue.dispatch(ProbeJob, {});
    await ctx.work();
    expect(probed).toEqual([{ children: [], charts: [] }]);
    const context = fakeJobContext();

    expect(await context.children()).toEqual([]);
    expect(await context.childResults(ChartJob)).toEqual([]);
    await expect(context.childResults(PlainJob as never)).rejects.toThrow('keeps no result');
  });

  it('refuses a class that keeps no result in a job outside a flow too, before it reads anything', async () => {
    await using ctx = await setup();
    actions.set('probe', (job) => job.childResults(PlainJob as never).catch((error: unknown) => void thrown.push(error)));
    await ctx.queue.dispatch(ProbeJob, {});
    await ctx.work();
    expect(thrown).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(QueueError);
    expect((thrown[0] as Error).message).toContain('keeps no result');
  });

  it('runs the parent exactly once when two workers end the last children at the same time', async () => {
    await using ctx = await setup();
    // The last two children wait for each other inside their handlers, so two workers hold them at once (a worker holds one job at a time) and end them together.
    let arrived = 0;
    const together = Promise.withResolvers<void>();

    actions.set('chart', async (_job, n) => {
      if (n === undefined || n < 22) return;
      if (++arrived === 2) together.resolve();
      await together.promise;
    });
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(24));

    await Promise.all([ctx.work(), ctx.work()]);
    expect(arrived).toBe(2);
    expect(calls.filter((call) => call.startsWith('report:'))).toEqual(['report:a']);
    expect(calls.filter((call) => call.startsWith('chart:'))).toHaveLength(24);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.charts).toEqual(Array.from({ length: 24 }, (_, n) => ({ size: n * 10 })));
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ pendingJobs: 0, finished: true });
    expect(await ctx.queue.size('default')).toBe(0);
  });

  it('writes the children as version 2 records that count to the flow, and the parent as a version 2 record of the flow without availableAt', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));
    const flow = await ctx.queue.flow(
      ReportJob,
      { tag: 'a' },
      [
        [ChartJob, { n: 1 }],
        [PlainJob, { n: 2 }],
      ] as const,
      { delay: 30, priority: 3, onChildFailure: 'continue', name: 'x' },
    );

    expect(created).toHaveLength(1);
    const { batches, jobs } = created[0]!;

    expect(batches).toHaveLength(1);
    const batch = batches[0]!;

    expect(batch).toMatchObject({
      id: flow.id,
      kind: 'flow',
      name: 'x',
      total: 2,
      allowFailures: true,
      members: [
        { id: flow.childIds[0], job: 'test.chart' },
        { id: flow.childIds[1], job: 'test.plain' },
      ],
    });
    expect(batch).not.toHaveProperty('then');
    expect(jobs).toHaveLength(2);
    for (const [index, push] of jobs.entries()) {
      const record = JSON.parse(push.payload) as Record<string, unknown>;

      expect(record).toMatchObject({
        v: 2,
        uuid: flow.childIds[index],
        batch: { id: flow.id, member: flow.childIds[index] },
        priority: 3,
        availableAt: ctx.under.clock.now() + 30_000,
      });
      expect(record).not.toHaveProperty('parentOf');
      expect(push).toMatchObject({ queue: 'default', delaySeconds: 30, priority: 3 });
    }

    const parent = JSON.parse(batch.parent!.payload) as Record<string, unknown>;

    expect(parent).toMatchObject({ v: 2, uuid: flow.jobId, job: 'test.report', parentOf: flow.id, priority: 3 });
    expect(parent).not.toHaveProperty('availableAt');
    expect(parent).not.toHaveProperty('batch');
    expect(parent).not.toHaveProperty('follows');
    expect(typeof batch.parent!.payload).toBe('string');
    expect(batch.parent!.payload.startsWith('{"')).toBe(true);
    expect(batch.parent).toMatchObject({ queue: 'default', priority: 3 });
  });

  it('keeps the payload of the parent encrypted for a class with static encrypted, bound to version 2', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));

    await ctx.queue.flow(SecretReportJob, { secret: 'hunter2' }, charts(1));
    const stored = created[0]!.batches[0]!.parent!.payload;

    expect(stored).not.toContain('hunter2');
    const record = JSON.parse(stored) as { v: number; encrypted: boolean; data: string };

    expect(record).toMatchObject({ v: 2, encrypted: true });
    const cipher = await ctx.connections.cipher();
    const { uuid } = JSON.parse(stored) as { uuid: string };

    expect(JSON.parse(await cipher.decrypt(record.data, cipherContext('test.secret-report', 2, uuid)))).toEqual({
      secret: 'hunter2',
    });
    await expect(cipher.decrypt(record.data, cipherContext('test.secret-report', 1))).rejects.toThrow();
    // Bound to the job's own id: neither the context of version 2 without it nor another id opens it.
    await expect(cipher.decrypt(record.data, 'queue:v2:test.secret-report')).rejects.toThrow();
    await expect(cipher.decrypt(record.data, cipherContext('test.secret-report', 2, crypto.randomUUID()))).rejects.toThrow();
    await ctx.work();
    expect(calls).toContain('secret-report:hunter2');
  });

  it('does not decrypt the ciphertext of one child of a flow in the slot of another of the same class: each payload is bound to its own job id', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [
      [SecretChartJob, { secret: 'one' }],
      [SecretChartJob, { secret: 'two' }],
    ]);
    const [first, second] = created[0]!.jobs.map((push) => JSON.parse(push.payload) as Record<string, unknown>);

    expect(first).toMatchObject({ uuid: flow.childIds[0], encrypted: true });
    const container = ctx.application.container;
    const runner = new JobRunner(container, container.make(JobRegistry), () => ctx.connections.cipher());

    // Each slot opens with its own ciphertext.
    expect(await runner.prepare(JSON.stringify(first))).toMatchObject({ kind: 'ready', payload: { secret: 'one' } });
    expect(await runner.prepare(JSON.stringify(second))).toMatchObject({ kind: 'ready', payload: { secret: 'two' } });
    // The ciphertext of the first, copied into the slot of the second, is held like a key this worker does not know: it is never decrypted.
    const moved = await runner.prepare(JSON.stringify({ ...second, data: first!.data }));

    expect(moved).toMatchObject({ kind: 'foreign', reason: expect.stringMatching(/cannot be decrypted/) });
    // And the same under the id of the first: the record is the first's, whatever slot it came from.
    expect(await runner.prepare(JSON.stringify({ ...first, data: second!.data }))).toMatchObject({ kind: 'foreign' });
  });

  it('puts the children on the queue option, else their own, and the parent on its own queue, else the option, else the default', async () => {
    await using ctx = await setup();
    const { created } = watch(await storeOf(ctx.under.driver));

    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { queue: 'bulk' });
    await ctx.queue.flow(OwnQueueReportJob, {}, charts(1), { queue: 'bulk' });
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
    expect(created.map(({ jobs }) => jobs.map((job) => job.queue))).toEqual([['bulk'], ['bulk'], ['default']]);
    expect(created.map(({ batches }) => batches[0]!.parent!.queue)).toEqual(['bulk', 'own', 'default']);
  });

  it('fires JobQueued for each child outside a transaction, with the ids the flow returns', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));

    expect(queuedEvents.map((event) => event.jobId)).toEqual(flow.childIds);
    expect(queuedEvents.map((event) => event.job)).toEqual(['test.chart', 'test.chart']);
  });

  it('shows a child that has not ended as pending to the parent that failed first, and a skipped one as processed', async () => {
    await using ctx = await setup();
    // Delayed children cannot be claimed: the cancel queues the parent, which fails before any child is skipped.
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2), { delay: 30 });

    expect(await ctx.queue.cancelBatch(flow.id)).toBe(true);
    expect(await ctx.work()).toMatchObject({ failed: 1 });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.children.map((child) => child.status)).toEqual(['pending', 'pending']);
    ctx.under.clock.travel({ seconds: 31 });
    await ctx.work();
    expect(calls).toEqual([]);
    expect((await ctx.queue.findBatch(flow.id))?.pendingJobs).toBe(0);
  });

  it('holds a parent that is queued by hand while its children have not ended, and runs none of them early', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2), { delay: 30 });
    const record = {
      v: 2,
      uuid: crypto.randomUUID(),
      job: 'test.report',
      data: { tag: 'early' },
      tries: 1,
      backoff: [],
      dispatchedAt: ctx.under.clock.now(),
      availableAt: ctx.under.clock.now(),
      parentOf: flow.id,
    };

    await ctx.under.driver.push('default', JSON.stringify(record), 0);
    expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(reports).toEqual([]);
    expect(
      ctx.lines.some(
        (line) =>
          line.level === 'warn' && line.message.startsWith('Holding test.report') && line.message.includes('have not ended'),
      ),
    ).toBe(true);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 3, reserved: 0 });
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ pendingJobs: 2, cancelled: false });
    expect(await ctx.under.failed.all()).toEqual([]);
  });

  it('throws a JobResultError for a stored result that cannot be read, and does not leave it out', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);

    vi.spyOn(store, 'results').mockImplementation(async (batch) =>
      (await results(batch)).map((result) => ({ ...result, value: '{"v":99,"data":{"size":1}}' })),
    );
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
    await ctx.work();
    expect(calls.at(-1)).toBe('report:a');
    expect(readFailures).toHaveLength(1);
    expect(readFailures[0]).toBeInstanceOf(JobResultError);
    expect((readFailures[0] as Error).message).toContain('cannot be read');
    expect(reports[0]!.charts).toEqual([]);
  });

  it.each([
    ['broken JSON', '{"v":1,"data":'],
    ['an unknown version', '{"v":99,"data":{"size":1}}'],
  ])(
    'throws a JobResultError for a child result of %s, and not for a child of another class whose result is broken',
    async (_what, broken) => {
      await using ctx = await setup();
      const store = await storeOf(ctx.under.driver);
      const results = store.results.bind(store);
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [
        [LabelJob, { n: 1 }],
        [ChartJob, { n: 2 }],
      ] as const);

      // Only the label is broken: the chart parent reads on, whatever the label holds.
      vi.spyOn(store, 'results').mockImplementation(async (batch) =>
        (await results(batch)).map((result) => (result.id === flow.childIds[0] ? { ...result, value: broken } : result)),
      );
      await ctx.work();
      expect(readFailures).toEqual([]);
      expect(reports[0]!.charts).toEqual([{ size: 20 }]);
      // Now the chart is the broken one: it is wanted, so the call throws.
      vi.restoreAllMocks();
      const again = await ctx.queue.flow(ReportJob, { tag: 'b' }, [[ChartJob, { n: 3 }]] as const);

      vi.spyOn(store, 'results').mockImplementation(async (batch) =>
        (await results(batch)).map((result) => (result.id === again.childIds[0] ? { ...result, value: broken } : result)),
      );
      await ctx.work();
      expect(readFailures).toHaveLength(1);
      expect(readFailures[0]).toBeInstanceOf(JobResultError);
      expect((readFailures[0] as Error).message).toContain('cannot be read');
    },
  );

  it('throws a QueueError, not an empty list, when the flow is pruned between the read of its children and the read of their results', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);

    vi.spyOn(store, 'results').mockImplementation(async (batch) => {
      await store.prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });

      return results(batch);
    });
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
    await ctx.work();
    expect(calls.at(-1)).toBe('report:a');
    expect(readFailures).toHaveLength(1);
    expect(readFailures[0]).toBeInstanceOf(QueueError);
    expect((readFailures[0] as Error).message).toContain('is gone');
    expect(reports[0]!.charts).toEqual([]);
  });

  it('gives the results in the order of the children when the store answers in another order', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);

    vi.spyOn(store, 'results').mockImplementation(async (batch) => (await results(batch)).toReversed());
    await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3));
    await ctx.work();
    expect(reports[0]!.charts).toEqual([{ size: 0 }, { size: 10 }, { size: 20 }]);
  });

  it('shows a state the store does not report, or does not know, as pending', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const find = store.find.bind(store);
    let state: string | undefined;

    vi.spyOn(store, 'find').mockImplementation(async (id) => {
      const found = await find(id);

      return found?.members === undefined
        ? found
        : {
            ...found,
            members: found.members.map(
              ({ id: member, job, state: _real }) => ({ id: member, job, ...(state === undefined ? {} : { state }) }) as never,
            ),
          };
    });
    for (const [n, unknown] of [undefined, 'running'].entries()) {
      state = unknown;
      const flow = await ctx.queue.flow(ReportJob, { tag: `s${n}` }, charts(2), { delay: 30 });

      await ctx.queue.cancelBatch(flow.id);
      await ctx.work();
      expect(
        failures.at(-1)!.children.map((child) => child.status),
        String(unknown),
      ).toEqual(['pending', 'pending']);
    }

    expect(failures).toHaveLength(2);
  });

  describe('a claim that is lost', () => {
    /** A worker whose claim is renewed once, refused, and whose store answers only once the renewal was asked for: the claim is lost by the time it decides. */
    async function lost(ctx: Awaited<ReturnType<typeof setup>>) {
      const store = await storeOf(ctx.under.driver);
      let asked!: () => void;
      const extended = new Promise<void>((resolve) => (asked = resolve));
      const gated: QueueComposition = {
        create: (batches, jobs) => store.create(batches, jobs),
        find: async (id) => {
          await extended;

          return store.find(id);
        },
        cancel: (id) => store.cancel(id),
        reopenParent: (id) => store.reopenParent(id),
        add: (id, jobs) => store.add(id, jobs),
        result: (id) => store.result(id),
        results: (id) => store.results(id),
        prune: (options) => store.prune(options),
      };
      const driver: QueueDriver = {
        ...withoutStore(ctx.under),
        composition: async () => gated,
        extend: async () => {
          asked();

          return false;
        },
      };
      const { logger, lines } = recorder();
      const events: unknown[] = [];
      const container = ctx.application.container;
      const worker = new Worker({
        driver,
        connection: 'batch-x',
        runner: new JobRunner(container, container.make(JobRegistry), () => ctx.connections.cipher()),
        failed: ctx.under.failed,
        clock: ctx.under.clock,
        logger,
        retryAfterSeconds: 1,
        heartbeat: true,
        events: async (event) => void events.push(event),
      });

      return { lines, events, run: () => worker.run({ queues: ['default'], stopWhenEmpty: true }) };
    }

    it('a late attempt of a stale claim on the path of a cancelled flow fails nothing and calls failed() no more', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { delay: 30 });

      await ctx.queue.cancelBatch(flow.id);
      const late = await lost(ctx);

      expect(await late.run()).toMatchObject({ failed: 0 });
      expect(await ctx.under.failed.all()).toEqual([]);
      expect(failures).toEqual([]);
      expect(reports).toEqual([]);
      expect(late.events.filter((event) => event instanceof JobFailed)).toEqual([]);
      expect(late.lines.filter((line) => line.message.includes('its claim is lost'))).toHaveLength(1);
      expect(late.lines.filter((line) => line.level === 'error')).toEqual([]);
    });

    it('a late attempt of a stale claim on the path of a flow that is gone counts nothing and drops nothing', async () => {
      await using ctx = await setup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

      await ctx.work({ maxJobs: 1 });
      await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
      const late = await lost(ctx);

      await late.run();
      expect(reports).toEqual([]);
      expect(await ctx.under.failed.all()).toEqual([]);
      expect(late.events.filter((event) => event instanceof JobFailed)).toEqual([]);
      expect(late.lines.filter((line) => line.message.includes('its claim is lost'))).toHaveLength(1);
      expect(late.lines.filter((line) => line.message.includes(`The flow ${flow.id}`))).toEqual([]);
      // Nothing was acknowledged: the parent is still claimed and comes back with its claim.
      expect(await ctx.under.driver.counts?.('default')).toMatchObject({ reserved: 1 });
    });
  });

  it('warns once for a flow that is gone, whether its children or its parent find it first', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
    const record = {
      v: 2,
      uuid: crypto.randomUUID(),
      job: 'test.report',
      data: { tag: 'late' },
      tries: 1,
      backoff: [],
      dispatchedAt: ctx.under.clock.now(),
      availableAt: ctx.under.clock.now(),
      parentOf: flow.id,
    };

    await ctx.under.driver.push('default', JSON.stringify(record), 0);
    await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), unfinishedBefore: ctx.under.clock.now() + 1 });
    expect(await ctx.work()).toMatchObject({ failed: 0, processed: 3 });
    expect(calls).toEqual([]);
    expect(reports).toEqual([]);
    // The two children and the parent share one warning: they warn under the id of the flow.
    expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes(flow.id))).toHaveLength(1);
  });

  it('names the children that failed, up to ten, when a cancel ends the flow', async () => {
    await using ctx = await setup();
    for (const n of [0, 1]) failing.add(n);
    const two = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3), { onChildFailure: 'continue' });

    await ctx.work({ maxJobs: 2 });
    expect(await ctx.queue.cancelBatch(two.id)).toBe(true);
    await ctx.work();
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error.message).toContain('2 child jobs failed (');
    expect((failures[0]!.error as FlowFailedError).failedJobIds.toSorted()).toEqual(
      [two.childIds[0]!, two.childIds[1]!].toSorted(),
    );

    for (let n = 10; n < 21; n++) failing.add(n);
    const many = await ctx.queue.flow(
      ReportJob,
      { tag: 'b' },
      Array.from({ length: 12 }, (_, n) => [ChartJob, { n: 10 + n }] as const),
      { onChildFailure: 'continue' },
    );

    await ctx.work({ maxJobs: 11 });
    expect(await ctx.queue.cancelBatch(many.id)).toBe(true);
    await ctx.work();
    expect(failures).toHaveLength(2);
    expect(failures[1]!.error.message).toContain('11 child jobs failed (');
    expect(failures[1]!.error.message).toContain('and 1 more');
    // Exactly ten ids are named.
    expect(many.childIds.filter((id) => failures[1]!.error.message.includes(id))).toHaveLength(10);
  });

  it('accepts a flow of exactly 1000 children', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1000));

    expect(flow.childIds).toHaveLength(1000);
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ totalJobs: 1000, pendingJobs: 1000 });
    expect(await ctx.queue.size('default')).toBe(1000);
  });

  it('fails a retried parent again while its flow is cancelled, and drops it once the flow is pruned', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));

    await ctx.queue.cancelBatch(flow.id);
    await ctx.work();
    expect(failures).toHaveLength(1);
    const retry = async () => {
      const failed = await ctx.under.failed.find(flow.jobId);

      await ctx.under.driver.push('default', failed!.payload, 0);

      return ctx.work();
    };

    expect(await retry()).toMatchObject({ failed: 1 });
    expect(failures).toHaveLength(2);
    expect(reports).toEqual([]);
    await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), failedBefore: ctx.under.clock.now() + 1 });
    expect(await retry()).toMatchObject({ failed: 0 });
    expect(failures).toHaveLength(2);
    expect(reports).toEqual([]);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.includes(`The flow ${flow.id}`))).toBe(true);
  });

  it('refuses a priority on a connection that does not order jobs, and queues nothing', async () => {
    await using ctx = await setup({ driver: (queue) => withoutPriority(queue) });
    const { created } = watch(await storeOf(ctx.under.driver));

    await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 1 })).rejects.toThrow(
      /does not order jobs by priority/,
    );
    const fake = new QueueFake(ctx.application.container);

    await expect(fake.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 1 })).rejects.toThrow(
      /does not order jobs by priority/,
    );
    expect(created).toEqual([]);
    expect(fake.dispatchedFlows()).toEqual([]);
    await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).resolves.toMatchObject({ childIds: [expect.any(String)] });
  });

  describe('refuses before it writes anything', () => {
    it('no child, more than 1000, a name over 255 characters, an unknown onChildFailure, a unique key, a child that is no pair, and options that are no object', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [] as never)).rejects.toThrow('flow() needs at least one child job.');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, undefined as never)).rejects.toThrow(
        'flow() needs at least one child job.',
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1001))).rejects.toThrow(
        'A flow has at most 1000 children, but this one has 1001.',
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { allowFailures: true } as never)).rejects.toThrow(
        "onChildFailure: 'continue'",
      );
      for (const name of ['then', 'catch', 'finally']) {
        await expect(
          ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { [name]: [ReportJob, { tag: 'x' }] } as never),
          name,
        ).rejects.toThrow('A flow has no then, catch or finally');
      }

      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { name: 'x'.repeat(256) })).rejects.toThrow(
        /at most 255 characters/,
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { name: 5 as never })).rejects.toThrow(
        /at most 255 characters/,
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { onChildFailure: 'ignore' as never })).rejects.toThrow(
        "onChildFailure of a flow is 'fail' or 'continue'.",
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { unique: 'k' } as never)).rejects.toThrow(
        'flow() queues no unique jobs',
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [ChartJob] as never)).rejects.toThrow(
        'Each child of a flow is a job class and its payload',
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { delay: -1 as never })).rejects.toThrow(
        /A delay must be seconds from 0/,
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 5000 })).rejects.toThrow(
        /A priority must be a whole number/,
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), null as never)).rejects.toThrow(
        'flow() takes its options in an object.',
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a payload that does not match, in the parent or in a child, a parent that is no class, and a job that is not registered', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.flow(ReportJob, { tag: 5 } as never, charts(1))).rejects.toThrow(/does not match its schema/);
      await expect(
        ctx.queue.flow(ReportJob, { tag: 'a' }, [
          [ChartJob, { n: 1 }],
          [ChartJob, { n: 'two' } as never],
        ]),
      ).rejects.toThrow(/does not match its schema/);
      await expect(ctx.queue.flow('nope' as never, {} as never, charts(1))).rejects.toThrow(/Only job classes can be dispatched/);
      await expect(ctx.queue.flow(NotRegisteredJob, {}, charts(1))).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [[NotRegisteredJob, {}]])).rejects.toThrow(/at most 255 characters/);
      await expect(
        ctx.queue.flow(
          class Unknown {
            static readonly job = 'test.unknown';
            static readonly schema = v.object({});
            handle() {}
          },
          {},
          charts(1),
        ),
      ).rejects.toThrow(/not registered/);
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a parent that names another connection than the children, even when the children name none', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.flow(ElsewhereJob, {}, charts(1))).rejects.toThrow(
        /flow\(\) queues its jobs and its parent on one connection, but they name different ones/,
      );
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [[ElsewhereJob, {}]])).rejects.toThrow(
        /on one connection, but they name different ones/,
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
      // Naming the connection puts every job on it.
      await expect(ctx.queue.flow(ElsewhereJob, {}, charts(1), { connection: 'other-x' })).resolves.toMatchObject({
        childIds: [expect.any(String)],
      });
    });

    it('a connection whose driver keeps no flows', async () => {
      await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).rejects.toThrow(
        /The custom queue connection "batch-x" does not keep flows/,
      );
      expect(await ctx.queue.size('default')).toBe(0);
    });
  });

  describe.runIf(kind === 'memory')('on the sync connection', () => {
    const syncSetup = (options: { database?: boolean } = {}) => setup({ ...options, env: { QUEUE_DRIVER: 'sync' } });
    const delayWarnings = (lines: readonly Line[]) =>
      lines.filter((line) => line.level === 'warn' && line.message.includes('ignores its delay'));

    it('runs the children and then the parent, which gets their results in the order of the children, before it resolves', async () => {
      await using ctx = await syncSetup();
      const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3));

      expect(calls).toEqual(['chart:0', 'chart:1', 'chart:2', 'report:a']);
      expect(reports).toHaveLength(1);
      expect(reports[0]!.charts).toEqual([{ size: 0 }, { size: 10 }, { size: 20 }]);
      expect(reports[0]!.children.map((child) => child.status)).toEqual(['processed', 'processed', 'processed']);
      expect(reports[0]!.children.map((child) => child.id)).toEqual(flow.childIds);
      // Nothing stays: the sync connection keeps no flow to read.
      expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    });

    it('throws a FlowFailedError that carries the error of the child, once the parent has failed without running', async () => {
      await using ctx = await syncSetup();
      failing.add(1);
      const rejected = await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3)).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(rejected).toBeInstanceOf(FlowFailedError);
      expect((rejected as FlowFailedError).cause).toBeInstanceOf(Error);
      expect(((rejected as FlowFailedError).cause as Error).message).toContain('chart 1 failed');
      // The child after the failed one never started, and the parent never ran, but its failed() did.
      expect(calls).toEqual(['chart:0', 'chart:1']);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.error).toBe(rejected);
      expect(failures[0]!.children.map((child) => child.status)).toEqual(['processed', 'failed', 'processed']);
    });

    it('runs the parent with the failed child shown under onChildFailure continue, and throws nothing', async () => {
      await using ctx = await syncSetup();
      failing.add(0);
      await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2), { onChildFailure: 'continue' });
      expect(calls).toEqual(['chart:0', 'chart:1', 'report:a']);
      expect(reports[0]!.children.map((child) => child.status)).toEqual(['failed', 'processed']);
      expect(reports[0]!.charts).toEqual([{ size: 10 }]);
    });

    it('throws the failure of the parent', async () => {
      await using ctx = await syncSetup();
      actions.set('report', () => {
        throw new Error('report broke');
      });
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).rejects.toThrow('report broke');
      expect(calls).toEqual(['chart:0', 'report:a']);
    });

    it('runs a nested flow inside out', async () => {
      await using ctx = await syncSetup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));

      await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] });
      expect(calls).toEqual(['chart:5', 'chart:0', 'chart:1', 'section:s', 'summary:top']);
      expect(summaries[0]!.sections).toEqual([{ total: 10 }]);
    });

    it('throws the failure of the outer parent, caused by the inner parent, caused by the child', async () => {
      await using ctx = await syncSetup();
      failing.add(0);
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));
      const failed = await ctx.queue
        .flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] })
        .catch((error: unknown) => error);

      // The inner parent is a member of the outer flow: its failure is not thrown, the outer parent's is.
      expect(failed).toBeInstanceOf(FlowFailedError);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
      expect(failed).toBe(nestedFailures[1]!.error);
      const inner = (failed as FlowFailedError).cause;

      expect(inner).toBe(nestedFailures[0]!.error);
      expect(inner).toBeInstanceOf(FlowFailedError);
      expect(((inner as FlowFailedError).cause as Error).message).toContain('chart 0 failed');
    });

    it('runs the outer parent and throws nothing under onChildFailure continue when an inner child fails', async () => {
      await using ctx = await syncSetup();
      failing.add(0);
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));

      await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, {
        flows: [node],
        onChildFailure: 'continue',
      });
      expect(calls).toEqual(['chart:5', 'chart:0', 'summary:top']);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section']);
      expect(summaries).toHaveLength(1);
    });

    it('emits JobQueued for the children, those of nested flows too', async () => {
      await using ctx = await syncSetup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] });

      expect(queuedEvents.map((event) => event.jobId).toSorted()).toEqual(
        [...flow.childIds, ...flow.flows[0]!.childIds].toSorted(),
      );
    });

    it('refuses job.batch.add() from a child of a flow', async () => {
      await using ctx = await syncSetup();
      actions.set('chart', (job) =>
        Promise.resolve(job.batch!.add([[PlainJob, { n: 1 }]])).catch((error: unknown) => void thrown.push(error)),
      );
      await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toBeInstanceOf(QueueError);
      expect((thrown[0] as Error).message).toContain('takes no more jobs');
      expect(calls).toEqual(['chart:0', 'report:a']);
    });

    it('lets transaction() throw the FlowFailedError of a parent at the commit', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);

      failing.add(0);
      await expect(
        connections.transaction(async () => {
          await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1));
          expect(calls).toEqual([]);
        }),
      ).rejects.toBeInstanceOf(FlowFailedError);
      expect(calls).toEqual(['chart:0']);
    });

    it('refuses a transaction the app began itself, and runs nothing', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);

      await expect(
        connections
          .get()
          .transaction()
          .execute((trx) => ctx.queue.using(trx).flow(ReportJob, { tag: 'a' }, charts(1))),
      ).rejects.toThrow(/cannot run a batch or flow for a transaction you began yourself/);
      expect(calls).toEqual([]);
    });

    it('runs nothing before the commit of a transaction, and nothing at all after a rollback', async () => {
      await using ctx = await syncSetup({ database: true });
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
          expect(calls).toEqual([]);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(calls).toEqual([]);
      await connections.transaction(async () => {
        await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2));
        expect(calls).toEqual([]);
      });
      expect(calls).toEqual(['chart:0', 'chart:1', 'report:a']);
    });

    it('ignores a delay with one warning, however many children have the job', async () => {
      await using ctx = await syncSetup();
      await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(3), { delay: 30 });
      expect(calls).toEqual(['chart:0', 'chart:1', 'chart:2', 'report:a']);
      expect(delayWarnings(ctx.lines)).toHaveLength(1);
      expect(delayWarnings(ctx.lines)[0]!.message).toContain('test.chart');
    });
  });

  describe('inside a transaction', () => {
    it('queues nothing and keeps no flow on a rollback, and creates the flow with the commit', async () => {
      await using ctx = await setup({ database: true });
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      let rolledBack: string | undefined;

      await expect(
        connections.transaction(async () => {
          rolledBack = (await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2))).id;
          // Held until the commit: nothing is queued and no flow exists yet.
          expect(await ctx.queue.size('default')).toBe(0);
          expect(await ctx.queue.findBatch(rolledBack)).toBeUndefined();
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(await ctx.queue.findBatch(rolledBack!)).toBeUndefined();
      expect(queuedEvents).toEqual([]);

      let committed: string | undefined;

      await connections.transaction(async () => {
        committed = (await ctx.queue.flow(ReportJob, { tag: 'a' }, charts(2))).id;
        expect(await ctx.queue.findBatch(committed)).toBeUndefined();
      });
      expect(await ctx.queue.findBatch(committed!)).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2 });
      expect(queuedEvents.map((event) => event.job)).toEqual(['test.chart', 'test.chart']);
      await ctx.work();
      expect(calls).toEqual(['chart:0', 'chart:1', 'report:a']);
    });
  });

  describe('nested flows', () => {
    /** Flow nodes `levels` deep, each with one chart. */
    function chain(ctx: Awaited<ReturnType<typeof setup>>, levels: number) {
      let node = ctx.queue.flowNode(SectionJob, { tag: `level${levels}` }, charts(1));

      for (let level = levels - 1; level >= 1; level--)
        node = ctx.queue.flowNode(SectionJob, { tag: `level${level}` }, charts(1), { flows: [node] });

      return node;
    }

    it('counts the parent of an inner flow as a child of the outer flow and gives the outer parent its result', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const node = ctx.queue.flowNode(
        SectionJob,
        { tag: 's' },
        [
          [ChartJob, { n: 1 }],
          [ChartJob, { n: 2 }],
        ] as const,
        { name: 'inner' },
      );
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, {
        flows: [node],
        name: 'outer',
      });

      expect(flow.childIds).toHaveLength(1);
      expect(flow.flows).toHaveLength(1);
      const inner = flow.flows[0]!;

      expect(inner.childIds).toHaveLength(2);
      expect(inner.flows).toEqual([]);
      expect([flow.id, flow.jobId, inner.id, inner.jobId, ...flow.childIds, ...inner.childIds]).toHaveLength(
        new Set([flow.id, flow.jobId, inner.id, inner.jobId, ...flow.childIds, ...inner.childIds]).size,
      );
      // One create() for all levels: the outer flow lists its child and the inner parent, the inner flow its own children.
      expect(created).toHaveLength(1);
      const [outerBatch, innerBatch] = created[0]!.batches;

      expect(created[0]!.batches).toHaveLength(2);
      expect(outerBatch).toMatchObject({
        id: flow.id,
        kind: 'flow',
        name: 'outer',
        total: 2,
        members: [
          { id: flow.childIds[0], job: 'test.chart' },
          { id: inner.jobId, job: 'test.section' },
        ],
      });
      expect(innerBatch).toMatchObject({ id: inner.id, kind: 'flow', name: 'inner', total: 2 });
      const innerParent = JSON.parse(innerBatch!.parent!.payload) as Record<string, unknown>;

      expect(innerParent).toMatchObject({
        v: 2,
        uuid: inner.jobId,
        job: 'test.section',
        parentOf: inner.id,
        batch: { id: flow.id, member: inner.jobId },
      });
      expect(innerParent).not.toHaveProperty('availableAt');
      expect(created[0]!.jobs).toHaveLength(3);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2 });
      expect(await ctx.queue.findBatch(inner.id)).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2 });
      expect(await ctx.queue.size('default')).toBe(3);
      expect(queuedEvents.map((event) => event.jobId).toSorted()).toEqual([...flow.childIds, ...inner.childIds].toSorted());

      expect(await ctx.work()).toMatchObject({ failed: 0 });
      expect(calls).toEqual(['chart:5', 'chart:1', 'chart:2', 'section:s', 'summary:top']);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.sections).toEqual([{ total: 30 }]);
      expect(summaries[0]!.charts).toEqual([{ size: 50 }]);
      expect(summaries[0]!.children).toEqual([
        { id: flow.childIds[0], job: 'test.chart', status: 'processed' },
        { id: inner.jobId, job: 'test.section', status: 'processed' },
      ]);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({
        pendingJobs: 0,
        failedJobs: 0,
        finished: true,
        cancelled: false,
      });
      expect(await ctx.queue.findBatch(inner.id)).toMatchObject({
        pendingJobs: 0,
        failedJobs: 0,
        finished: true,
        cancelled: false,
      });
      expect(await ctx.under.failed.all()).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('lets an outer flow have only nested flows, and nests three levels', async () => {
      await using ctx = await setup();
      const leaf = ctx.queue.flowNode(SectionJob, { tag: 'leaf' }, charts(1));
      const middle = ctx.queue.flowNode(SectionJob, { tag: 'middle' }, [], { flows: [leaf] });
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [], { flows: [middle] });

      expect(flow.childIds).toEqual([]);
      expect(flow.flows[0]!.flows).toHaveLength(1);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ totalJobs: 1 });
      await ctx.work();
      expect(calls).toEqual(['chart:0', 'section:leaf', 'section:middle', 'summary:top']);
      expect(summaries[0]!.sections).toEqual([{ total: 0 }]);
    });

    it('fails the inner parent, then the outer parent, when an inner child fails, and runs failed() of both', async () => {
      await using ctx = await setup();
      failing.add(0);
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] });
      const inner = flow.flows[0]!;

      expect(await ctx.work()).toMatchObject({ failed: 3 });
      expect(calls).toEqual(['chart:5', 'chart:0']);
      expect(summaries).toEqual([]);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
      const [section, summary] = nestedFailures.map((entry) => entry.error);

      expect(section).toBeInstanceOf(FlowFailedError);
      expect((section as FlowFailedError).failedJobIds).toEqual([inner.childIds[0]]);
      expect(summary).toBeInstanceOf(FlowFailedError);
      expect((summary as FlowFailedError).failedJobIds).toEqual([inner.jobId]);
      expect((await ctx.under.failed.all()).map((entry) => entry.uuid).toSorted()).toEqual(
        [inner.childIds[0]!, inner.jobId, flow.jobId].toSorted(),
      );
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, failedJobIds: [inner.jobId] });
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('fails the outer parent when the inner parent fails after its retries, and shows it as failed under onChildFailure continue', async () => {
      await using ctx = await setup();
      actions.set('section', () => {
        throw new Error('section broke');
      });
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const failFlow = await ctx.queue.flow(SummaryJob, { tag: 'fail' }, charts(1), { flows: [node] });

      await ctx.work();
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
      expect(nestedFailures[1]!.error).toBeInstanceOf(FlowFailedError);
      expect((nestedFailures[1]!.error as FlowFailedError).failedJobIds).toEqual([failFlow.flows[0]!.jobId]);
      expect(summaries).toEqual([]);

      nestedFailures.length = 0;
      const again = ctx.queue.flowNode(SectionJob, { tag: 'again' }, charts(1));
      const keepFlow = await ctx.queue.flow(SummaryJob, { tag: 'keep' }, charts(1), {
        flows: [again],
        onChildFailure: 'continue',
      });

      await ctx.work();
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section']);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.sections).toEqual([]);
      expect(summaries[0]!.children).toEqual([
        { id: keepFlow.childIds[0], job: 'test.chart', status: 'processed' },
        { id: keepFlow.flows[0]!.jobId, job: 'test.section', status: 'failed' },
      ]);
    });

    it('counts an inner parent that discards itself as succeeded: the outer parent runs and finds no result of it', async () => {
      await using ctx = await setup();
      actions.set('section', (job) => job.discard('nothing to do'));
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] });

      expect(await ctx.work()).toMatchObject({ failed: 0 });
      expect(calls).toEqual(['chart:0', 'chart:0', 'section:s', 'summary:top']);
      expect(summaries[0]!.sections).toEqual([]);
      expect(summaries[0]!.children.map((child) => child.status)).toEqual(['processed', 'processed']);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, finished: true });
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    it('counts an inner parent whose flow is gone as failed in the outer flow, so the outer parent fails and does not wait', async () => {
      await using ctx = await setup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] });
      const inner = flow.flows[0]!;

      expect(await ctx.work({ maxJobs: 2 })).toMatchObject({ failed: 0 });
      // The inner parent waits on the queue; the inner flow vanishes before it is claimed. The outer flow has not finished. The flow is removed directly:
      // the default prune never takes a flow whose parent waits, and `unfinishedBefore` would take the outer flow with it. The gate must still handle a flow that vanished.
      expect(await ctx.queue.size('default')).toBe(1);
      await ctx.under.removeBatch(inner.id);
      expect(await ctx.queue.findBatch(inner.id)).toBeUndefined();
      expect(await ctx.queue.findBatch(flow.id)).toBeDefined();
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      expect(calls).toEqual(['chart:0', 'chart:0']);
      expect(summaries).toEqual([]);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['summary']);
      expect((nestedFailures[0]!.error as FlowFailedError).failedJobIds).toEqual([inner.jobId]);
      expect((await ctx.under.failed.all()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
      const warned = ctx.lines.filter((line) => line.level === 'warn' && line.message.includes(`The flow ${inner.id}`));

      expect(warned).toHaveLength(1);
      expect(warned[0]!.message).toContain(`counted as failed in its outer flow ${flow.id}`);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('lets the outer parent run when the flow of an inner parent is gone under continue, and shows the inner parent as failed', async () => {
      await using ctx = await setup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node], onChildFailure: 'continue' });
      const inner = flow.flows[0]!;

      await ctx.work({ maxJobs: 2 });
      // Removed directly: the default prune never takes a flow whose parent waits, and `unfinishedBefore` would take the outer flow with it.
      await ctx.under.removeBatch(inner.id);
      expect(await ctx.work()).toMatchObject({ failed: 0 });
      expect(calls).toEqual(['chart:0', 'chart:0', 'summary:top']);
      expect(summaries[0]!.children).toEqual([
        { id: flow.childIds[0], job: 'test.chart', status: 'processed' },
        { id: inner.jobId, job: 'test.section', status: 'failed' },
      ]);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: false, failedJobIds: [inner.jobId], finished: true });
      expect(await ctx.under.failed.all()).toEqual([]);
    });

    describe('an inner parent that is on the queue again while the outer flow is cancelled', () => {
      // The worker path: `queue:retry` refuses such a parent, but a retry that was queued before the cancel is still there when the worker claims it.
      const failInner = async (ctx: Awaited<ReturnType<typeof setup>>) => {
        failing.add(0);
        const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
        const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] });
        const inner = flow.flows[0]!;

        await ctx.work();
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
        expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, failedJobIds: [inner.jobId] });

        return { flow, inner, entry: (await ctx.under.failed.find(inner.jobId))! };
      };

      it('is counted as failed again without running, keeps its failure and its entry, and failed() does not run again', async () => {
        await using ctx = await setup();
        const { flow, inner, entry } = await failInner(ctx);

        await ctx.under.driver.push('default', entry.payload, 0);
        expect(await ctx.work()).toMatchObject({ failed: 0 });
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
        expect(calls).not.toContain('section:s');
        expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, failedJobIds: [inner.jobId] });
        expect((await ctx.under.failed.find(inner.jobId))?.exception).toBe(entry.exception);
        expect(await ctx.queue.size('default')).toBe(0);
      });

      it('is skipped when its record says nothing of how it ended, as a release before wrote it, and the skip takes its failure back without calling failed() again', async () => {
        await using ctx = await setup();
        const { flow, entry } = await failInner(ctx);
        const { outcome: _outcome, ...before } = JSON.parse(entry.payload) as Record<string, unknown>;

        await ctx.under.driver.push('default', JSON.stringify(before), 0);
        expect(await ctx.work()).toMatchObject({ failed: 0 });
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
        expect(calls).not.toContain('section:s');
        expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, failedJobIds: [] });
        expect(await ctx.queue.size('default')).toBe(0);
      });
    });

    it('does not reach the inner children when the outer flow is cancelled: they run on, and the inner parent is skipped', async () => {
      await using ctx = await setup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 5 }]] as const, { flows: [node] });
      const inner = flow.flows[0]!;

      expect(await ctx.queue.cancelBatch(flow.id)).toBe(true);
      expect(await ctx.work()).toMatchObject({ failed: 1 });
      // The outer child is skipped, the inner children run, the inner parent is skipped as a member of the cancelled outer flow.
      expect(calls).toEqual(['chart:0', 'chart:1']);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['summary']);
      expect(await ctx.queue.findBatch(inner.id)).toMatchObject({ cancelled: false, finished: true, pendingJobs: 0 });
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, pendingJobs: 0 });
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a tree of 11 levels, writing nothing, and accepts 10', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [chain(ctx, 10)] })).rejects.toThrow(
        QueueError,
      );
      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [chain(ctx, 10)] })).rejects.toThrow(
        'A flow nests at most 10 levels deep.',
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(queuedEvents).toEqual([]);
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [chain(ctx, 9)] });

      expect(created[0]!.batches).toHaveLength(10);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ totalJobs: 2 });
      expect(await ctx.queue.size('default')).toBe(10);
    });

    it('refuses a tree of more than 10 000 jobs, writing nothing', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      // 1 parent, 10 children and 10 nodes of 1000 children and a parent each: 10 021 jobs. Each node alone stays within 1000.
      const nodes = Array.from({ length: 10 }, (_, index) => ctx.queue.flowNode(SectionJob, { tag: `n${index}` }, charts(1000)));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(10), { flows: nodes })).rejects.toThrow(QueueError);
      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(10), { flows: nodes })).rejects.toThrow(
        'A flow has at most 10000 jobs, nested flows included.',
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
      expect(queuedEvents).toEqual([]);
    });

    it('counts the parents of nested flows as children of a node, at most 1000', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const nodes = Array.from({ length: 2 }, (_, index) => ctx.queue.flowNode(SectionJob, { tag: `n${index}` }, charts(1)));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(999), { flows: nodes })).rejects.toThrow(
        'A flow has at most 1000 children, but this one has 1001 (the parents of its nested flows count as children).',
      );
      const wide = ctx.queue.flowNode(SectionJob, { tag: 'wide' }, charts(1001));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [wide] })).rejects.toThrow(
        'A flow has at most 1000 children, but this one has 1001.',
      );
      expect(created).toEqual([]);
      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(998), { flows: nodes })).resolves.toMatchObject({
        flows: [expect.anything(), expect.anything()],
      });
    });

    it('refuses a node that flowNode() did not make, however it looks, and writes nothing', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const real = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const data = { parent: [SectionJob, { tag: 's' }], children: charts(1), options: {} };
      const forged = [
        { ...data },
        { ...real },
        { ...(real as object), ...data },
        { [Symbol('flowNode')]: data },
        { [Symbol.for('flowNode')]: data },
        Object.create(real as object),
        Object.create(Object.getPrototypeOf(real), Object.getOwnPropertyDescriptors(real)),
        Object.fromEntries(Object.getOwnPropertySymbols(real).map((symbol) => [symbol, (real as never)[symbol]])),
        new Proxy(real as object, {}),
        JSON.parse(JSON.stringify(real)),
        null,
        'node',
      ];

      for (const node of forged) {
        await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node as never] })).rejects.toThrow(
          'The flows option takes the nodes that queue.flowNode() makes',
        );
        await expect(
          ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), {
            flows: [ctx.queue.flowNode(SectionJob, { tag: 'x' }, charts(1), { flows: [node as never] })],
          }),
        ).rejects.toThrow('The flows option takes the nodes that queue.flowNode() makes');
      }

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: real as never })).rejects.toThrow(
        'The flows option of a flow is a list of nodes',
      );
      // A list with a hole is no list of nodes: a QueueError, not a TypeError later.
      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: sparse(1) as never })).rejects.toThrow(
        QueueError,
      );
      await expect(
        ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), {
          flows: sparse(3, [
            [0, real],
            [2, real],
          ]) as never,
        }),
      ).rejects.toThrow('The flows option takes the nodes that queue.flowNode() makes');
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('checks the payloads of every level at flow(), not at flowNode(), and writes nothing for a bad one', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const badParent = ctx.queue.flowNode(SectionJob, { tag: 5 } as never, charts(1));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [badParent] })).rejects.toThrow(
        /does not match its schema/,
      );
      const badChild = ctx.queue.flowNode(SectionJob, { tag: 's' }, [[ChartJob, { n: 'one' } as never]]);

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [badChild] })).rejects.toThrow(QueueError);
      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [badChild] })).rejects.toThrow(
        /does not match its schema/,
      );
      const deep = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1), { flows: [badChild] });

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [deep] })).rejects.toThrow(
        /does not match its schema/,
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a node that names where or when it runs, an empty node and a node on another connection, writing nothing', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const { created } = watch(await storeOf(ctx.under.driver));

      for (const option of ['queue', 'connection', 'delay', 'priority']) {
        const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1), {
          [option]: option === 'delay' || option === 'priority' ? 1 : 'x',
        } as never);

        await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] }), option).rejects.toThrow(
          `A nested flow takes no ${option}`,
        );
      }

      for (const option of ['queue', 'connection', 'delay', 'priority']) {
        const leaf = ctx.queue.flowNode(SectionJob, { tag: 'leaf' }, charts(1), {
          [option]: option === 'delay' || option === 'priority' ? 1 : 'x',
        } as never);
        const middle = ctx.queue.flowNode(SectionJob, { tag: 'middle' }, charts(1), { flows: [leaf] });

        await expect(
          ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [middle] }),
          `level 3 ${option}`,
        ).rejects.toThrow(`A nested flow takes no ${option}`);
      }

      await expect(
        ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [ctx.queue.flowNode(SectionJob, { tag: 's' }, [])] }),
      ).rejects.toThrow('flow() needs at least one child job.');
      await expect(
        ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), {
          flows: [ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1), { name: 'x'.repeat(256) })],
        }),
      ).rejects.toThrow(/at most 255 characters/);
      await expect(
        ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), {
          flows: [ctx.queue.flowNode(SectionJob, { tag: 's' }, [[ElsewhereJob, {}]])],
        }),
      ).rejects.toThrow(/on one connection, but they name different ones/);
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('puts every level on the queue and the priority of the outer flow', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), {
        flows: [node],
        queue: 'bulk',
        delay: 30,
        priority: 3,
      });
      const [, innerBatch] = created[0]!.batches;

      expect(innerBatch!.parent).toMatchObject({ queue: 'bulk', priority: 3 });
      expect(created[0]!.jobs.map((push) => push.queue)).toEqual(['bulk', 'bulk']);
      expect(created[0]!.jobs.map((push) => push.delaySeconds)).toEqual([30, 30]);
      expect(JSON.parse(innerBatch!.parent!.payload)).toMatchObject({ uuid: flow.flows[0]!.jobId, priority: 3 });
    });

    it('uses the onChildFailure of each node: an inner continue keeps the outer flow going, an inner fail does not stop an outer continue', async () => {
      await using ctx = await setup();
      failing.add(0);
      // Inner continue, outer fail: the failed inner child does not cancel the inner flow, so the inner parent runs and the outer flow is not cancelled.
      const lenient = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(2), { onChildFailure: 'continue' });
      const outer = await ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 7 }]] as const, { flows: [lenient] });

      await ctx.work();
      expect(calls).toEqual(['chart:7', 'chart:0', 'chart:1', 'section:s', 'summary:top']);
      expect(nestedFailures).toEqual([]);
      expect(await ctx.queue.findBatch(outer.id)).toMatchObject({ cancelled: false, failedJobs: 0 });
      expect(await ctx.queue.findBatch(outer.flows[0]!.id)).toMatchObject({ cancelled: false, failedJobs: 1 });

      // Inner fail, outer continue: the inner parent fails, and the outer parent still runs and sees it as failed.
      calls.length = 0;
      summaries.length = 0;
      const strict = ctx.queue.flowNode(SectionJob, { tag: 't' }, charts(2));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'again' }, [[ChartJob, { n: 7 }]] as const, {
        flows: [strict],
        onChildFailure: 'continue',
      });

      await ctx.work();
      expect(calls).toEqual(['chart:7', 'chart:0', 'summary:again']);
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section']);
      expect(summaries[0]!.children.map((child) => child.status)).toEqual(['processed', 'failed']);
      expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: false, failedJobs: 1, finished: true });
    });

    it('fails the inner parent with a FlowFailedError when its flow is cancelled by id, and the outer flow sees it failed unless it continues', async () => {
      await using ctx = await setup();
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1), {});
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] });

      expect(await ctx.queue.cancelBatch(flow.flows[0]!.id)).toBe(true);
      await ctx.work();
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
      expect(nestedFailures[0]!.error).toBeInstanceOf(FlowFailedError);
      expect(nestedFailures[1]!.error).toBeInstanceOf(FlowFailedError);
      expect((nestedFailures[1]!.error as FlowFailedError).failedJobIds).toEqual([flow.flows[0]!.jobId]);
      expect(summaries).toEqual([]);

      nestedFailures.length = 0;
      const keep = ctx.queue.flowNode(SectionJob, { tag: 'k' }, charts(1));
      const kept = await ctx.queue.flow(SummaryJob, { tag: 'keep' }, charts(1), { flows: [keep], onChildFailure: 'continue' });

      expect(await ctx.queue.cancelBatch(kept.flows[0]!.id)).toBe(true);
      await ctx.work();
      expect(nestedFailures.map((entry) => entry.job)).toEqual(['section']);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.children.map((child) => child.status)).toEqual(['processed', 'failed']);
    });

    describe('three levels', () => {
      /** top > middle > leaf, each with one chart. */
      async function three(ctx: Awaited<ReturnType<typeof setup>>, options: { onChildFailure?: 'fail' | 'continue' } = {}) {
        const leaf = ctx.queue.flowNode(SectionJob, { tag: 'leaf' }, [[ChartJob, { n: 3 }]] as const);
        const middle = ctx.queue.flowNode(SectionJob, { tag: 'middle' }, [[ChartJob, { n: 2 }]] as const, { flows: [leaf] });

        return ctx.queue.flow(SummaryJob, { tag: 'top' }, [[ChartJob, { n: 1 }]] as const, { flows: [middle], ...options });
      }

      it('skips only the parents one level down when the outer flow is cancelled: the leaf flow is not cancelled, so its parent runs', async () => {
        await using ctx = await setup();
        const flow = await three(ctx);

        expect(await ctx.queue.cancelBatch(flow.id)).toBe(true);
        await ctx.work();
        // The middle flow is not cancelled, so its child runs and so does the leaf flow, whose parent is two levels down. The middle parent, one level down, is skipped.
        expect(calls).toEqual(['chart:2', 'chart:3', 'section:leaf']);
        expect(calls).not.toContain('section:middle');
        expect(calls).not.toContain('summary:top');
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['summary']);
        expect(await ctx.queue.findBatch(flow.flows[0]!.flows[0]!.id)).toMatchObject({ cancelled: false, finished: true });
        expect(await ctx.queue.size('default')).toBe(0);
      });

      it('does the same when a child of the outer flow fails under fail', async () => {
        await using ctx = await setup();
        failing.add(1);
        const flow = await three(ctx);

        await ctx.work();
        expect(calls).toEqual(['chart:1', 'chart:2', 'chart:3', 'section:leaf']);
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['summary']);
        expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true });
        expect(await ctx.queue.findBatch(flow.flows[0]!.id)).toMatchObject({ cancelled: false, finished: true });
      });

      it('fails the middle parent and the top parent when the middle flow is cancelled by id, and skips the leaf parent, which is one level down from it', async () => {
        await using ctx = await setup();
        const flow = await three(ctx);

        expect(await ctx.queue.cancelBatch(flow.flows[0]!.id)).toBe(true);
        await ctx.work();
        expect(calls).toEqual(['chart:1', 'chart:3']);
        expect(nestedFailures.map((entry) => entry.job)).toEqual(['section', 'summary']);
      });
    });

    it('puts the parents and children of nested flows on their own static queue below the outer level, the outer queue option winning for children only', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const leaf = ctx.queue.flowNode(OwnQueueSectionJob, {}, [[OwnQueueChartJob, { n: 1 }]] as const);
      const middle = ctx.queue.flowNode(SectionJob, { tag: 'm' }, [[OwnQueueChartJob, { n: 2 }]] as const, { flows: [leaf] });

      await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [middle], queue: 'bulk' });
      const [, middleBatch, leafBatch] = created[0]!.batches;

      expect(created[0]!.jobs.map((push) => push.queue)).toEqual(['bulk', 'bulk', 'bulk']);
      expect(middleBatch!.parent!.queue).toBe('bulk');
      expect(leafBatch!.parent!.queue).toBe('own-section');

      created.length = 0;
      await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [middle] });
      expect(created[0]!.jobs.map((push) => push.queue)).toEqual(['default', 'own-child', 'own-child']);
      expect(created[0]!.batches[1]!.parent!.queue).toBe('default');
      expect(created[0]!.batches[2]!.parent!.queue).toBe('own-section');
    });

    it('writes the tree as flowNode() saw it, whatever the lists and options become afterwards', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const leaf = ctx.queue.flowNode(SectionJob, { tag: 'leaf' }, charts(1));
      const children: (readonly [typeof ChartJob, { n: number }])[] = [[ChartJob, { n: 1 }]];
      const flows = [leaf];
      const options = { name: 'before', flows };
      const node = ctx.queue.flowNode(SectionJob, { tag: 'm' }, children, options);

      children.push([ChartJob, { n: 2 }]);
      flows.push(leaf);
      options.name = 'after';
      // The pairs are copied too: replacing a slot of the caller's pair changes nothing.
      const pair = children[0] as unknown as [unknown, unknown];

      pair[0] = PlainJob;
      pair[1] = { n: 99 };
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] });

      expect(flow.flows[0]!.childIds).toHaveLength(1);
      expect(flow.flows[0]!.flows).toHaveLength(1);
      expect(created[0]!.batches).toHaveLength(3);
      expect(created[0]!.batches[1]).toMatchObject({ name: 'before', total: 2 });
      expect(created[0]!.batches[1]!.members![0]).toMatchObject({ job: 'test.chart' });
      expect(JSON.parse(created[0]!.jobs[1]!.payload)).toMatchObject({ job: 'test.chart', data: { n: 1 } });

      // Options that come through a getter or the prototype are read as the caller saw them.
      created.length = 0;
      class Lazy {
        get name() {
          return 'lazy';
        }

        get onChildFailure() {
          return 'continue' as const;
        }

        get flows() {
          return [leaf];
        }
      }
      const viaClass = ctx.queue.flowNode(SectionJob, { tag: 'c' }, charts(1), new Lazy());
      const viaPrototype = ctx.queue.flowNode(
        SectionJob,
        { tag: 'p' },
        charts(1),
        Object.create({ name: 'proto', onChildFailure: 'continue', flows: [leaf] }),
      );
      const wide = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [viaClass, viaPrototype] });

      expect(wide.flows.map((entry) => entry.flows.length)).toEqual([1, 1]);
      expect(
        created[0]!.batches.filter((batch) => batch.name !== undefined).map((batch) => [batch.name, batch.allowFailures]),
      ).toEqual([
        ['lazy', true],
        ['proto', true],
      ]);
      // A refused key that arrives the same way is still refused.
      const refused = ctx.queue.flowNode(SectionJob, { tag: 'r' }, charts(1), Object.create({ queue: 'x' }));

      await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [refused] })).rejects.toThrow(
        'A nested flow takes no queue',
      );
    });

    it('refuses flows and onChildFailure in the options of a batch', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const node = ctx.queue.flowNode(SectionJob, { tag: 's' }, charts(1));

      await expect(ctx.queue.batch(charts(1), { flows: [node] } as never)).rejects.toThrow(QueueError);
      await expect(ctx.queue.batch(charts(1), { flows: [node] } as never)).rejects.toThrow(
        'A batch has no nested flows: give them in the flows option of flow().',
      );
      await expect(ctx.queue.batch(charts(1), { onChildFailure: 'continue' } as never)).rejects.toThrow(
        'allowFailures where a flow takes onChildFailure',
      );
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('refuses a job name over 255 characters in a nested parent or child, writing nothing', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      const badParent = ctx.queue.flowNode(NotRegisteredJob, {}, charts(1));
      const badChild = ctx.queue.flowNode(SectionJob, { tag: 's' }, [[NotRegisteredJob, {}]]);

      for (const node of [badParent, badChild, ctx.queue.flowNode(SectionJob, { tag: 'm' }, charts(1), { flows: [badChild] })]) {
        await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] })).rejects.toThrow(QueueError);
        await expect(ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] })).rejects.toThrow(
          /at most 255 characters/,
        );
      }

      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('accepts a tree of exactly 10 000 jobs on the real queue', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      // 1 parent + 9 children + 10 nodes of 998 children and a parent each.
      const nodes = Array.from({ length: 10 }, (_, index) => ctx.queue.flowNode(SectionJob, { tag: `n${index}` }, charts(998)));
      const flow = await ctx.queue.flow(SummaryJob, { tag: 'top' }, charts(9), { flows: nodes });

      expect(flow.flows).toHaveLength(10);
      expect(created).toHaveLength(1);
      expect(created[0]!.batches).toHaveLength(11);
      expect(created[0]!.jobs).toHaveLength(9 + 10 * 998);
      expect(await ctx.queue.size('default')).toBe(9 + 10 * 998);
    });

    it('runs a nested flow in the fake with the real rules', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const node = fake.flowNode(SectionJob, { tag: 's' }, charts(2));
      const flow = await fake.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [node] });

      expect(fake.dispatchedFlows()).toEqual([flow]);
      expect(flow.flows).toHaveLength(1);
      expect(await fake.findBatch(flow.flows[0]!.id)).toMatchObject({ totalJobs: 2 });
      await fake.work();
      expect(calls).toEqual(['chart:0', 'chart:0', 'chart:1', 'section:s', 'summary:top']);
      expect(summaries[0]!.sections).toEqual([{ total: 10 }]);
    });

    it('refuses in the fake what the real queue refuses, and accepts a tree of exactly 10 000 jobs', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);

      await expect(
        fake.flow(SummaryJob, { tag: 'top' }, charts(1), {
          flows: [{ parent: [SectionJob, {}], children: charts(1), options: {} } as never],
        }),
      ).rejects.toThrow('The flows option takes the nodes');
      await expect(fake.flow(SummaryJob, { tag: 'top' }, charts(1), { flows: [chain(ctx, 10) as never] })).rejects.toThrow(
        'A flow nests at most 10 levels deep.',
      );
      expect(fake.dispatchedFlows()).toEqual([]);
      expect(fake.pending()).toEqual([]);
      // 1 parent + 9 children + 10 nodes of 998 children and a parent each.
      const nodes = Array.from({ length: 10 }, (_, index) => fake.flowNode(SectionJob, { tag: `n${index}` }, charts(998)));

      await expect(fake.flow(SummaryJob, { tag: 'top' }, charts(10), { flows: nodes })).rejects.toThrow('at most 10000 jobs');
      expect(fake.pending()).toEqual([]);
      const flow = await fake.flow(SummaryJob, { tag: 'top' }, charts(9), { flows: nodes });

      expect(flow.flows).toHaveLength(10);
      expect(fake.pending()).toHaveLength(9 + 10 * 998);
    });
  });

  describe('the fake', () => {
    it('checks as the real queue does, runs the flow with work() and reads it with findBatch()', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const flow = await fake.flow(ReportJob, { tag: 'a' }, charts(2));

      expect(await fake.findBatch(flow.id)).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2 });
      expect(fake.dispatchedFlows()).toEqual([flow]);
      await fake.work();
      expect(calls).toEqual(['chart:0', 'chart:1', 'report:a']);
      expect(reports[0]!.charts).toEqual([{ size: 0 }, { size: 10 }]);
      expect(await fake.result(ChartJob, flow.childIds[1]!)).toEqual({ size: 10 });
      await expect(fake.flow(ReportJob, { tag: 'a' }, [] as never)).rejects.toThrow('flow() needs at least one child job.');
      await expect(fake.flow(ElsewhereJob, {}, charts(1))).rejects.toThrow(/one connection/);
      expect(fake.dispatchedFlows()).toHaveLength(1);
    });

    it('fails the parent of a cancelled flow with the real rules', async () => {
      await using ctx = await setup();
      const fake = new QueueFake(ctx.application.container);
      const flow = await fake.flow(ReportJob, { tag: 'a' }, charts(2));

      expect(await fake.cancelBatch(flow.id)).toBe(true);
      await fake.work();
      expect(calls).toEqual([]);
      expect(failures[0]!.error).toBeInstanceOf(FlowFailedError);
      expect((await fake.failed()).map((entry) => entry.uuid)).toEqual([flow.jobId]);
    });

    it('takes a flow on the sync connection, records it and runs it in work()', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);

      calls.length = 0;
      const flow = await fake.flow(ReportJob, { tag: 'a' }, charts(1));

      expect(calls).toEqual([]);
      fake.assertFlowDispatched(ReportJob, (dispatched) => dispatched.id === flow.id && dispatched.connection === 'sync');
      await fake.work();
      expect(calls).toEqual(['chart:0', 'report:a']);
    });

    it('refuses a flow on the sync connection for a transaction you began yourself, as the real queue does', async () => {
      await using ctx = await setup({ database: true, env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);
      const connections = ctx.application.container.make(Connections);

      await expect(
        connections
          .get()
          .transaction()
          .execute((trx) => (fake.using(trx) as QueueFake).flow(ReportJob, { tag: 'a' }, charts(1))),
      ).rejects.toThrow(/cannot run a batch or flow for a transaction you began yourself/);
      expect(fake.flows()).toEqual([]);
    });

    it('creates the flow inside a transaction only with the commit', async () => {
      await using ctx = await setup({ database: true });
      const fake = new QueueFake(ctx.application.container);
      const connections = ctx.application.container.make(Connections);

      class Rollback extends Error {}
      await expect(
        connections.transaction(async () => {
          await fake.flow(ReportJob, { tag: 'a' }, charts(1));
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(fake.dispatchedFlows()).toEqual([]);
      expect(fake.pending()).toEqual([]);
      await connections.transaction(() => fake.flow(ReportJob, { tag: 'a' }, charts(1)));
      expect(fake.dispatchedFlows()).toHaveLength(1);
      expect(fake.pending()).toHaveLength(1);
    });
  });
});
