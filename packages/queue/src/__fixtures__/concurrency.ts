import { Clock, createApplication, Logger, type Application } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { vi } from 'vitest';
import type { ReleaseOptions, ReservedJob } from '../driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from '../drivers/memory.ts';
import { QueueServiceProvider, type JobContext, type JobPayload } from '../index.ts';
import type { JobEvents } from '../events.ts';
import type { CacheSource } from '../locks.ts';
import { JobRegistry } from '../registry.ts';
import { JobRunner } from '../runner.ts';
import { Worker, type WorkerDependencies } from '../worker.ts';
import { migrate, silent } from './targets.ts';
import { tempDir } from '../../../../scripts/test/temp-dir.js';

const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** What the jobs do: they count who runs and wait for a latch, so a test counts jobs instead of measuring time. */
export const gate = {
  entered: [] as string[],
  attempts: [] as number[],
  aborted: new Map<string, Promise<void>>(),
  running: 0,
  peak: 0,
  everything: false,
  latches: new Map<string, { promise: Promise<void>; open: () => void }>(),
  reaching: [] as { count: number; open: () => void }[],
  latch(label: string) {
    let latch = this.latches.get(label);

    if (!latch) {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => (open = resolve));

      latch = { promise, open };
      this.latches.set(label, latch);
      if (this.everything) open();
    }

    return latch;
  },
  release(label: string) {
    this.latch(label).open();
  },
  releaseAll() {
    this.everything = true;
    for (const latch of this.latches.values()) latch.open();
  },
  /** Resolves when the job of `label` sees its `job.signal` abort (its timeout). */
  abortOf(label: string): Promise<void> {
    let seen = this.aborted.get(label);

    if (!seen) this.aborted.set(label, (seen = new Promise<void>((open) => this.aborting.set(label, open))));

    return seen;
  },
  aborting: new Map<string, () => void>(),
  /** Resolves once `count` jobs have started. */
  reached(count: number): Promise<void> {
    if (this.entered.length >= count) return Promise.resolve();

    return new Promise((open) => this.reaching.push({ count, open }));
  },
  enter(label: string, attempt = 0) {
    this.entered.push(label);
    this.attempts.push(attempt);
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    for (const waiting of this.reaching.filter((one) => one.count <= this.entered.length)) waiting.open();
  },
  reset() {
    this.releaseAll();
    this.entered = [];
    this.attempts = [];
    this.aborted = new Map();
    this.aborting = new Map();
    this.running = 0;
    this.peak = 0;
    this.everything = false;
    this.latches = new Map();
    this.reaching = [];
  },
};

/** Waits for its latch and ignores `job.signal`; `free` returns at once. */
export class HoldJob {
  static readonly job = 'cc.hold';
  static readonly schema = v.object({ label: v.string(), free: v.optional(v.boolean()) });
  static readonly timeout = 1;

  async handle({ label, free }: JobPayload<typeof HoldJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    try {
      if (!free) await gate.latch(label).promise;
    } finally {
      gate.running--;
    }
  }
}

/** Waits for its latch, and stops when its signal aborts. */
export class PoliteJob {
  static readonly job = 'cc.polite';
  static readonly schema = v.object({ label: v.string() });

  async handle({ label }: JobPayload<typeof PoliteJob>, job: JobContext): Promise<void> {
    gate.enter(label);
    try {
      await Promise.race([
        gate.latch(label).promise,
        new Promise<never>((_, reject) =>
          job.signal.addEventListener('abort', () => reject(job.signal.reason as Error), { once: true }),
        ),
      ]);
    } finally {
      gate.running--;
    }
  }
}

/** Ignores its timeout and the grace period after it. */
export class StuckJob {
  static readonly job = 'cc.stuck';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 0.05;

  async handle({ label }: JobPayload<typeof StuckJob>, job: JobContext): Promise<void> {
    gate.enter(label);
    void gate.abortOf(label);
    job.signal.addEventListener('abort', () => gate.aborting.get(label)?.(), { once: true });
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** Within a short timeout, like a job that fits a small retryAfterSeconds. */
export class ShortJob {
  static readonly job = 'cc.short';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 1;

  async handle({ label }: JobPayload<typeof ShortJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    try {
      await gate.latch(label).promise;
    } finally {
      gate.running--;
    }
  }
}

/** A driver whose `ack` of one job fails, as a lost database connection does. */
export class AckFailingDriver extends MemoryQueueDriver {
  override async ack(
    job: ReservedJob,
    next?: Parameters<MemoryQueueDriver['ack']>[1],
    settlement?: Parameters<MemoryQueueDriver['ack']>[2],
  ): Promise<boolean> {
    if (job.payload.includes('"label":"bad"')) throw new Error('ack down');

    return super.ack(job, next, settlement);
  }
}

/** A driver whose claims a test steers: the nth fails, or returns its job only when the test says, or hands out a claim that is old already. */
export class ProbeDriver extends AckFailingDriver {
  calls = 0;
  failOn: number | undefined;
  holdOn: number | undefined;
  readonly hold = Promise.withResolvers<void>();
  /** How many of the first claims wait `ageMs` before they return — on the fake `performance` clock of the test (`vi.useFakeTimers({ toFake: ['performance'] })`). */
  agedClaims = 0;
  ageMs = 0;
  /** Releases whose job never comes back (a driver that hangs), by label. */
  hangingRelease: string | undefined;
  readonly releases: { payload: string; refund: boolean | undefined; delaySeconds: number }[] = [];
  /** What a release does besides the driver's work: a test moves its clock by the delay. */
  onRelease: ((delaySeconds: number) => void) | undefined;
  /** `queues()` — what a look at the other queues asks — never returns. */
  hangingQueues = false;
  /** When set, `queues()` returns only once this resolves. */
  queuesGate: PromiseWithResolvers<void> | undefined;
  readonly failedAck = Promise.withResolvers<void>();
  /** Resolves when a job was acknowledged. */
  readonly acked = Promise.withResolvers<void>();
  readonly #reaching: { count: number; open: () => void }[] = [];

  /** Resolves once `count` claims were asked for. */
  claimed(count: number): Promise<void> {
    if (this.calls >= count) return Promise.resolve();

    return new Promise((open) => this.#reaching.push({ count, open }));
  }

  override async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    const n = ++this.calls;

    for (const waiting of this.#reaching.filter((one) => one.count <= n)) waiting.open();
    if (n === this.failOn) throw new Error('claim down');
    const job = await super.reserve(queues);

    if (n === this.holdOn) await this.hold.promise;
    if (job && n <= this.agedClaims) vi.advanceTimersByTime(this.ageMs);

    return job;
  }

  override async ack(
    job: ReservedJob,
    next?: Parameters<MemoryQueueDriver['ack']>[1],
    settlement?: Parameters<MemoryQueueDriver['ack']>[2],
  ): Promise<boolean> {
    try {
      const acked = await super.ack(job, next, settlement);

      this.acked.resolve();

      return acked;
    } catch (error) {
      this.failedAck.resolve();
      throw error;
    }
  }

  override async release(job: ReservedJob, delaySeconds: number, options: ReleaseOptions = {}): Promise<boolean> {
    this.releases.push({ payload: job.payload, refund: options.refund, delaySeconds });
    // A job given back and claimed again at once would loop for ever: fail the run with a message instead of running out of memory.
    if (this.releases.length > 5)
      throw new Error('released more than 5 times: a job given back is claimed again at once (a livelock)');
    if (this.hangingRelease && job.payload.includes(`"label":"${this.hangingRelease}"`)) await new Promise(() => {});
    const released = await super.release(job, delaySeconds, options);

    this.onRelease?.(delaySeconds);

    return released;
  }

  override async queues(): Promise<string[]> {
    if (this.hangingQueues) await new Promise(() => {});
    await this.queuesGate?.promise;

    return super.queues();
  }
}

export async function app(jobs: readonly (new (...args: never[]) => unknown)[] = []): Promise<Application> {
  const application = await createApplication(
    {
      root: tempDir('marmeon-queue-concurrency-'),
      discover: false,
      providers: [DatabaseServiceProvider, EncryptionServiceProvider, QueueServiceProvider],
      modules: [{ name: 'test', jobs: [HoldJob, PoliteJob, StuckJob, ShortJob, ...jobs] as never }],
    },
    {
      env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY, NODE_ENV: 'test' },
      override: (container) => {
        container.instance(Clock, new TestClock());
        container.instance(Logger, silent);
      },
    },
  );

  await migrate(application.container.make(Connections));

  return application;
}

export function setup(
  application: Application,
  driver: MemoryQueueDriver = new MemoryQueueDriver({ clock: application.container.make(Clock) }),
  extra: {
    clock?: Clock;
    logger?: Logger;
    retryAfterSeconds?: number;
    heartbeat?: boolean;
    events?: JobEvents;
    cache?: CacheSource;
    limits?: WorkerDependencies['limits'];
  } = {},
) {
  const { container } = application;
  const runner = new JobRunner(
    container,
    container.make(JobRegistry),
    async () => container.make((await import('@marmeon/encryption')).Encrypter),
    extra.cache,
  );
  const failed = new MemoryFailedJobStore();
  const worker = new Worker({
    driver,
    connection: 'memory',
    runner,
    failed,
    clock: extra.clock ?? container.make(Clock),
    logger: extra.logger ?? silent,
    ...(extra.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: extra.retryAfterSeconds }),
    ...(extra.heartbeat === undefined ? {} : { heartbeat: extra.heartbeat }),
    ...(extra.events ? { events: extra.events } : {}),
    ...(extra.limits ? { limits: extra.limits } : {}),
  });
  const push = async (job: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}, queue = 'default') => {
    const record = {
      v: 1,
      uuid: crypto.randomUUID(),
      job,
      data,
      tries: 1,
      backoff: [],
      dispatchedAt: container.make(Clock).now(),
      ...extra,
    };

    await driver.push(queue, JSON.stringify(record), 0);

    return record;
  };

  return { driver, worker, push, failed };
}
