/* oxlint-disable unicorn/no-thenable -- `then` names the job a batch queues when it succeeded */
import { Clock, createApplication, listen, Logger, type ServiceProviderClass } from '@marmeon/core';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { queueUnderTest, silent, type QueueUnderTest } from './__fixtures__/targets.ts';
import { FlowFailedError } from './batches.ts';
import { QueueConnections } from './connections.ts';
import { JobQueued } from './events.ts';
import { Queue, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// What a running member, continuation or parent reads of its batch or flow, and what `job.batch.add()` does, must be the same on the `sync` connection
// and on a worker: the two build these accesses on their own. Every case runs once on each path and holds what both must show, so a change that
// moves the accesses into one place keeps the answers.

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** What ran and what was queued, in the order it happened. */
const timeline: string[] = [];
/** What a job reads of its batch, by the label of its call. */
const answers = new Map<string, unknown>();
/** What `failed()` of a parent was told, in order. */
const failures: { job: 'section' | 'summary'; error: Error }[] = [];
/** What a job does besides recording its run, by name. */
const actions = new Map<string, (job: JobContext) => Promise<void>>();
/** The queue of the app being tested, for the jobs that cancel their batch. */
const current: { queue?: Queue } = {};

class MemberJob {
  static readonly job = 'test.member';
  static readonly schema = v.object({ n: v.number() });
  async handle(payload: JobPayload<typeof MemberJob>, job: JobContext): Promise<void> {
    timeline.push(`run:member:${payload.n}`);
    answers.set(`member:${payload.n}:cancelled`, await job.batch!.cancelled());
  }
}

class ActionMemberJob {
  static readonly job = 'test.action-member';
  static readonly schema = v.object({ name: v.string() });
  async handle(payload: JobPayload<typeof ActionMemberJob>, job: JobContext): Promise<void> {
    timeline.push(`run:${payload.name}`);
    await actions.get(payload.name)?.(job);
  }
  async failed(payload: JobPayload<typeof ActionMemberJob>, _error: Error, job: JobContext): Promise<void> {
    answers.set(`${payload.name}:failed:cancelled`, await job.batch!.cancelled());
  }
}

class CatchJob {
  static readonly job = 'test.catch';
  static readonly schema = v.object({});
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    timeline.push('run:catch');
    answers.set('catch:cancelled', await job.batch!.cancelled());
  }
}

class ThenJob {
  static readonly job = 'test.then';
  static readonly schema = v.object({});
  handle(): void {
    timeline.push('run:then');
  }
}

class FinallyJob {
  static readonly job = 'test.finally';
  static readonly schema = v.object({});
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    timeline.push('run:finally');
    answers.set('finally:cancelled', await job.batch!.cancelled());
  }
}

class ChartJob {
  static readonly job = 'test.chart';
  static readonly schema = v.object({ n: v.number() });
  handle(payload: JobPayload<typeof ChartJob>): void {
    timeline.push(`run:chart:${payload.n}`);
    if (payload.n === 0) throw new Error('chart 0 failed');
  }
}

/** The parent of an inner flow, a child of the outer one. */
class SectionJob {
  static readonly job = 'test.section';
  static readonly schema = v.object({});
  handle(): void {
    timeline.push('run:section');
  }
  failed(_payload: unknown, error: Error): void {
    failures.push({ job: 'section', error });
  }
}

/** The parent of the outer flow. */
class SummaryJob {
  static readonly job = 'test.summary';
  static readonly schema = v.object({});
  handle(): void {
    timeline.push('run:summary');
  }
  failed(_payload: unknown, error: Error): void {
    failures.push({ job: 'summary', error });
  }
}

/** Records every `JobQueued` with the id of its job. */
class QueuedRecorder {
  handle(event: JobQueued): void {
    timeline.push(`queued:${event.jobId}`);
  }
}

const JOBS = [MemberJob, ActionMemberJob, CatchJob, ThenJob, FinallyJob, ChartJob, SectionJob, SummaryJob];

type Path = 'sync' | 'worker';

async function boot(under: QueueUnderTest, path: Path) {
  timeline.length = 0;
  answers.clear();
  failures.length = 0;
  actions.clear();
  const Package = class {
    static queueDrivers = { 'batch-x': () => ({ driver: under.driver, queue: 'default', retryAfterSeconds: 90 }) };
    static failedJobDrivers = { 'failed-x': () => under.failed };
  };
  Object.defineProperty(Package, 'name', { value: 'CompositionAccessPackage' });
  const application = await createApplication(
    { root: tempDir('marmeon-queue-composition-access-'), discover: false, providers: [EncryptionServiceProvider, QueueServiceProvider, Package as unknown as ServiceProviderClass], modules: [{ name: 'test', jobs: JOBS, listeners: [listen(JobQueued, QueuedRecorder)] }] },
    {
      env: { APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: path === 'sync' ? 'sync' : 'batch-x', QUEUE_FAILED_DRIVER: 'failed-x' },
      override: (container) => {
        container.instance(Logger, silent);
        container.instance(Clock, under.clock);
      },
    },
  );
  const connections = application.container.make(QueueConnections);
  const queue = application.container.make(Queue);
  current.queue = queue;
  return {
    queue,
    /** Runs what a dispatch left: on the sync connection the dispatch has run it all. */
    drain: async () => {
      if (path === 'worker') await connections.worker('batch-x', 10).run({ queues: ['default'], stopWhenEmpty: true });
    },
    [Symbol.asyncDispose]: () => application[Symbol.asyncDispose](),
  };
}

describe.each<Path>(['sync', 'worker'])('what a running job reads of its batch and adds to it, on the %s path', (path) => {
  async function setup() {
    const under = await queueUnderTest('memory');
    under.clock.freeze(new Date('2031-01-01T00:00:00Z'));
    const app = await boot(under, path);
    return {
      ...app,
      [Symbol.asyncDispose]: async () => {
        await app[Symbol.asyncDispose]();
        await under.close();
      },
    };
  }

  it('skips the members after the one whose failure cancels the batch and counts each of them, and every job that asks reads the batch as cancelled', async () => {
    await using ctx = await setup();
    actions.set('break', async () => {
      throw new Error('member broke');
    });
    const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'break' }], [MemberJob, { n: 1 }], [MemberJob, { n: 2 }], [MemberJob, { n: 3 }]], { then: [ThenJob, {}], catch: [CatchJob, {}], finally: [FinallyJob, {}] });
    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);
    // The three members after the failed one ended unrun and are counted; `then` never ran, `catch` and `finally` ran and saw the cancel.
    expect(timeline.filter((entry) => entry.startsWith('run:'))).toEqual(['run:break', 'run:catch', 'run:finally']);
    expect(answers.get('break:failed:cancelled')).toBe(true);
    expect(answers.get('catch:cancelled')).toBe(true);
    expect(answers.get('finally:cancelled')).toBe(true);
    expect(ended).toMatchObject({ totalJobs: 4, pendingJobs: 1, processedJobs: 3, failedJobs: 1, cancelled: true, finished: true });
  });

  it('reads an open batch as not cancelled inside its member', async () => {
    await using ctx = await setup();
    actions.set('ask', async (job) => {
      answers.set('ask:cancelled', await job.batch!.cancelled());
    });
    const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'ask' }]]);
    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);
    expect(answers.get('ask:cancelled')).toBe(false);
    expect(ended).toMatchObject({ totalJobs: 1, processedJobs: 1, cancelled: false, finished: true });
  });

  it('fails the outer parent of a nested flow for the inner parent, which failed for the child, and names each step of the chain', async () => {
    await using ctx = await setup();
    const node = ctx.queue.flowNode(SectionJob, {}, [[ChartJob, { n: 0 }]]);
    const dispatching = ctx.queue.flow(SummaryJob, {}, [[ChartJob, { n: 5 }]], { flows: [node] });
    // The sync connection throws the failure of the outer parent; a worker leaves it to `failed()` and the failed jobs.
    const flow = path === 'sync' ? undefined : await dispatching;
    if (path === 'sync') await expect(dispatching).rejects.toBeInstanceOf(FlowFailedError);
    await ctx.drain();
    // Neither parent ran, in that order each failed once, and the other child ran.
    expect(timeline.filter((entry) => entry.startsWith('run:')).toSorted()).toEqual(['run:chart:0', 'run:chart:5']);
    expect(failures.map((entry) => entry.job)).toEqual(['section', 'summary']);
    const [section, summary] = failures.map((entry) => entry.error);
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
    actions.set('add', async (job) => {
      ids = await job.batch!.add([[MemberJob, { n: 10 }], [MemberJob, { n: 11 }]]);
      timeline.push('added');
      expect(await job.batch!.get()).toMatchObject({ totalJobs: 3 });
    });
    const dispatched = await ctx.queue.batch([[ActionMemberJob, { name: 'add' }]], { then: [ThenJob, {}] });
    await ctx.drain();
    const ended = path === 'sync' ? dispatched : await ctx.queue.findBatch(dispatched.id);
    expect(ids).toHaveLength(2);
    // The jobs are told as queued before the member returns, and both run before then.
    const afterAdd = timeline.slice(timeline.indexOf('run:add'));
    expect(afterAdd).toEqual(['run:add', `queued:${ids[0]}`, `queued:${ids[1]}`, 'added', 'run:member:10', 'run:member:11', 'run:then']);
    expect(ended).toMatchObject({ totalJobs: 3, pendingJobs: 0, processedJobs: 3, finished: true, cancelled: false });
  });
});
