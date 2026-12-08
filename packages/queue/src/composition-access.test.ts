/* oxlint-disable unicorn/no-thenable -- `then` names the job a batch queues when it succeeded */
import { Clock, createApplication, listen, Logger, type ServiceProviderClass } from '@marmeon/core';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { join } from 'node:path';
import * as v from 'valibot';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { queueUnderTest, silent, type QueueUnderTest } from './__fixtures__/targets.ts';
import { FlowFailedError } from './batches.ts';
import { addToBatch, compositionReads, type CompositionSource } from './composition-access.ts';
import { QueueConnections } from './connections.ts';
import type { QueueComposition } from './driver.ts';
import { JobQueued } from './events.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { JobRegistry, Queue, QueueError, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What a running member, continuation or parent reads of its batch or flow, and what `job.batch.add()` does, must be the same on the `sync` connection
// and on a worker. Every case runs once on each path.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** What the jobs of one test record. A fresh object for each test, so a run that outlives its timeout writes into the object of its own test. */
function fresh() {
  return {
    /** What ran and what was queued, in the order it happened. */
    timeline: [] as string[],
    /** What a job reads of its batch, by the label of its call. */
    answers: new Map<string, unknown>(),
    /** What `failed()` of a parent was told, in order. */
    failures: [] as { job: 'section' | 'summary'; error: Error }[],
    /** What a job does besides recording its run, by name. */
    actions: new Map<string, (job: JobContext) => Promise<void>>(),
  };
}

type Recording = ReturnType<typeof fresh>;

/** The jobs of one test, writing into its own recording. */
function jobsOf(recording: Recording) {
  class MemberJob {
    static readonly job = 'test.member';
    static readonly schema = v.object({ n: v.number() });
    async handle(payload: JobPayload<typeof MemberJob>, job: JobContext): Promise<void> {
      recording.timeline.push(`run:member:${payload.n}`);
      recording.answers.set(`member:${payload.n}:cancelled`, await job.batch!.cancelled());
    }
  }

  class ActionMemberJob {
    static readonly job = 'test.action-member';
    static readonly schema = v.object({ name: v.string() });
    async handle(payload: JobPayload<typeof ActionMemberJob>, job: JobContext): Promise<void> {
      recording.timeline.push(`run:${payload.name}`);
      await recording.actions.get(payload.name)?.(job);
    }

    async failed(payload: JobPayload<typeof ActionMemberJob>, _error: Error, job: JobContext): Promise<void> {
      recording.answers.set(`${payload.name}:failed:cancelled`, await job.batch!.cancelled());
    }
  }

  class CatchJob {
    static readonly job = 'test.catch';
    static readonly schema = v.object({});
    async handle(_payload: unknown, job: JobContext): Promise<void> {
      recording.timeline.push('run:catch');
      recording.answers.set('catch:cancelled', await job.batch!.cancelled());
    }
  }

  class ThenJob {
    static readonly job = 'test.then';
    static readonly schema = v.object({});
    handle(): void {
      recording.timeline.push('run:then');
    }
  }

  class FinallyJob {
    static readonly job = 'test.finally';
    static readonly schema = v.object({});
    async handle(_payload: unknown, job: JobContext): Promise<void> {
      recording.timeline.push('run:finally');
      recording.answers.set('finally:cancelled', await job.batch!.cancelled());
    }
  }

  class ChartJob {
    static readonly job = 'test.chart';
    static readonly schema = v.object({ n: v.number() });
    handle(payload: JobPayload<typeof ChartJob>): void {
      recording.timeline.push(`run:chart:${payload.n}`);
      if (payload.n === 0) throw new Error('chart 0 failed');
    }
  }

  /** The parent of an inner flow, a child of the outer one. */
  class SectionJob {
    static readonly job = 'test.section';
    static readonly schema = v.object({});
    handle(): void {
      recording.timeline.push('run:section');
    }

    failed(_payload: unknown, error: Error): void {
      recording.failures.push({ job: 'section', error });
    }
  }

  /** The parent of the outer flow. */
  class SummaryJob {
    static readonly job = 'test.summary';
    static readonly schema = v.object({});
    handle(): void {
      recording.timeline.push('run:summary');
    }

    failed(_payload: unknown, error: Error): void {
      recording.failures.push({ job: 'summary', error });
    }
  }

  /** Names a connection other than the one the batch is on. */
  class ElsewhereJob {
    static readonly job = 'test.elsewhere';
    static readonly schema = v.object({});
    static readonly connection = 'other-x';
    handle(): void {}
  }

  /** Records every `JobQueued` with the id of its job. */
  class QueuedRecorder {
    handle(event: JobQueued): void {
      recording.timeline.push(`queued:${event.jobId}`);
    }
  }
  /** A member on its own queue, which adds by name like ActionMemberJob. */
  class BulkActionJob {
    static readonly job = 'test.bulk-action';
    static readonly schema = v.object({ name: v.string() });
    static readonly queue = 'bulk';
    async handle(payload: JobPayload<typeof BulkActionJob>, job: JobContext): Promise<void> {
      recording.timeline.push(`run:${payload.name}`);
      await recording.actions.get(payload.name)?.(job);
    }
  }

  return {
    BulkActionJob,
    QueuedRecorder,
    MemberJob,
    ActionMemberJob,
    CatchJob,
    ThenJob,
    FinallyJob,
    ChartJob,
    SectionJob,
    SummaryJob,
    ElsewhereJob,
  };
}

type Path = 'sync' | 'worker';

async function boot(under: QueueUnderTest, path: Path, options: { database?: boolean } = {}) {
  const recording = fresh();
  const jobs = jobsOf(recording);
  const Package = class {
    static queueDrivers = { 'batch-x': () => ({ driver: under.driver, queue: 'default', retryAfterSeconds: 90 }) };
    static failedJobDrivers = { 'failed-x': () => under.failed };
  };

  Object.defineProperty(Package, 'name', { value: 'CompositionAccessPackage' });
  const root = tempDir('marmeon-queue-composition-access-');
  const application = await createApplication(
    {
      root,
      discover: false,
      providers: [
        EncryptionServiceProvider,
        ...(options.database ? [DatabaseServiceProvider] : []),
        QueueServiceProvider,
        Package as unknown as ServiceProviderClass,
      ],
      modules: [
        {
          name: 'test',
          jobs: [
            jobs.BulkActionJob,
            jobs.ElsewhereJob,
            jobs.MemberJob,
            jobs.ActionMemberJob,
            jobs.CatchJob,
            jobs.ThenJob,
            jobs.FinallyJob,
            jobs.ChartJob,
            jobs.SectionJob,
            jobs.SummaryJob,
          ],
          listeners: [listen(JobQueued, jobs.QueuedRecorder)],
        },
      ],
    },
    {
      env: {
        APP_KEY: KEY,
        NODE_ENV: 'test',
        QUEUE_DRIVER: path === 'sync' ? 'sync' : 'batch-x',
        QUEUE_FAILED_DRIVER: 'failed-x',
        ...(options.database ? { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: join(root, 'app.sqlite') } : {}),
      },
      override: (container) => {
        container.instance(Logger, silent);
        container.instance(Clock, under.clock);
      },
    },
  );
  const connections = application.container.make(QueueConnections);
  const queue = application.container.make(Queue);

  return {
    queue,
    recording,
    jobs,
    application,
    connections,
    /** Runs what a dispatch left: on the sync connection the dispatch has run it all. */
    drain: async () => {
      if (path === 'worker') await connections.worker('batch-x', 10).run({ queues: ['default', 'bulk'], stopWhenEmpty: true });
    },
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

/** What the stores of the memory driver are asked to add to a batch, on the worker's driver and on the private one of a sync run alike. */
function watchAdds(): { queue: string; payload: string; priority?: number }[] {
  const added: { queue: string; payload: string; priority?: number }[] = [];
  const composition = MemoryQueueDriver.prototype.composition;
  const spy = vi.spyOn(MemoryQueueDriver.prototype, 'composition').mockImplementation(async function (this: MemoryQueueDriver) {
    const store = (await composition.call(this))!;
    const add = store.add.bind(store);

    return Object.create(store, {
      add: {
        value: async (id: string, pushes: Parameters<typeof add>[1]) => {
          const taken = await add(id, pushes);

          if (taken)
            added.push(
              ...pushes.map(({ queue, payload, priority }) => ({
                queue,
                payload,
                ...(priority === undefined ? {} : { priority }),
              })),
            );

          return taken;
        },
      },
    }) as QueueComposition;
  });

  onTestFinished(() => spy.mockRestore());

  return added;
}

describe.each<Path>(['sync', 'worker'])('what a running job reads of its batch and adds to it, on the %s path', (path) => {
  async function setup(options: { database?: boolean } = {}) {
    const under = await queueUnderTest('memory');

    under.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(under, path, options);

    return {
      ...app,
      under,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await under.close();
      },
    };
  }

  it('skips the members after the one whose failure cancels the batch and counts each of them, and every job that asks reads the batch as cancelled', async () => {
    await using ctx = await setup();
    ctx.recording.actions.set('break', async () => {
      throw new Error('member broke');
    });
    const dispatched = await ctx.queue.batch(
      [
        [ctx.jobs.ActionMemberJob, { name: 'break' }],
        [ctx.jobs.MemberJob, { n: 1 }],
        [ctx.jobs.MemberJob, { n: 2 }],
        [ctx.jobs.MemberJob, { n: 3 }],
      ],
      { then: [ctx.jobs.ThenJob, {}], catch: [ctx.jobs.CatchJob, {}], finally: [ctx.jobs.FinallyJob, {}] },
    );

    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);

    // The three members after the failed one ended unrun and are counted; `then` never ran, `catch` and `finally` ran and saw the cancel.
    expect(ctx.recording.timeline.filter((entry) => entry.startsWith('run:'))).toEqual(['run:break', 'run:catch', 'run:finally']);
    expect(ctx.recording.answers.get('break:failed:cancelled')).toBe(true);
    expect(ctx.recording.answers.get('catch:cancelled')).toBe(true);
    expect(ctx.recording.answers.get('finally:cancelled')).toBe(true);
    expect(ended).toMatchObject({
      totalJobs: 4,
      pendingJobs: 1,
      processedJobs: 3,
      failedJobs: 1,
      cancelled: true,
      finished: true,
    });
  });

  it('reads an open batch as not cancelled inside its member', async () => {
    await using ctx = await setup();
    ctx.recording.actions.set('ask', async (job) => {
      ctx.recording.answers.set('ask:cancelled', await job.batch!.cancelled());
    });
    const dispatched = await ctx.queue.batch([[ctx.jobs.ActionMemberJob, { name: 'ask' }]]);

    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);

    expect(ctx.recording.answers.get('ask:cancelled')).toBe(false);
    expect(ended).toMatchObject({ totalJobs: 1, processedJobs: 1, cancelled: false, finished: true });
  });

  it('fails the outer parent of a nested flow for the inner parent, which failed for the child, and names each step of the chain', async () => {
    await using ctx = await setup();
    const node = ctx.queue.flowNode(ctx.jobs.SectionJob, {}, [[ctx.jobs.ChartJob, { n: 0 }]]);
    const dispatching = ctx.queue.flow(ctx.jobs.SummaryJob, {}, [[ctx.jobs.ChartJob, { n: 5 }]], { flows: [node] });
    // The sync connection throws the failure of the outer parent; a worker leaves it to `failed()` and the failed jobs.
    const flow = path === 'sync' ? undefined : await dispatching;

    if (path === 'sync') await expect(dispatching).rejects.toBeInstanceOf(FlowFailedError);
    await ctx.drain();
    // Neither parent ran, in that order each failed once, and the other child ran.
    expect(ctx.recording.timeline.filter((entry) => entry.startsWith('run:')).toSorted()).toEqual(['run:chart:0', 'run:chart:5']);
    expect(ctx.recording.failures.map((entry) => entry.job)).toEqual(['section', 'summary']);
    const [section, summary] = ctx.recording.failures.map((entry) => entry.error);

    expect(section).toBeInstanceOf(FlowFailedError);
    expect(summary).toBeInstanceOf(FlowFailedError);
    expect((section as FlowFailedError).message).toContain('test.section did not run');
    expect((summary as FlowFailedError).message).toContain('test.summary did not run');
    expect((section as FlowFailedError).failedJobIds).toHaveLength(1);
    expect((summary as FlowFailedError).failedJobIds).toHaveLength(1);
    // The outer parent names the inner parent, and the inner parent the child.
    if (flow !== undefined) {
      const inner = flow.flows[0]!;

      expect((section as FlowFailedError).failedJobIds).toEqual([inner.childIds[0]]);
      expect((summary as FlowFailedError).failedJobIds).toEqual([inner.jobId]);
    } else {
      // The sync connection carries the errors themselves: the chain ends in the error of the child.
      expect((summary as FlowFailedError).cause).toBe(section);
      expect(((section as FlowFailedError).cause as Error).message).toBe('chart 0 failed');
    }
  });

  it('queues the jobs a member adds, counts them, and runs them before then', async () => {
    await using ctx = await setup();
    let ids: string[] = [];

    ctx.recording.actions.set('add', async (job) => {
      ids = await job.batch!.add([
        [ctx.jobs.MemberJob, { n: 10 }],
        [ctx.jobs.MemberJob, { n: 11 }],
      ]);
      ctx.recording.timeline.push('added');
      expect(await job.batch!.get()).toMatchObject({ totalJobs: 3 });
    });
    const dispatched = await ctx.queue.batch([[ctx.jobs.ActionMemberJob, { name: 'add' }]], { then: [ctx.jobs.ThenJob, {}] });

    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);

    expect(ids).toHaveLength(2);
    // The jobs are told as queued before the member returns, and both run before then.
    const afterAdd = ctx.recording.timeline.slice(ctx.recording.timeline.indexOf('run:add'));

    expect(afterAdd).toEqual([
      'run:add',
      `queued:${ids[0]}`,
      `queued:${ids[1]}`,
      'added',
      'run:member:10',
      'run:member:11',
      'run:then',
    ]);
    expect(ended).toMatchObject({ totalJobs: 3, pendingJobs: 0, processedJobs: 3, finished: true, cancelled: false });
  });

  it('queues the jobs a member adds on the queue and with the priority of that member', async () => {
    await using ctx = await setup();
    const pushes = watchAdds();

    ctx.recording.actions.set('add', async (job) => {
      await job.batch!.add([[ctx.jobs.MemberJob, { n: 10 }]]);
    });
    const dispatched = await ctx.queue.batch([[ctx.jobs.BulkActionJob, { name: 'add' }]], { priority: -7 });

    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);

    // The added job has no queue of its own: it goes where the member that added it runs, not to the default queue.
    expect(pushes).toMatchObject([{ queue: 'bulk', priority: -7 }]);
    expect(JSON.parse(pushes[0]!.payload)).toMatchObject({ job: 'test.member', priority: -7 });
    expect(ctx.recording.timeline.filter((entry) => entry.startsWith('run:'))).toEqual(['run:add', 'run:member:10']);
    expect(ended).toMatchObject({ totalJobs: 2, pendingJobs: 0, finished: true });
  });

  it('refuses job.batch.add() inside connections.transaction() with the text that says when to call it, and queues nothing', async () => {
    await using ctx = await setup({ database: true });
    const connections = ctx.application.container.make(Connections);
    const thrown: unknown[] = [];

    ctx.recording.actions.set('in-transaction', async (job) => {
      await connections
        .transaction(async () => {
          await job.batch!.add([[ctx.jobs.MemberJob, { n: 10 }]]);
        })
        .catch((error: unknown) => void thrown.push(error));
    });
    const dispatched = await ctx.queue.batch([[ctx.jobs.ActionMemberJob, { name: 'in-transaction' }]]);

    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);

    expect(thrown).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(QueueError);
    expect((thrown[0] as Error).message).toBe(
      'job.batch.add() queues its jobs at once, so it cannot run inside connections.transaction(): call it after connections.transaction() has returned.',
    );
    expect(ctx.recording.timeline.filter((entry) => entry.startsWith('run:'))).toEqual(['run:in-transaction']);
    expect(ctx.recording.timeline.filter((entry) => entry.startsWith('queued:'))).toHaveLength(1);
    expect(ended).toMatchObject({ totalJobs: 1, finished: true });
  });
});

describe('the access of a running job, asked of the source directly', () => {
  async function setup(kept = true) {
    const under = await queueUnderTest('memory');

    under.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(under, 'worker', { database: true });
    const store = (await under.driver.composition!()) as QueueComposition;
    const events: { connection: string; job: string; totalJobsThen: number | undefined }[] = [];
    let batchId = '';
    const source: CompositionSource = {
      store: async () => (kept ? store : undefined),
      noStore: async () => 'this driver keeps none.',
      connection: 'batch-x',
      registry: app.application.container.make(JobRegistry),
      cipher: () => app.connections.cipher(),
      clock: under.clock,
      warn: () => {},
      // What the store counted when the event went out: a job told as queued must already be written.
      emit: async (event) =>
        void events.push({ connection: event.connection, job: event.job, totalJobsThen: (await store.find(batchId))?.totalJobs }),
    };

    return {
      ...app,
      under,
      store,
      source,
      events,
      watching: (id: string) => void (batchId = id),
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await under.close();
      },
    };
  }

  it('adds to an open batch: the jobs count, the ids come back, and each JobQueued goes out after the store holds the jobs', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ctx.jobs.MemberJob, { n: 1 }]]);

    ctx.watching(dispatched.id);
    const ids = await addToBatch(
      ctx.source,
      'default',
      dispatched.id,
      [
        [ctx.jobs.MemberJob, { n: 10 }],
        [ctx.jobs.MemberJob, { n: 11 }],
      ],
      undefined,
    );

    expect(ids).toHaveLength(2);
    expect((await ctx.store.find(dispatched.id))?.totalJobs).toBe(3);
    expect(await ctx.queue.size('default')).toBe(3);
    // The store counted both jobs when the first event went out.
    expect(ctx.events).toEqual([
      { connection: 'batch-x', job: 'test.member', totalJobsThen: 3 },
      { connection: 'batch-x', job: 'test.member', totalJobsThen: 3 },
    ]);
  });

  it.each(['cancelled', 'finished', 'missing', 'flow'] as const)(
    'refuses to add to a %s batch with a QueueError, tells nothing, queues nothing and leaves the batch as it was',
    async (kind) => {
      await using ctx = await setup();
      let id: string = crypto.randomUUID();

      if (kind === 'flow') id = (await ctx.queue.flow(ctx.jobs.SummaryJob, {}, [[ctx.jobs.MemberJob, { n: 1 }]])).id;
      else if (kind !== 'missing') {
        id = (await ctx.queue.batch([[ctx.jobs.MemberJob, { n: 1 }]])).id;
        if (kind === 'cancelled') await ctx.queue.cancelBatch(id);
        else await ctx.drain();
      }

      ctx.watching(id);
      const before = await ctx.store.find(id);
      const sizeBefore = await ctx.queue.size('default');

      await expect(addToBatch(ctx.source, 'default', id, [[ctx.jobs.MemberJob, { n: 10 }]], undefined)).rejects.toThrow(
        new QueueError(`The batch ${id} takes no more jobs: it is finished, cancelled, a flow or gone.`),
      );
      expect(ctx.events).toEqual([]);
      expect(await ctx.queue.size('default')).toBe(sizeBefore);
      expect((await ctx.store.find(id))?.totalJobs).toBe(before?.totalJobs);
      if (kind === 'cancelled') expect(sizeBefore).toBe(1);
      if (kind === 'finished') expect(sizeBefore).toBe(0);
    },
  );

  it('refuses inside connections.transaction() before it touches the store, with nothing written or told', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ctx.jobs.MemberJob, { n: 1 }]]);

    ctx.watching(dispatched.id);
    const connections = ctx.application.container.make(Connections);

    await expect(
      connections.transaction(() =>
        addToBatch(ctx.source, 'default', dispatched.id, [[ctx.jobs.MemberJob, { n: 10 }]], undefined),
      ),
    ).rejects.toThrow('after connections.transaction() has returned');
    expect(ctx.events).toEqual([]);
    expect((await ctx.store.find(dispatched.id))?.totalJobs).toBe(1);
    expect(await ctx.queue.size('default')).toBe(1);
  });

  it('checks a job that names another connection against the connection the batch was dispatched on, and tells the connection the adding job runs on, not the one of the batch', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ctx.jobs.MemberJob, { n: 1 }]]);

    ctx.watching(dispatched.id);
    await expect(addToBatch(ctx.source, 'default', dispatched.id, [[ctx.jobs.ElsewhereJob, {}]], undefined)).rejects.toThrow(
      new QueueError(
        'test.elsewhere runs on the queue connection "other-x", but the batch lives on "batch-x": a batch keeps its jobs on one connection.',
      ),
    );
    expect((await ctx.store.find(dispatched.id))?.totalJobs).toBe(1);
    expect(ctx.events).toEqual([]);
    await addToBatch(
      { ...ctx.source, batchConnection: () => 'other-x' },
      'default',
      dispatched.id,
      [[ctx.jobs.ElsewhereJob, {}]],
      undefined,
    );
    expect((await ctx.store.find(dispatched.id))?.totalJobs).toBe(2);
    expect(ctx.events).toEqual([{ connection: 'batch-x', job: 'test.elsewhere', totalJobsThen: 2 }]);
  });

  it('refuses to add on a connection that keeps no batches, with the reason', async () => {
    await using ctx = await setup(false);
    await expect(
      addToBatch(ctx.source, 'default', crypto.randomUUID(), [[ctx.jobs.MemberJob, { n: 10 }]], undefined),
    ).rejects.toThrow('The batch-x queue connection keeps no batches: this driver keeps none. There is no batch to add jobs to.');
    expect(ctx.events).toEqual([]);
  });

  it('reads nothing from a connection that keeps no batches: no batch, not cancelled, and an error — never an empty list — for the children of a flow', async () => {
    await using ctx = await setup(false);
    const reads = compositionReads(ctx.source);
    const id = crypto.randomUUID();

    expect(await reads.readBatch(id)).toBeUndefined();
    expect(await reads.readCancelled(id)).toBe(false);
    await expect(reads.readChildren(id)).rejects.toThrow(
      new QueueError(
        `The batch-x queue connection keeps no flows: this driver keeps none. The children of ${id} cannot be read.`,
      ),
    );
    await expect(reads.readChildResults(id, ctx.jobs.MemberJob)).rejects.toThrow(
      new QueueError(
        `The batch-x queue connection keeps no flows: this driver keeps none. The children of ${id} cannot be read.`,
      ),
    );
  });

  it('reads a batch that is there, and says undefined for a batch that is gone, and an error for a flow that is gone', async () => {
    await using ctx = await setup();
    const dispatched = await ctx.queue.batch([[ctx.jobs.MemberJob, { n: 1 }]]);
    const reads = compositionReads(ctx.source);

    expect(await reads.readBatch(dispatched.id)).toMatchObject({ id: dispatched.id, totalJobs: 1 });
    expect(await reads.readCancelled(dispatched.id)).toBe(false);
    await ctx.queue.cancelBatch(dispatched.id);
    expect(await reads.readCancelled(dispatched.id)).toBe(true);
    const gone = crypto.randomUUID();

    expect(await reads.readBatch(gone)).toBeUndefined();
    expect(await reads.readCancelled(gone)).toBeUndefined();
    await expect(reads.readChildren(gone)).rejects.toBeInstanceOf(QueueError);
  });
});
