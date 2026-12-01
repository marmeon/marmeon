import { join } from 'node:path';
import { Clock, createApplication, listen, Logger, type ServiceProviderClass } from '@marmeon/core';
import { DatabaseServiceProvider, Connections } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { queueKinds, queueUnderTest, silent, type QueueKind, type QueueUnderTest } from './__fixtures__/targets.ts';
import { FlowFailedError } from './batches.ts';
import { QueueConnections } from './connections.ts';
import type { FailedJobStore, NewBatch, QueueComposition, QueueDriver, QueuedPush } from './driver.ts';
import { JobQueued } from './events.ts';
import { QueueFake } from './fake.ts';
import { fakeJobContext } from './fake-context.ts';
import { JobFailed, JobRegistry, JobResultError, Queue, QueueError, QueueServiceProvider, Worker, type ChildOutcome, type JobContext, type JobPayload } from './index.ts';
import { JobRunner } from './runner.ts';
import { cipherContext } from './runner.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Flows: `queue.flow()` queues children and a parent that runs once the children ran. The worker tests run on every driver that keeps batches; a
// driver gets its flag here when its store passes the table of drivers/composition.test.ts.

/** Whether a driver offers `composition()` — the flag a driver's step turns on. */
const COMPOSES: Record<QueueKind, boolean> = { memory: true, sqlite: true, pgsql: true, redis: true };
const kinds = queueKinds.filter((kind) => COMPOSES[kind]);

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

/** A parent whose payload is kept encrypted. */
class SecretReportJob {
  static readonly job = 'test.secret-report';
  static readonly schema = v.object({ secret: v.string() });
  static readonly encrypted = true;
  handle(payload: JobPayload<typeof SecretReportJob>): void {
    calls.push(`secret-report:${payload.secret}`);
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

const JOBS = [ChartJob, LabelJob, PlainJob, ReportJob, SecretReportJob, OwnQueueReportJob, ProbeJob, ElsewhereJob];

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
    static queueDrivers = { 'batch-x': () => ({ driver, queue: 'default', retryAfterSeconds: 90 }), ...Object.fromEntries(Object.entries(others).map(([name, other]) => [name, () => ({ driver: other, queue: 'default', retryAfterSeconds: 90 })])) };
    static failedJobDrivers = { 'failed-x': () => failed };
  };
  Object.defineProperty(Package, 'name', { value: 'FlowsPackage' });
  return Package as unknown as ServiceProviderClass;
}

/** An app on the driver of `queue`, the clock of `queue` and a logger that keeps what it is told. */
async function boot(queue: QueueUnderTest, options: { driver?: QueueDriver; others?: Record<string, QueueDriver>; database?: boolean; env?: Record<string, string> } = {}) {
  const { logger, lines } = recorder();
  const root = tempDir('marmeon-queue-flows-');
  const application = await createApplication(
    { root, discover: false, providers: [EncryptionServiceProvider, ...(options.database ? [DatabaseServiceProvider] : []), QueueServiceProvider, provider(options.driver ?? queue.driver, queue.failed, options.others)], modules: [{ name: 'test', jobs: JOBS, listeners: [listen(JobQueued, QueuedRecorder)] }] },
    {
      env: { APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'batch-x', QUEUE_FAILED_DRIVER: 'failed-x', ...(options.database ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: join(root, 'app.sqlite') } : {}), ...options.env },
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
    work: (options: { maxJobs?: number } = {}) => connections.worker('batch-x', 10).run({ queues: ['default'], stopWhenEmpty: true, ...options }),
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

const charts = (count: number) => Array.from({ length: count }, (_, n) => [ChartJob, { n }] as const);

describe.each(kinds)('flows on the %s queue', (kind) => {
  async function setup(options: { driver?: (queue: QueueUnderTest) => QueueDriver; others?: (queue: QueueUnderTest) => Record<string, QueueDriver>; database?: boolean; env?: Record<string, string> } = {}) {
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
    const queue = await queueUnderTest(kind);
    queue.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(queue, { ...(options.driver ? { driver: options.driver(queue) } : {}), ...(options.others ? { others: options.others(queue) } : {}), ...(options.database ? { database: true } : {}), ...(options.env ? { env: options.env } : {}) });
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
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ kind: 'flow', name: 'report', totalJobs: 3, pendingJobs: 3, allowFailures: false });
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
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ cancelled: true, failedJobs: 1, failedJobIds: [flow.childIds[0]], pendingJobs: 1 });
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
    expect(await store.prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 })).toMatchObject({ batches: 1 });
    expect(await ctx.queue.findBatch(flow.id)).toBeUndefined();
    expect(await ctx.work()).toMatchObject({ failed: 0, processed: 1 });
    expect(calls).toEqual(['chart:0']);
    expect(reports).toEqual([]);
    expect(failures).toEqual([]);
    expect(await ctx.under.failed.all()).toEqual([]);
    expect(await ctx.queue.size('default')).toBe(0);
    expect(ctx.lines.filter((line) => line.level === 'warn' && line.message.includes(`The flow ${flow.id}`))).toHaveLength(1);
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
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.startsWith('Holding test.report') && line.message.includes('the batch-x queue connection keeps no flows'))).toBe(true);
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
    const record = { v: 2, uuid: crypto.randomUUID(), job: 'test.report', data: { tag: 'x' }, tries: 1, backoff: [], dispatchedAt: ctx.under.clock.now(), availableAt: ctx.under.clock.now(), parentOf: batch.id };
    await ctx.under.driver.push('default', JSON.stringify(record), 0);
    await ctx.work({ maxJobs: 1 });
    expect(await ctx.work()).toMatchObject({ failed: 0 });
    expect(reports).toEqual([]);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.includes(`The flow ${batch.id}`))).toBe(true);
  });

  it('counts a child without static result in children() but leaves it out of childResults', async () => {
    await using ctx = await setup();
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [[ChartJob, { n: 1 }], [PlainJob, { n: 2 }], [ChartJob, { n: 3 }]] as const);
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
    await ctx.queue.flow(ReportJob, { tag: 'a' }, [[LabelJob, { n: 1 }], [ChartJob, { n: 2 }], [LabelJob, { n: 3 }]] as const);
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
      await store.prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 });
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
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [[ChartJob, { n: 1 }], [PlainJob, { n: 2 }]] as const, { delay: 30, priority: 3, onChildFailure: 'continue', name: 'x' });
    expect(created).toHaveLength(1);
    const { batches, jobs } = created[0]!;
    expect(batches).toHaveLength(1);
    const batch = batches[0]!;
    expect(batch).toMatchObject({ id: flow.id, kind: 'flow', name: 'x', total: 2, allowFailures: true, members: [{ id: flow.childIds[0], job: 'test.chart' }, { id: flow.childIds[1], job: 'test.plain' }] });
    expect(batch).not.toHaveProperty('then');
    expect(jobs).toHaveLength(2);
    for (const [index, push] of jobs.entries()) {
      const record = JSON.parse(push.payload) as Record<string, unknown>;
      expect(record).toMatchObject({ v: 2, uuid: flow.childIds[index], batch: { id: flow.id, member: flow.childIds[index] }, priority: 3, availableAt: ctx.under.clock.now() + 30_000 });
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
    expect(JSON.parse(await cipher.decrypt(record.data, cipherContext('test.secret-report', 2)))).toEqual({ secret: 'hunter2' });
    await expect(cipher.decrypt(record.data, cipherContext('test.secret-report', 1))).rejects.toThrow();
    await ctx.work();
    expect(calls).toContain('secret-report:hunter2');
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
    const record = { v: 2, uuid: crypto.randomUUID(), job: 'test.report', data: { tag: 'early' }, tries: 1, backoff: [], dispatchedAt: ctx.under.clock.now(), availableAt: ctx.under.clock.now(), parentOf: flow.id };
    await ctx.under.driver.push('default', JSON.stringify(record), 0);
    expect(await ctx.work()).toMatchObject({ released: 1, failed: 0 });
    expect(calls).toEqual([]);
    expect(reports).toEqual([]);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.startsWith('Holding test.report') && line.message.includes('have not ended'))).toBe(true);
    expect(await ctx.under.driver.counts?.('default')).toMatchObject({ delayed: 3, reserved: 0 });
    expect(await ctx.queue.findBatch(flow.id)).toMatchObject({ pendingJobs: 2, cancelled: false });
    expect(await ctx.under.failed.all()).toEqual([]);
  });

  it('throws a JobResultError for a stored result that cannot be read, and does not leave it out', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);
    vi.spyOn(store, 'results').mockImplementation(async (batch) => (await results(batch)).map((result) => ({ ...result, value: '{"v":99,"data":{"size":1}}' })));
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
  ])('throws a JobResultError for a child result of %s, and not for a child of another class whose result is broken', async (_what, broken) => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);
    const flow = await ctx.queue.flow(ReportJob, { tag: 'a' }, [[LabelJob, { n: 1 }], [ChartJob, { n: 2 }]] as const);
    // Only the label is broken: the chart parent reads on, whatever the label holds.
    vi.spyOn(store, 'results').mockImplementation(async (batch) => (await results(batch)).map((result) => (result.id === flow.childIds[0] ? { ...result, value: broken } : result)));
    await ctx.work();
    expect(readFailures).toEqual([]);
    expect(reports[0]!.charts).toEqual([{ size: 20 }]);
    // Now the chart is the broken one: it is wanted, so the call throws.
    vi.restoreAllMocks();
    const again = await ctx.queue.flow(ReportJob, { tag: 'b' }, [[ChartJob, { n: 3 }]] as const);
    vi.spyOn(store, 'results').mockImplementation(async (batch) => (await results(batch)).map((result) => (result.id === again.childIds[0] ? { ...result, value: broken } : result)));
    await ctx.work();
    expect(readFailures).toHaveLength(1);
    expect(readFailures[0]).toBeInstanceOf(JobResultError);
    expect((readFailures[0] as Error).message).toContain('cannot be read');
  });

  it('throws a QueueError, not an empty list, when the flow is pruned between the read of its children and the read of their results', async () => {
    await using ctx = await setup();
    const store = await storeOf(ctx.under.driver);
    const results = store.results.bind(store);
    vi.spyOn(store, 'results').mockImplementation(async (batch) => {
      await store.prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 });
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
      return found?.members === undefined ? found : { ...found, members: found.members.map(({ id: member, job, state: _real }) => ({ id: member, job, ...(state === undefined ? {} : { state }) }) as never) };
    });
    for (const [n, unknown] of [undefined, 'running'].entries()) {
      state = unknown;
      const flow = await ctx.queue.flow(ReportJob, { tag: `s${n}` }, charts(2), { delay: 30 });
      await ctx.queue.cancelBatch(flow.id);
      await ctx.work();
      expect(failures.at(-1)!.children.map((child) => child.status), String(unknown)).toEqual(['pending', 'pending']);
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
      await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1 });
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
    const record = { v: 2, uuid: crypto.randomUUID(), job: 'test.report', data: { tag: 'late' }, tries: 1, backoff: [], dispatchedAt: ctx.under.clock.now(), availableAt: ctx.under.clock.now(), parentOf: flow.id };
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
    expect((failures[0]!.error as FlowFailedError).failedJobIds.toSorted()).toEqual([two.childIds[0]!, two.childIds[1]!].toSorted());

    for (let n = 10; n < 21; n++) failing.add(n);
    const many = await ctx.queue.flow(ReportJob, { tag: 'b' }, Array.from({ length: 12 }, (_, n) => [ChartJob, { n: 10 + n }] as const), { onChildFailure: 'continue' });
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
    await (await storeOf(ctx.under.driver)).prune({ now: ctx.under.clock.now(), finishedBefore: ctx.under.clock.now() + 1, cancelledBefore: ctx.under.clock.now() + 1 });
    expect(await retry()).toMatchObject({ failed: 0 });
    expect(failures).toHaveLength(2);
    expect(reports).toEqual([]);
    expect(ctx.lines.some((line) => line.level === 'warn' && line.message.includes(`The flow ${flow.id}`))).toBe(true);
  });

  it('refuses a priority on a connection that does not order jobs, and queues nothing', async () => {
    await using ctx = await setup({ driver: (queue) => withoutPriority(queue) });
    const { created } = watch(await storeOf(ctx.under.driver));
    await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 1 })).rejects.toThrow(/does not order jobs by priority/);
    const fake = new QueueFake(ctx.application.container);
    await expect(fake.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 1 })).rejects.toThrow(/does not order jobs by priority/);
    expect(created).toEqual([]);
    expect(fake.dispatchedFlows()).toEqual([]);
    await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).resolves.toMatchObject({ childIds: [expect.any(String)] });
  });

  describe('refuses before it writes anything', () => {
    it('no child, more than 1000, a name over 255 characters, an unknown onChildFailure, a unique key, a child that is no pair, and options that are no object', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [] as never)).rejects.toThrow('flow() needs at least one child job.');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, undefined as never)).rejects.toThrow('flow() needs at least one child job.');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1001))).rejects.toThrow('A flow has at most 1000 children, but this one has 1001.');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { allowFailures: true } as never)).rejects.toThrow('onChildFailure: \'continue\'');
      for (const name of ['then', 'catch', 'finally']) {
        await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { [name]: [ReportJob, { tag: 'x' }] } as never), name).rejects.toThrow('A flow has no then, catch or finally');
      }
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { name: 'x'.repeat(256) })).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { name: 5 as never })).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { onChildFailure: 'ignore' as never })).rejects.toThrow('onChildFailure of a flow is \'fail\' or \'continue\'.');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { unique: 'k' } as never)).rejects.toThrow('flow() queues no unique jobs');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [ChartJob] as never)).rejects.toThrow('Each child of a flow is a job class and its payload');
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { delay: -1 as never })).rejects.toThrow(/A delay must be seconds from 0/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), { priority: 5000 })).rejects.toThrow(/A priority must be a whole number/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1), null as never)).rejects.toThrow('flow() takes its options in an object.');
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a payload that does not match, in the parent or in a child, a parent that is no class, and a job that is not registered', async () => {
      await using ctx = await setup();
      const { created } = watch(await storeOf(ctx.under.driver));
      await expect(ctx.queue.flow(ReportJob, { tag: 5 } as never, charts(1))).rejects.toThrow(/does not match its schema/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [[ChartJob, { n: 1 }], [ChartJob, { n: 'two' } as never]])).rejects.toThrow(/does not match its schema/);
      await expect(ctx.queue.flow('nope' as never, {} as never, charts(1))).rejects.toThrow(/Only job classes can be dispatched/);
      await expect(ctx.queue.flow(NotRegisteredJob, {}, charts(1))).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [[NotRegisteredJob, {}]])).rejects.toThrow(/at most 255 characters/);
      await expect(ctx.queue.flow(class Unknown { static readonly job = 'test.unknown'; static readonly schema = v.object({}); handle() {} }, {}, charts(1))).rejects.toThrow(/not registered/);
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('a parent that names another connection than the children, even when the children name none', async () => {
      await using ctx = await setup({ others: (queue) => ({ 'other-x': queue.driver }) });
      const { created } = watch(await storeOf(ctx.under.driver));
      await expect(ctx.queue.flow(ElsewhereJob, {}, charts(1))).rejects.toThrow(/flow\(\) queues its jobs and its parent on one connection, but they name different ones/);
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, [[ElsewhereJob, {}]])).rejects.toThrow(/on one connection, but they name different ones/);
      expect(created).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(0);
      // Naming the connection puts every job on it.
      await expect(ctx.queue.flow(ElsewhereJob, {}, charts(1), { connection: 'other-x' })).resolves.toMatchObject({ childIds: [expect.any(String)] });
    });

    it('a connection whose driver keeps no flows', async () => {
      await using ctx = await setup({ driver: (queue) => withoutStore(queue) });
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).rejects.toThrow(/The custom queue connection "batch-x" does not keep flows/);
      expect(await ctx.queue.size('default')).toBe(0);
    });

    it('the sync connection, for now', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      await expect(ctx.queue.flow(ReportJob, { tag: 'a' }, charts(1))).rejects.toThrow('flow() runs on a worker\'s connection; the sync connection follows.');
      expect(calls).toEqual([]);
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

    it('refuses the sync connection for now, like the real queue', async () => {
      await using ctx = await setup({ env: { QUEUE_DRIVER: 'sync' } });
      const fake = new QueueFake(ctx.application.container);
      await expect(fake.flow(ReportJob, { tag: 'a' }, charts(1))).rejects.toThrow('flow() runs on a worker\'s connection; the sync connection follows.');
      expect(fake.dispatchedFlows()).toEqual([]);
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
