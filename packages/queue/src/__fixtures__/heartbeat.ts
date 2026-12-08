import { setTimeout as sleep } from 'node:timers/promises';
import type { Clock, Logger } from '@marmeon/core';
import * as v from 'valibot';
import type { ReservedJob } from '../driver.ts';
import { MemoryQueueDriver } from '../drivers/memory.ts';
import type { JobEvent } from '../events.ts';
import type { JobContext, JobPayload } from '../index.ts';
import { withoutOverlapping } from '../locks.ts';
import { app, gate, setup } from './concurrency.ts';
import { MemoryFailedJobStore } from '../drivers/memory.ts';
import { JobRegistry } from '../registry.ts';
import { JobRunner, type Prepared } from '../runner.ts';
import { Worker } from '../worker.ts';
import { silent } from './targets.ts';

/** What the jobs saw: the reason `job.signal` aborted with, per label. */
export const reasons = new Map<string, unknown>();

/** A job that outlasts any claim of these tests, and stops when its signal aborts. */
export class LongJob {
  static readonly job = 'hb.long';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;

  async handle({ label }: JobPayload<typeof LongJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    const aborted = new Promise<never>((_, reject) =>
      job.signal.addEventListener(
        'abort',
        () => {
          reasons.set(label, job.signal.reason);
          reject(job.signal.reason as Error);
        },
        { once: true },
      ),
    );

    try {
      await Promise.race([gate.latch(label).promise, aborted]);
    } finally {
      gate.running--;
    }
  }
}

/** A job that ignores its signal until its latch opens — a handler Node cannot stop. */
export class DeafJob {
  static readonly job = 'hb.deaf';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;

  async handle({ label }: JobPayload<typeof DeafJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    job.signal.addEventListener('abort', () => reasons.set(label, job.signal.reason), { once: true });
    try {
      await gate.latch(label).promise;
    } finally {
      gate.running--;
    }
  }
}

/** A job whose timeout passes while it runs, and that then ignores the grace period too. */
export class SlowStuckJob {
  static readonly job = 'hb.slow-stuck';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 1.5;

  async handle({ label }: JobPayload<typeof SlowStuckJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    job.signal.addEventListener('abort', () => reasons.set(label, job.signal.reason), { once: true });
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** Runs under a `withoutOverlapping` lock with the default span. */
export class OverlapJob {
  static readonly job = 'hb.overlap';
  static readonly schema = v.object({});
  static readonly timeout = 60;
  static readonly middleware = [withoutOverlapping('key')];
  handle(): void {}
}

/** Takes a `job.once` lock. */
export class OnceJob {
  static readonly job = 'hb.once';
  static readonly schema = v.object({});
  static readonly timeout = 60;
  async handle(_payload: unknown, job: JobContext): Promise<void> {
    await job.once('key', () => {});
  }
}

/** Runs under a `withoutOverlapping` lock with its own span. */
export class OverlapExpiresJob {
  static readonly job = 'hb.overlap-expires';
  static readonly schema = v.object({});
  static readonly timeout = 60;
  static readonly middleware = [withoutOverlapping('key', { expiresAfter: 7 })];
  handle(): void {}
}

/** What a middleware of your own is told. */
export const probes: { holdSeconds: number | undefined; retryAfterSeconds: number | undefined }[] = [];

export class ProbeJob {
  static readonly job = 'hb.probe';
  static readonly schema = v.object({});
  static readonly timeout = 60;
  static readonly middleware = [
    {
      handle(context: { holdSeconds?: number; retryAfterSeconds: number | undefined }, next: () => Promise<void>) {
        probes.push({ holdSeconds: context.holdSeconds, retryAfterSeconds: context.retryAfterSeconds });

        return next();
      },
    },
  ];

  handle(): void {}
}

/** Stuck behind a `withoutOverlapping` lock: it ignores its timeout and the grace period. */
export class LockedStuckJob {
  static readonly job = 'hb.locked-stuck';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 1.5;
  static readonly middleware = [withoutOverlapping('key')];

  async handle({ label }: JobPayload<typeof LockedStuckJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** The calls of `failed()`, by label. */
export const finals: string[] = [];

/** Stops when its signal aborts — with an error, so the attempt ends as a failure that would be final. */
export class FinalJob {
  static readonly job = 'hb.final';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;

  async handle({ label }: JobPayload<typeof FinalJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    await new Promise<never>((_, reject) =>
      job.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }),
    );
  }

  failed(payload: JobPayload<typeof FinalJob>): void {
    finals.push(payload.label);
  }
}

/** Blocks the event loop for longer than a claim holds, then throws. */
export class BusyJob {
  static readonly job = 'hb.busy';
  static readonly schema = v.object({ ms: v.number() });
  static readonly timeout = 60;

  handle({ ms }: JobPayload<typeof BusyJob>): void {
    const end = performance.now() + ms;

    while (performance.now() < end) {
      // Nothing else runs meanwhile: no timer, no renewal.
    }

    throw new Error('busy job failed');
  }
}

/** A timeout of thirty days: more than a `setTimeout` takes. */
export class MonthJob {
  static readonly job = 'hb.month';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = { days: 30 };

  async handle({ label }: JobPayload<typeof MonthJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    job.signal.addEventListener('abort', () => reasons.set(label, job.signal.reason), { once: true });
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** Fails at once; its `failed()` has thirty days, and says whether its signal was aborted within 150 ms. */
export class MonthFinalJob {
  static readonly job = 'hb.month-final';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = { days: 30 };

  handle(): void {
    throw new Error('refused');
  }

  async failed({ label }: JobPayload<typeof MonthFinalJob>, _error: Error, job: JobContext): Promise<void> {
    const aborted = new Promise<boolean>((resolve) => job.signal.addEventListener('abort', () => resolve(true), { once: true }));

    reasons.set(label, (await Promise.race([aborted, sleep(150).then(() => false)])) ? 'aborted' : 'alive');
  }
}

/** Takes its `withoutOverlapping` lock, then runs until its latch opens or its signal aborts. */
export class LockedLongJob {
  static readonly job = 'hb.locked-long';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;
  static readonly middleware = [withoutOverlapping('key')];

  async handle({ label }: JobPayload<typeof LockedLongJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    const aborted = new Promise<never>((_, reject) =>
      job.signal.addEventListener(
        'abort',
        () => {
          reasons.set(label, job.signal.reason);
          reject(job.signal.reason as Error);
        },
        { once: true },
      ),
    );

    try {
      await Promise.race([gate.latch(label).promise, aborted]);
    } finally {
      gate.running--;
    }
  }
}

/** The same, with a lock span of its own: not renewed. */
export class LockedExplicitJob {
  static readonly job = 'hb.locked-explicit';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;
  static readonly middleware = [withoutOverlapping('key', { expiresAfter: 30 })];

  async handle({ label }: JobPayload<typeof LockedExplicitJob>): Promise<void> {
    gate.enter(label);
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** Runs a `job.once` that ends, then keeps running: its lock is released while the job goes on. */
export class OnceThenWaitJob {
  static readonly job = 'hb.once-then-wait';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;

  async handle({ label }: JobPayload<typeof OnceThenWaitJob>, job: JobContext): Promise<void> {
    gate.enter(label);
    await job.once('k', () => sleep(100));
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** Crashes on its first attempt (it never ends), runs on the next; remembers which attempts ran to the end. */
export const ran: number[] = [];

export class CrashJob {
  static readonly job = 'hb.crash';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;
  static readonly middleware = [withoutOverlapping('key')];

  async handle({ label }: JobPayload<typeof CrashJob>, job: JobContext): Promise<void> {
    gate.enter(label, job.attempt);
    if (job.attempt === 1) await gate.latch(label).promise;
    else ran.push(job.attempt);
  }
}

/** Its `failed()` takes a second and a half. */
export class SlowFailedJob {
  static readonly job = 'hb.slow-failed';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 60;

  handle(): void {}

  async failed(): Promise<void> {
    await sleep(1500);
  }
}

/** Timeout of one second; runs until its latch opens. */
export class TimedJob {
  static readonly job = 'hb.timed';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 1;

  async handle({ label }: JobPayload<typeof TimedJob>): Promise<void> {
    gate.enter(label);
    await gate.latch(label).promise;
    gate.running--;
  }
}

/** A short timeout, so what bounds the start of an attempt is short too. */
export class QuickJob {
  static readonly job = 'hb.quick';
  static readonly schema = v.object({ label: v.string() });
  static readonly timeout = 0.2;

  async handle({ label }: JobPayload<typeof QuickJob>): Promise<void> {
    gate.enter(label);
  }
}

/** A cache of the locks of these tests, on a clock the test sets: `get()` of a lock takes it for a span from now when it is free, expired or the lock's own. */
export class ClockCache {
  readonly held = new Map<string, { owner: string; expires: number }>();
  readonly names: string[] = [];
  gets = 0;
  /** When each `get()` began, on `performance.now()`. */
  readonly getAt: number[] = [];
  /** Milliseconds the nth `get()` takes before it answers. */
  getDelay: ((n: number) => number) | undefined;
  /** While set, every `get()` waits for it first. */
  gate: PromiseWithResolvers<void> | undefined;
  /** The answer of the nth `get()` (1-based) of any lock, instead of the cache's: a boolean, or a throw. */
  getHook: ((n: number) => boolean | undefined) | undefined;
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  has = async (): Promise<boolean> => false;
  put = async (): Promise<void> => {};

  lock = (name: string, seconds: number, owner: string = crypto.randomUUID()) => {
    this.names.push(name);

    return {
      name,
      seconds,
      owner,
      get: async (): Promise<boolean> => {
        const n = ++this.gets;

        this.getAt.push(performance.now());
        const delay = this.getDelay?.(n) ?? 0;

        if (delay > 0) await sleep(delay);
        if (this.gate) await this.gate.promise;
        const hooked = this.getHook?.(n);

        if (hooked !== undefined) return hooked;
        const held = this.held.get(name);

        if (held && held.owner !== owner && held.expires > this.#now()) return false;
        this.held.set(name, { owner, expires: this.#now() + seconds * 1000 });

        return true;
      },
      release: async (): Promise<boolean> => {
        const held = this.held.get(name);

        if (!held || held.owner !== owner || held.expires <= this.#now()) return false;
        this.held.delete(name);

        return true;
      },
    };
  };
}

export const jobs = [
  SlowFailedJob,
  TimedJob,
  LockedLongJob,
  LockedExplicitJob,
  OnceThenWaitJob,
  CrashJob,
  QuickJob,
  MonthFinalJob,
  MonthJob,
  LongJob,
  DeafJob,
  SlowStuckJob,
  OverlapJob,
  OnceJob,
  OverlapExpiresJob,
  ProbeJob,
  LockedStuckJob,
  FinalJob,
  BusyJob,
];

export type Call = {
  readonly kind: 'extend' | 'ack' | 'release' | 'fail';
  readonly phase: 'start' | 'end';
  readonly id: string;
  readonly at: number;
};

/** A memory driver that logs its calls (start and end) and whose `extend` a test steers. */
export class SpyDriver extends MemoryQueueDriver {
  readonly calls: Call[] = [];
  /** The answer of the nth `extend` (1-based) — may throw, wait, or never return. Default: the memory driver's. */
  onExtend: ((n: number, job: ReservedJob) => unknown) | undefined;
  extendCalls = 0;
  readonly perJob = new Map<string, number>();
  readonly #reaching: { count: number; open: () => void }[] = [];

  /** Resolves once `count` renewals were asked for. */
  extended(count: number): Promise<void> {
    if (this.extendCalls >= count) return Promise.resolve();

    return new Promise((open) => this.#reaching.push({ count, open }));
  }

  #log(kind: Call['kind'], phase: Call['phase'], job: ReservedJob): void {
    this.calls.push({ kind, phase, id: job.id, at: performance.now() });
  }

  override async extend(job: ReservedJob): Promise<boolean> {
    const n = ++this.extendCalls;

    this.perJob.set(job.id, (this.perJob.get(job.id) ?? 0) + 1);
    this.#log('extend', 'start', job);
    for (const waiting of this.#reaching.filter((one) => one.count <= n)) waiting.open();
    try {
      return (this.onExtend ? await this.onExtend(n, job) : await super.extend(job)) as boolean;
    } finally {
      this.#log('extend', 'end', job);
    }
  }

  override async ack(
    job: ReservedJob,
    next?: Parameters<MemoryQueueDriver['ack']>[1],
    settlement?: Parameters<MemoryQueueDriver['ack']>[2],
  ): Promise<boolean> {
    this.#log('ack', 'start', job);
    try {
      return await super.ack(job, next, settlement);
    } finally {
      this.#log('ack', 'end', job);
    }
  }

  /** Releases of the job with this label never return (a driver that hangs). */
  hangingRelease: string | undefined;
  /** Every release takes this many milliseconds. */
  releaseDelayMs = 0;

  override async release(
    job: ReservedJob,
    delaySeconds: number,
    options?: Parameters<MemoryQueueDriver['release']>[2],
  ): Promise<boolean> {
    this.#log('release', 'start', job);
    if (this.hangingRelease && job.payload.includes(`"label":"${this.hangingRelease}"`)) await never();
    if (this.releaseDelayMs > 0) await sleep(this.releaseDelayMs);
    try {
      return await super.release(job, delaySeconds, options);
    } finally {
      this.#log('release', 'end', job);
    }
  }

  override async fail(job: ReservedJob, settlement?: Parameters<MemoryQueueDriver['fail']>[1]): Promise<boolean> {
    this.#log('fail', 'start', job);
    try {
      return await super.fail(job, settlement);
    } finally {
      this.#log('fail', 'end', job);
    }
  }

  /** The calls of one kind, in order. */
  of(kind: Call['kind']): Call[] {
    return this.calls.filter((call) => call.kind === kind);
  }
}

export const never = () => new Promise<never>(() => {});

/** A worker with renewals on, a log that keeps what it is told, and a spy driver of `retryAfterSeconds`. */
export async function rig(
  retryAfterSeconds: number,
  options: { heartbeat?: boolean; wrap?: (driver: SpyDriver) => MemoryQueueDriver } = {},
) {
  const application = await app(jobs);
  const driver = new SpyDriver({ retryAfterSeconds });
  const warned: string[] = [];
  const debugged: string[] = [];
  const capture: Logger = {
    ...silent,
    warn: (message: string) => void warned.push(message),
    debug: (message: string) => void debugged.push(message),
    child: () => capture,
  };
  const events: JobEvent[] = [];
  const made = setup(application, options.wrap ? options.wrap(driver) : driver, {
    retryAfterSeconds,
    heartbeat: options.heartbeat ?? true,
    logger: capture,
    events: async (event) => void events.push(event),
  });

  return { ...made, application, driver, warned, debugged, events };
}

/** A runner that takes its time to prepare a record: the claim ages, and the renewals start, before the worker decides what to do with it. */
class SlowRunner extends JobRunner {
  prepareMs = 0;

  override async prepare(payload: string): Promise<Prepared> {
    if (this.prepareMs > 0) await sleep(this.prepareMs);

    return super.prepare(payload);
  }
}

/**
 * A worker built by hand (its own runner and cache), for tests that call `process()` on a claim: `driver`, a log that keeps what it is told, the events,
 * the failed jobs. `push` queues a record of one try, or any text for `raw`.
 */
export async function manual(
  retryAfterSeconds: number,
  options: {
    heartbeat?: boolean;
    prepareMs?: number;
    cache?: unknown;
    logger?: (capture: Logger) => Logger;
    clock?: Clock;
    driver?: SpyDriver;
    events?: (event: JobEvent) => Promise<void>;
  } = {},
) {
  const application = await app(jobs);
  const driver = options.driver ?? new SpyDriver({ retryAfterSeconds, ...(options.clock ? { clock: options.clock } : {}) });
  const warned: string[] = [];
  const capture: Logger = { ...silent, warn: (message: string) => void warned.push(message), child: () => capture };
  const events: JobEvent[] = [];
  const { container } = application;
  const runner = new SlowRunner(
    container,
    container.make(JobRegistry),
    async () => undefined as never,
    async () =>
      (options.cache ?? {
        has: async () => false,
        put: async () => {},
        lock: () => ({ get: async () => true, release: async () => {} }),
      }) as never,
  );

  runner.prepareMs = options.prepareMs ?? 0;
  const failed = new MemoryFailedJobStore();
  const worker = new Worker({
    driver,
    connection: 'memory',
    runner,
    failed,
    clock: options.clock ?? ({ now: () => Date.now() } as never),
    logger: options.logger ? options.logger(capture) : capture,
    retryAfterSeconds,
    heartbeat: options.heartbeat ?? true,
    events: options.events ?? (async (event) => void events.push(event)),
  });
  const push = async (job: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    driver.push(
      'default',
      JSON.stringify({ v: 1, uuid: crypto.randomUUID(), job, data, tries: 1, backoff: [], dispatchedAt: Date.now(), ...extra }),
      0,
    );

  return { application, driver, worker, failed, events, warned, push };
}

export async function until(done: () => boolean, ms = 5000): Promise<void> {
  const end = performance.now() + ms;

  while (!done()) {
    if (performance.now() > end) throw new Error('timed out waiting for the condition');
    await sleep(10);
  }
}
