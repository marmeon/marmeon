import { setTimeout as sleep } from 'node:timers/promises';
import { TestClock } from '@marmeon/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app, gate } from './__fixtures__/concurrency.ts';
import { AttemptLocks } from './locks.ts';
import {
  ClockCache,
  finals,
  jobs,
  manual,
  never,
  probes,
  ran,
  reasons,
  rig,
  SpyDriver,
  until,
} from './__fixtures__/heartbeat.ts';
import { silent } from './__fixtures__/targets.ts';
import type { ReservedJob } from './driver.ts';
import { MemoryFailedJobStore, MemoryQueueDriver } from './drivers/memory.ts';
import { JobFailed, JobProcessed, JobProcessing, JobReleased } from './events.ts';
import { ClaimKeeper } from './heartbeat.ts';
import { longTimeout, pause } from './timers.ts';
import { JobRegistry } from './registry.ts';
import { JobRunner } from './runner.ts';
import { JobClaimLostError, JobStuckError, Worker } from './worker.ts';

afterEach(() => {
  gate.reset();
  reasons.clear();
});

describe('a worker that renews claims', () => {
  it('keeps the claim of a job that runs longer than retryAfterSeconds: a second claim does not get it, and it is renewed on every beat', async () => {
    const { application, driver, worker, push } = await rig(1);

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const started = performance.now();
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

    await driver.extended(4);
    expect(performance.now() - started, 'the claim is older than retryAfterSeconds').toBeGreaterThanOrEqual(1000);
    expect(await driver.reserve(['default'])).toBeUndefined();
    expect(await driver.reserveAny()).toBeUndefined();
    gate.release('a');
    expect(await run).toMatchObject({ processed: 1, failed: 0, released: 0, reason: 'empty' });
    expect(driver.entries()).toEqual([]);
    expect(driver.of('ack').filter((call) => call.phase === 'end')).toHaveLength(1);
  });

  it('control: without renewals the same claim is taken again after retryAfterSeconds', async () => {
    const { application, driver, worker, push } = await rig(1, { heartbeat: false });

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

    await gate.reached(1);
    await sleep(1100);
    expect(await driver.reserve(['default'])).toMatchObject({ attempts: 2 });
    expect(driver.extendCalls).toBe(0);
    gate.release('a');
    await run;
  });

  it.each([
    ['the option is off', { heartbeat: false }],
    ['the driver has no extend', { wrap: (driver: SpyDriver) => Object.defineProperty(driver, 'extend', { value: undefined }) }],
    [
      "the driver's extend is not a function",
      { wrap: (driver: SpyDriver) => Object.defineProperty(driver, 'extend', { value: true }) },
    ],
  ])('does not renew when %s', async (_name, options) => {
    const { application, driver, worker, push, warned } = await rig(1, options);

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

    await gate.reached(1);
    await sleep(700);
    gate.release('a');
    await run;
    // A keeper that called a missing or broken `extend` would have warned about it.
    expect([driver.extendCalls, warned]).toEqual([0, []]);
  });

  it('runs one keeper per slot: with concurrency 3 every job is renewed', async () => {
    const { application, driver, worker, push } = await rig(1);

    await using _ = application;
    for (const label of ['a', 'b', 'c']) await push('hb.long', { label });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true, concurrency: 3 });

    await gate.reached(3);
    await until(() => driver.perJob.size === 3 && [...driver.perJob.values()].every((count) => count >= 2));
    expect([...driver.perJob.keys()].sort()).toEqual(['1', '2', '3']);
    gate.releaseAll();
    expect(await run).toMatchObject({ processed: 3 });
    expect(driver.entries()).toEqual([]);
  });

  describe('before an outcome is written', () => {
    it('waits for a renewal in flight: the ack starts only after it came back, and no renewal starts after the ack began', async () => {
      const { application, driver, worker, push } = await rig(2);

      await using _ = application;
      const slow = Promise.withResolvers<void>();

      driver.onExtend = async (n, job) => {
        if (n === 1) await slow.promise;

        return MemoryQueueDriver.prototype.extend.call(driver, job);
      };

      await push('hb.long', { label: 'a' });
      const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

      await driver.extended(1);
      // The job ends while the first renewal is still in flight.
      gate.release('a');
      await sleep(200);
      expect(driver.of('ack'), 'the ack waits for the renewal').toEqual([]);
      slow.resolve();
      expect(await run).toMatchObject({ processed: 1, failed: 0 });
      const order = driver.calls.map((call) => `${call.kind}:${call.phase}`);

      expect(order.slice(0, 4)).toEqual(['extend:start', 'extend:end', 'ack:start', 'ack:end']);
      // Nothing renews after the ack, even once the next beat is due.
      await sleep(900);
      expect(driver.calls.map((call) => `${call.kind}:${call.phase}`)).toEqual(order);
    });

    it('waits for it before a release on an error, too — a refund must not be followed by a renewal of the next claim', async () => {
      const { application, driver, worker, push } = await rig(2);

      await using _ = application;
      const slow = Promise.withResolvers<void>();

      driver.onExtend = async (n, job) => {
        if (n === 1) await slow.promise;

        return MemoryQueueDriver.prototype.extend.call(driver, job);
      };

      // The attempt ends with an abort at the stop request after stopTimeout: the interrupted path, a refunding release.
      await push('hb.long', { label: 'a' });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], stopWhenEmpty: false, stopTimeout: 0.05, signal: stop.signal });

      await driver.extended(1);
      stop.abort();
      await sleep(200);
      expect(driver.of('release'), 'the refund waits for the renewal').toEqual([]);
      slow.resolve();
      expect(await run).toMatchObject({ reason: 'interrupted' });
      const order = driver.calls.map((call) => `${call.kind}:${call.phase}`);

      expect(order.slice(0, 4)).toEqual(['extend:start', 'extend:end', 'release:start', 'release:end']);
      await sleep(900);
      expect(driver.calls.map((call) => `${call.kind}:${call.phase}`)).toEqual(order);
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
    });

    it('keeps renewing a handler that ignores the stop signal until it is given back — the keeper does not end with the handler promise', async () => {
      const { application, driver, worker, push } = await rig(1);

      await using _ = application;
      await push('hb.deaf', { label: 'a' });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], stopWhenEmpty: false, stopTimeout: 1.5, signal: stop.signal });

      await gate.reached(1);
      stop.abort();
      // The stop timeout is longer than the claim: only renewals keep it.
      await driver.extended(4);
      expect(await driver.reserve(['default'])).toBeUndefined();
      expect(await run).toMatchObject({ reason: 'interrupted' });
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
      // The refunding release came after the last renewal that was started.
      const last = driver.of('extend').at(-1)!;

      expect(driver.of('release')[0]!.at).toBeGreaterThanOrEqual(last.at);
    });
  });

  describe('a claim that is lost', () => {
    const lostRun = async (retryAfterSeconds: number, answer: (n: number) => unknown, label = 'a') => {
      const made = await rig(retryAfterSeconds);

      made.driver.onExtend = (n) => answer(n);
      await made.push('hb.long', { label });
      const result = await made.worker.run({ queues: ['default'], stopWhenEmpty: true });

      return { ...made, result };
    };

    it('aborts job.signal with a JobClaimLostError and writes nothing: no ack, release or fail, no failed job, no event but the start, no failed()', async () => {
      const { application, driver, failed, events, warned, result } = await lostRun(1, () => false);

      await using _ = application;
      expect(reasons.get('a')).toBeInstanceOf(JobClaimLostError);
      expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
      expect(await failed.all()).toEqual([]);
      expect(
        events.filter((event) => event instanceof JobFailed || event instanceof JobReleased || event instanceof JobProcessed),
      ).toEqual([]);
      expect(events.filter((event) => event instanceof JobProcessing)).toHaveLength(1);
      expect(warned.filter((line) => /claim is lost/.test(line))).toHaveLength(1);
      expect(driver.extendCalls, 'no renewal after the claim was lost').toBe(1);
    });

    it('does not assume another worker holds the job: false also comes for an expired claim nobody took, so the entry is left as it is', async () => {
      const { application, driver } = await lostRun(1, () => false);

      await using _ = application;
      expect(driver.entries()).toMatchObject([{ reserved: true, attempts: 1 }]);
    });

    it('is lost when a renewal hangs: after retryAfterSeconds minus one interval, with no second renewal started', async () => {
      const started = performance.now();
      const { application, driver, failed, warned, result } = await lostRun(1, () => never());

      await using _ = application;
      expect(performance.now() - started).toBeGreaterThanOrEqual(600);
      expect(reasons.get('a')).toBeInstanceOf(JobClaimLostError);
      expect(driver.extendCalls).toBe(1);
      expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
      expect(await failed.all()).toEqual([]);
      expect(result).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(warned.filter((line) => /claim is lost/.test(line))).toHaveLength(1);
    });

    it('does not write when the answer comes only while the job is ending: the job finished, the renewal says false', async () => {
      const { application, driver, worker, push, failed, events } = await rig(2);

      await using _ = application;
      const slow = Promise.withResolvers<boolean>();

      driver.onExtend = () => slow.promise;
      await push('hb.long', { label: 'a' });
      const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

      await driver.extended(1);
      gate.release('a');
      await sleep(100);
      slow.resolve(false);
      expect(await run).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
      expect(await failed.all()).toEqual([]);
      expect(events.some((event) => event instanceof JobProcessed)).toBe(false);
    });

    it('a handler that ignores the signal ends the worker with a JobStuckError after the grace period — nothing runs next to another worker', async () => {
      const made = await rig(1);

      await using _ = made.application;
      made.driver.onExtend = () => false;
      await made.push('hb.deaf', { label: 'a' });
      const stuck: unknown[] = [];
      const error = await made.worker
        .run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.2, onStuck: (_job, thrown) => stuck.push(thrown) })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JobStuckError);
      expect((error as Error).message).toMatch(
        /lost its claim and did not stop within 0\.2s of job\.signal aborting, or before the claim could be taken/,
      );
      expect(stuck).toHaveLength(1);
      expect(reasons.get('a')).toBeInstanceOf(JobClaimLostError);
      expect([made.driver.of('ack'), made.driver.of('release'), made.driver.of('fail')]).toEqual([[], [], []]);
      gate.release('a');
    });
  });

  describe('a renewal that fails', () => {
    it('throwing is logged once as a warning (then as debug), and the next beat renews: the job goes on and is acknowledged', async () => {
      const { application, driver, worker, push, warned, debugged } = await rig(3);

      await using _ = application;
      // The first renewal throws, the retry after half an interval succeeds — before the claim counts as lost (two thirds of 3 s).
      driver.onExtend = async (n, job) => {
        if (n === 1) throw new Error('database down');

        return MemoryQueueDriver.prototype.extend.call(driver, job);
      };

      await push('hb.long', { label: 'a' });
      const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

      await driver.extended(3);
      gate.release('a');
      expect(await run).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(driver.of('ack').filter((call) => call.phase === 'end')).toHaveLength(1);
      expect(warned.filter((line) => /Could not renew the claim/.test(line) && /database down/.test(line))).toHaveLength(1);
      expect(reasons.has('a')).toBe(false);
      expect(debugged.filter((line) => /Could not renew/.test(line))).toHaveLength(0);
    });

    it('answering anything but a boolean counts as an error, not as a renewal — and a second error is only a debug line', async () => {
      const { application, driver, worker, push, warned, debugged } = await rig(3);

      await using _ = application;
      driver.onExtend = async (n, job) => {
        if (n === 1) return 'yes';
        if (n === 2) throw new Error('again');

        return MemoryQueueDriver.prototype.extend.call(driver, job);
      };

      await push('hb.long', { label: 'a' });
      const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

      await until(() => reasons.has('a') || driver.extendCalls >= 3);
      gate.release('a');
      await run;
      expect(warned.filter((line) => /Could not renew the claim/.test(line))).toHaveLength(1);
      expect(warned.find((line) => /Could not renew the claim/.test(line))).toMatch(/value of type string, not a boolean/);
      expect(debugged.filter((line) => /Could not renew the claim.*again/.test(line))).toHaveLength(1);
    });
  });

  describe('a stuck job', () => {
    it('sends no more renewals once it is stuck', async () => {
      const { application, driver, worker, push } = await rig(3);

      await using _ = application;
      await push('hb.slow-stuck', { label: 'a' });
      const stuck: unknown[] = [];
      const error = await worker
        .run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.1, onStuck: (_job, thrown) => stuck.push(thrown) })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JobStuckError);
      expect(stuck).toHaveLength(1);
      // One renewal (after 1 s) came before the job got stuck (after 1.6 s); the next beat would be due at 2 s.
      expect(driver.extendCalls).toBe(1);
      await sleep(1500);
      expect(driver.extendCalls).toBe(1);
      gate.release('a');
    });

    it('moves the end of the claim forward with each renewal: onStuck waits for the siblings until shortly before the renewed claim ends', async () => {
      const made = await rig(3);

      await using _ = made.application;
      // `b` is given back when `a` is stuck, but its release never returns: only the deadline ends the run.
      const stalled = Promise.withResolvers<void>();
      const release = made.driver.release.bind(made.driver);

      made.driver.release = async (job, delay, options) => {
        if (job.payload.includes('"label":"b"')) {
          await stalled.promise;
        }

        return release(job, delay, options);
      };

      await made.push('hb.slow-stuck', { label: 'a' });
      await made.push('hb.long', { label: 'b' });
      const started = performance.now();
      let calledAt = 0;
      const error = await made.worker
        .run({
          queues: ['default'],
          concurrency: 2,
          stopTimeout: 0.1,
          onStuck: () => {
            calledAt = performance.now();
          },
        })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JobStuckError);
      // The last renewal of `a` before it got stuck (at 1.5 s + 0.1 s) started at 1 s: its claim runs to 4 s, `onStuck` is due one second before.
      // With the claim counted from its start only, the deadline would have passed at 2 s.
      const lastRenewal = made.driver.calls
        .filter((call) => call.kind === 'extend' && call.phase === 'start' && call.id === '1')
        .at(-1)!;

      expect(calledAt).toBeGreaterThanOrEqual(lastRenewal.at + 3000 - 1000 - 50);
      expect(calledAt - started).toBeGreaterThanOrEqual(2900);
      stalled.resolve();
      gate.releaseAll();
    });
  });

  it('counts the end of the claim from before the renewal and never moves it back: `renewed` gets increasing ends no later than the call plus retryAfterSeconds', async () => {
    const { application, driver, worker, push } = await rig(1);

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const job = (await driver.reserve(['default']))!;
    const ends: number[] = [];
    const initialEnd = performance.now() + 1000;

    // A slow first renewal: counted from before the call, the end is earlier than from its answer.
    driver.onExtend = async (n, claimed) => {
      if (n === 1) await sleep(100);

      return MemoryQueueDriver.prototype.extend.call(driver, claimed);
    };

    const processing = worker.process(job, {
      claim: { askedAt: performance.now(), end: initialEnd, renewed: (end) => ends.push(end) },
    });

    await driver.extended(3);
    await until(() => ends.length >= 2);
    gate.release('a');
    await processing;
    const starts = driver
      .of('extend')
      .filter((call) => call.phase === 'start')
      .map((call) => call.at);

    expect(ends.length).toBeGreaterThanOrEqual(2);
    ends.forEach((end, index) => {
      expect(end, 'never later than the start of its call plus the span').toBeLessThanOrEqual(starts[index]! + 1000 + 5);
      expect(end).toBeGreaterThan(index === 0 ? initialEnd : ends[index - 1]!);
    });
  });
});

describe('the locks that guard an attempt', () => {
  // The lock outlives the attempt: with renewals an attempt may run on, until its worker ends, up to timeout + grace + one claim.
  const locked = async (job: string, retryAfterSeconds: number, heartbeat: boolean, stopTimeout?: number) => {
    await using application = await app(jobs);
    const seconds: { name: string; seconds: number }[] = [];
    const cache = {
      has: async () => false,
      put: async () => {},
      lock: (name: string, span: number) => (
        seconds.push({ name, seconds: span }),
        { get: async () => true, release: async () => {} }
      ),
    };
    const { container } = application;
    const runner = new JobRunner(
      container,
      container.make(JobRegistry),
      async () => undefined as never,
      async () => cache as never,
    );
    const driver = new SpyDriver({ retryAfterSeconds });
    const worker = new Worker({
      driver,
      connection: 'memory',
      runner,
      failed: new MemoryFailedJobStore(),
      clock: { now: () => Date.now() } as never,
      logger: silent,
      retryAfterSeconds,
      heartbeat,
    });

    await driver.push(
      'default',
      JSON.stringify({ v: 1, uuid: crypto.randomUUID(), job, data: {}, tries: 1, backoff: [], dispatchedAt: Date.now() }),
      0,
    );
    expect(
      await worker.run({ queues: ['default'], stopWhenEmpty: true, ...(stopTimeout === undefined ? {} : { stopTimeout }) }),
    ).toMatchObject({ processed: 1, failed: 0 });

    return seconds;
  };

  it.each([
    ['hb.overlap', 'queue:overlap:hb.overlap:key'],
    ['hb.once', 'queue:once-lock:key'],
  ])(
    '%s: with renewals the lock holds for a claim, as without: the worker takes it again with each renewal of the claim',
    async (job, name) => {
      expect(await locked(job, 30, true)).toEqual([{ name, seconds: 30 }]);
      expect(await locked(job, 300, true, 5)).toEqual([{ name, seconds: 300 }]);
    },
  );

  it.each([
    ['hb.overlap', 'queue:overlap:hb.overlap:key'],
    ['hb.once', 'queue:once-lock:key'],
  ])('%s: without renewals the lock holds for retryAfterSeconds, as before', async (job, name) => {
    expect(await locked(job, 30, false)).toEqual([{ name, seconds: 30 }]);
  });

  it('withoutOverlapping({ expiresAfter }) wins over the default, with and without renewals', async () => {
    expect(await locked('hb.overlap-expires', 30, true)).toEqual([{ name: 'queue:overlap:hb.overlap-expires:key', seconds: 7 }]);
    expect(await locked('hb.overlap-expires', 30, false)).toEqual([{ name: 'queue:overlap:hb.overlap-expires:key', seconds: 7 }]);
  });

  it('tells a middleware of your own holdSeconds: the claim without renewals, a claim more than the attempt with them', async () => {
    probes.length = 0;
    await locked('hb.probe', 30, true);
    await locked('hb.probe', 30, false);
    expect(probes).toEqual([
      { holdSeconds: 100, retryAfterSeconds: 30 },
      { holdSeconds: 30, retryAfterSeconds: 30 },
    ]);
  });
});

describe('the keeper', () => {
  const claimed = (): ReservedJob => ({ id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 });

  it('waits for a renewal in flight when stopped, and gives up on one that outlasts the claim: it is lost, not written for', async () => {
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = () => never();
    const lost: string[] = [];
    const keeper = new ClaimKeeper(driver, claimed(), {
      retryAfterSeconds: 0.3,
      since: performance.now(),
      onRenewed() {},
      onLost: () => lost.push('lost'),
      onError() {},
    });

    await sleep(120);
    const started = performance.now();

    await keeper.stop();
    expect(keeper.lost).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(lost, 'a stopped keeper has nobody to tell').toEqual([]);
  });

  it('is idempotent and starts nothing after it was stopped', async () => {
    let calls = 0;
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = async () => ++calls > 0;
    const keeper = new ClaimKeeper(driver, claimed(), {
      retryAfterSeconds: 0.3,
      since: performance.now(),
      onRenewed() {},
      onLost() {},
      onError() {},
    });

    await keeper.stop();
    await keeper.stop();
    keeper.halt();
    await sleep(300);
    expect([calls, keeper.lost]).toEqual([0, false]);
  });
});

describe('a claim that cannot be vouched for when the attempt ends', () => {
  it('is lost when the job blocked the event loop past the deadline and then threw: no failed job, no JobFailed, no release', async () => {
    const { application, driver, worker, push, failed, events, warned } = await rig(1);

    await using _ = application;
    await push('hb.busy', { ms: 1500 });
    // One attempt: the claim of this memory driver runs out meanwhile, and a second run of the job would be a failure of its own.
    expect(await worker.run({ queues: ['default'], maxJobs: 1 })).toMatchObject({ processed: 1, failed: 0, released: 0 });
    expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
    expect(await failed.all()).toEqual([]);
    expect(events.some((event) => event instanceof JobFailed || event instanceof JobReleased)).toBe(false);
    expect(warned.filter((line) => /claim is lost/.test(line))).toHaveLength(1);
  });

  it('does not call failed() of a job, nor free its unique lock, when its claim is lost', async () => {
    finals.length = 0;
    const freed: string[] = [];
    const cache = {
      has: async () => false,
      put: async () => {},
      lock: (name: string) => ({ get: async () => true, release: async () => void freed.push(name) }),
    };
    const { application, driver, worker, push, failed } = await manual(1, { cache });

    await using _ = application;
    driver.onExtend = () => false;
    await push('hb.final', { label: 'a' }, { unique: { lock: 'queue:unique:hb.final:k', key: 'k', for: 60, until: 'done' } });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 0 });
    expect(gate.entered, 'the job reached its attempt').toEqual(['a']);
    expect([finals, freed, await failed.all()]).toEqual([[], [], []]);
    expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
  });

  describe('before the job starts', () => {
    // Each guard stands in front of an outcome write. The keeper answers `false`, or hangs: nothing is written, one line is logged.
    type Guard = {
      name: string;
      claimSeconds: number;
      prepareMs: number;
      claimAgedMs?: number;
      raw?: string;
      record?: Record<string, unknown>;
      forceAttempt?: number;
      wrote?: 'fail' | 'release';
    };
    const guards: Guard[] = [
      { name: 'poison', claimSeconds: 1, prepareMs: 450, raw: 'not a record', wrote: 'fail' },
      { name: 'foreign without id', claimSeconds: 1, prepareMs: 450, raw: '{"v":99,"job":"hb.long"}', wrote: 'fail' },
      { name: 'foreign', claimSeconds: 1, prepareMs: 450, record: { v: 99 }, wrote: 'release' },
      { name: 'over tries', claimSeconds: 1, prepareMs: 450, forceAttempt: 2, wrote: 'fail' },
      { name: 'margin release', claimSeconds: 3, prepareMs: 100, claimAgedMs: 1100, wrote: 'release' },
      { name: 'lost before start', claimSeconds: 1, prepareMs: 800 },
    ];

    const attempt = async (guard: Guard, options: { heartbeat: boolean; answer: 'false' | 'hang' }) => {
      const made = await manual(guard.claimSeconds, { heartbeat: options.heartbeat, prepareMs: guard.prepareMs });

      made.driver.onExtend = () => (options.answer === 'false' ? false : never());
      if (guard.raw !== undefined) await made.driver.push('default', guard.raw, 0);
      else await made.push(guard.record ? 'hb.long' : 'hb.long', { label: 'a' }, guard.record ?? {});
      const reserved = (await made.driver.reserve(['default']))!;
      const now = performance.now();
      const claim =
        guard.claimAgedMs === undefined
          ? {}
          : { claim: { askedAt: now - guard.claimAgedMs, end: now - guard.claimAgedMs + guard.claimSeconds * 1000 } };
      const outcome = await made.worker.process(
        guard.forceAttempt === undefined ? reserved : { ...reserved, attempts: guard.forceAttempt },
        claim,
      );

      return { ...made, outcome };
    };

    it.each(guards.flatMap((guard) => (['false', 'hang'] as const).map((answer) => [guard.name, answer, guard] as const)))(
      '%s, renewal answers %s: writes nothing, tells nobody, logs once',
      async (_name, answer, guard) => {
        const { application, driver, failed, events, warned, outcome } = await attempt(guard, { heartbeat: true, answer });

        await using _ = application;
        expect(outcome).toBe('lost');
        expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
        expect(await failed.all()).toEqual([]);
        expect(events).toEqual([]);
        expect(warned.filter((line) => /claim is lost/.test(line))).toHaveLength(1);
      },
    );

    it.each(guards.filter((guard) => guard.wrote))('control, no renewals: %s writes its outcome', async (guard) => {
      const { application, driver, outcome } = await attempt(guard, { heartbeat: false, answer: 'false' });

      await using _ = application;
      expect(outcome).not.toBe('lost');
      expect(driver.of(guard.wrote!).length).toBeGreaterThan(0);
    });
  });

  describe('a claim that waited', () => {
    // A claim asked for 1.2 s ago, with `left` ms to go: the worker gives the job back unless it fits.
    const waited = async (heartbeat: boolean, leftMs: number) => {
      const made = await manual(3, { heartbeat });

      await made.push('hb.long', { label: 'a' });
      const reserved = (await made.driver.reserve(['default']))!;
      const now = performance.now();
      const run = made.worker.process(reserved, { claim: { askedAt: now - 1200, end: now + leftMs } });

      setTimeout(() => gate.release('a'), 150);

      return { ...made, outcome: await run };
    };

    it('runs with renewals when the first renewal fits: more than two intervals and the margin are left', async () => {
      const { application, outcome, warned } = await waited(true, 3500);

      await using _ = application;
      expect([outcome, warned]).toEqual(['processed', []]);
    });

    it('is given back with renewals when less than that is left, and says why', async () => {
      const { application, outcome, warned, driver } = await waited(true, 2900);

      await using _ = application;
      expect(outcome).toBe('returned');
      expect(warned).toEqual([expect.stringMatching(/the first renewal of the claim needs time to land \(2s\)/)]);
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
    });

    it('is given back without renewals when the whole attempt does not fit, and says why', async () => {
      const { application, outcome, warned } = await waited(false, 3500);

      await using _ = application;
      expect(outcome).toBe('returned');
      expect(warned).toEqual([expect.stringMatching(/the job may take its timeout plus the stop timeout \(70s\)/)]);
    });

    // The claim waited so long that its deadline has passed: the job goes back with its attempt, it is not written off as lost.
    const aged = async (answer: 'true' | 'false' | 'hang', agedMs: number, prepareMs = 100) => {
      const made = await manual(3, { prepareMs });

      made.driver.onExtend = (_n, job) =>
        answer === 'true' ? MemoryQueueDriver.prototype.extend.call(made.driver, job) : answer === 'false' ? false : never();
      await made.push('hb.long', { label: 'a' });
      const reserved = (await made.driver.reserve(['default']))!;
      const now = performance.now();

      return {
        ...made,
        outcome: await made.worker.process(reserved, { claim: { askedAt: now - agedMs, end: now - agedMs + 3000 } }),
      };
    };

    it('is given back with its attempt when its deadline passed while it waited: a job with one try is not used up', async () => {
      const { application, outcome, driver } = await aged('true', 2200);

      await using _ = application;
      expect(outcome).toBe('returned');
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
    });

    it('is not given back when a renewal is still out after the claim counted as lost: it could land after the release', async () => {
      // Waited 1.5 s of 3: the deadline (2 s) passes during the 700 ms the record takes to prepare, with the renewal still out.
      const { application, outcome, driver } = await aged('hang', 1500, 700);

      await using _ = application;
      expect(outcome).toBe('lost');
      expect(driver.of('release')).toEqual([]);
      expect(driver.entries()).toMatchObject([{ reserved: true, attempts: 1 }]);
    });

    it('holds a record this worker cannot read with its attempt given back, though the claim waited past its deadline', async () => {
      const made = await manual(3, { prepareMs: 100 });

      await using _ = made.application;
      await made.push('hb.long', { label: 'a' }, { v: 99 });
      const reserved = (await made.driver.reserve(['default']))!;
      const now = performance.now();

      expect(await made.worker.process(reserved, { claim: { askedAt: now - 2200, end: now - 2200 + 3000 } })).toBe('released');
      expect(made.driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
      expect(made.driver.of('release').filter((call) => call.phase === 'end')).toHaveLength(1);
    });

    it.each([['false'], ['hang']] as const)(
      'is not given back when the driver answered %s or a renewal is still out: it could land after the release',
      async (answer) => {
        const { application, outcome, driver } = await aged(answer, 1100);

        await using _ = application;
        expect(outcome).toBe('lost');
        expect(driver.of('release')).toEqual([]);
        expect(driver.entries()).toMatchObject([{ reserved: true, attempts: 1 }]);
      },
    );
  });
});

describe('what a renewal does not survive', () => {
  it('a logger that throws before the first outcome ends the renewals: nothing is renewed after process() rejected', async () => {
    // The job's logger is made before any decision and is the one call there not guarded: its lines (Processing …) are.
    const logger = (capture: any): any => ({
      ...capture,
      child: () => {
        throw new Error('log down');
      },
    });
    const { application, driver, worker, push } = await manual(1, { logger });

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;

    await expect(worker.process(reserved)).rejects.toThrow('log down');
    await sleep(800);
    expect(driver.extendCalls).toBe(0);
  });

  it('an error that cannot be turned into text does not end the renewals, and nothing is rejected unhandled', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);

    process.on('unhandledRejection', listener);
    try {
      const { application, driver, worker, push } = await rig(3);

      await using _ = application;
      driver.onExtend = (n, job) =>
        n === 1 ? Promise.reject(Object.create(null)) : MemoryQueueDriver.prototype.extend.call(driver, job);
      await push('hb.long', { label: 'a' });
      const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

      await driver.extended(2);
      gate.release('a');
      expect(await run).toMatchObject({ processed: 1, failed: 0 });
      await sleep(20);
      expect(unhandled).toEqual([]);
      expect(driver.of('ack').filter((call) => call.phase === 'end')).toHaveLength(1);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('a callback of the owner that throws does not stop the chain', async () => {
    const driver = new MemoryQueueDriver();
    let calls = 0;

    (driver as { extend: unknown }).extend = async () => ++calls > 0;
    const keeper = new ClaimKeeper(
      driver,
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      {
        retryAfterSeconds: 0.3,
        since: performance.now(),
        onRenewed: () => {
          throw new Error('callback down');
        },
        onLost() {},
        onError() {},
      },
    );

    await sleep(350);
    await keeper.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(keeper.lost).toBe(false);
  });

  it('a confirmation that comes after the deadline is no renewal: the call itself blocked the event loop past it', async () => {
    const renewed: number[] = [];
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = async () => {
      const end = performance.now() + 250;

      while (performance.now() < end) {
        // blocked: the deadline (200 ms) passes inside the call
      }

      return true;
    };

    const keeper = new ClaimKeeper(
      driver,
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      { retryAfterSeconds: 0.3, since: performance.now(), onRenewed: (end) => renewed.push(end), onLost() {}, onError() {} },
    );

    await sleep(450);
    expect([renewed, keeper.lost]).toEqual([[], true]);
  });

  it('reads the deadline from the clock when asked, before any timer ran', () => {
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = async () => true;
    const keeper = new ClaimKeeper(
      driver,
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      { retryAfterSeconds: 0.3, since: performance.now(), onRenewed() {}, onLost() {}, onError() {} },
    );

    expect(keeper.lost).toBe(false);
    const end = performance.now() + 250;

    while (performance.now() < end) {
      // blocked
    }

    expect(keeper.lost).toBe(true);
    keeper.halt();
  });

  it('keeps a renewal that is out when the claim counted as lost from being released: stop reports it as abandoned', async () => {
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = () => never();
    const keeper = new ClaimKeeper(
      driver,
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      { retryAfterSeconds: 3, since: performance.now() - 1500, onRenewed() {}, onLost() {}, onError() {} },
    );

    // The beat was due 500 ms ago and hangs; the deadline passes 500 ms from now, before this stop.
    await sleep(700);
    await keeper.stop({ checkClock: false });
    expect([keeper.lost, keeper.abandoned, keeper.refused]).toEqual([true, true, false]);
  });

  it('a renewal of a year does not arm a timer that fires at once', async () => {
    const lost: string[] = [];
    const keeper = new ClaimKeeper(
      new MemoryQueueDriver(),
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      { retryAfterSeconds: 31_536_000, since: performance.now(), onRenewed() {}, onLost: () => lost.push('lost'), onError() {} },
    );

    await sleep(100);
    expect([keeper.lost, lost]).toEqual([false, []]);
    keeper.halt();
  });

  it('longTimeout keeps the process alive unless it is told not to, and pause ends with its signal', async () => {
    const timeouts = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = timeouts();
    const kept = longTimeout(() => {}, 60_000);
    const loose = longTimeout(() => {}, 60_000, { unref: true });

    expect(timeouts() - before, 'only the timer that was not unref-ed counts').toBe(1);
    kept.clear();
    loose.clear();
    const cancel = new AbortController();
    const waiting = pause(60_000, cancel.signal);

    cancel.abort();
    expect(await waiting).toBe(false);
    expect(await pause(1, new AbortController().signal)).toBe(true);
    expect(await pause(60_000, cancel.signal), 'an aborted signal ends it at once').toBe(false);
    expect(timeouts()).toBe(before);
  });

  it('longTimeout waits in pieces for a span longer than setTimeout takes', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const calls: number[] = [];
      const delays: number[] = [];
      const real = globalThis.setTimeout;

      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) => {
        delays.push(delay ?? 0);

        return real(fn, delay);
      }) as never);
      const timer = longTimeout(() => calls.push(1), 2 ** 31 + 5000);

      vi.advanceTimersByTime(2 ** 31 - 1);
      expect(calls).toEqual([]);
      vi.advanceTimersByTime(5001);
      expect(calls).toEqual([1]);
      // Two pieces and a bit: it fires only after the whole span.
      const long = longTimeout(() => calls.push(3), 2 * 2 ** 31 + 5000);

      vi.advanceTimersByTime(2 * 2 ** 31 + 4999);
      expect(calls).toEqual([1]);
      vi.advanceTimersByTime(2);
      expect(calls).toEqual([1, 3]);
      long.clear();
      calls.length = 1;
      // No piece is longer than a `setTimeout` takes, or it would fire after a millisecond.
      expect(delays.length).toBeGreaterThan(2);
      expect(delays.every((delay) => delay <= 2 ** 31 - 1)).toBe(true);
      timer.clear();
      const cleared = longTimeout(() => calls.push(2), 10);

      cleared.clear();
      vi.advanceTimersByTime(20);
      expect(calls).toEqual([1]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe('a stuck job next to another with renewed claims', () => {
  it('gives the neighbour back before onStuck, while the stuck job holds its claim', async () => {
    const { application, driver, worker, push } = await rig(3);

    await using _ = application;
    await push('hb.slow-stuck', { label: 'a' });
    await push('hb.long', { label: 'b' });
    const seen: { entries: ReturnType<SpyDriver['entries']> }[] = [];
    const error = await worker
      .run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => seen.push({ entries: driver.entries() }) })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(JobStuckError);
    expect(seen).toHaveLength(1);
    const [stuck, neighbour] = seen[0]!.entries;

    expect(stuck).toMatchObject({ reserved: true, attempts: 1 });
    expect(neighbour).toMatchObject({ reserved: false, attempts: 0 });
    gate.releaseAll();
  });
});

describe('a claim of a year', () => {
  it('gives the neighbour of a stuck job back before onStuck: the deadline of the stuck job does not fire at once', async () => {
    const { application, driver, worker, push } = await rig(31_536_000);

    await using _ = application;
    await push('hb.slow-stuck', { label: 'a' });
    await push('hb.long', { label: 'b' });
    const seen: ReturnType<SpyDriver['entries']>[] = [];
    const error = await worker
      .run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => seen.push(driver.entries()) })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(JobStuckError);
    expect(seen).toHaveLength(1);
    expect(seen[0]![1]).toMatchObject({ reserved: false, attempts: 0 });
    gate.releaseAll();
  });
});

describe('a job timeout beyond what setTimeout takes', () => {
  it('does not abort job.signal at once: a timeout of thirty days is waited for', async () => {
    const { application, worker, push } = await rig(60);

    await using _ = application;
    await push('hb.month', { label: 'a' });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true });

    await gate.reached(1);
    await sleep(150);
    expect(reasons.has('a'), 'job.signal is still alive').toBe(false);
    gate.release('a');
    expect(await run).toMatchObject({ processed: 1, failed: 0 });
  });

  it('does not abort the signal of failed() at once either', async () => {
    const { application, worker, push } = await rig(60);

    await using _ = application;
    await push('hb.month-final', { label: 'f' });
    expect(await worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({ processed: 1, failed: 1 });
    expect(reasons.get('f')).toBe('alive');
  });
});

describe('the locks of an attempt, renewed with its claim', () => {
  const real = () => performance.now();

  it('end with the claim after a crash: the job runs again after retryAfterSeconds, without using up a try', async () => {
    const clock = new TestClock();
    const cache = new ClockCache(() => clock.now());

    ran.length = 0;
    const first = await manual(30, { cache, clock });

    await using _first = first.application;
    await first.push('hb.crash', { label: 'a' }, { tries: 2 });
    // The first worker takes the job and the lock, and never gets further: it is gone.
    void first.worker.run({ queues: ['default'], stopWhenEmpty: true }).catch(() => {});
    await gate.reached(1);
    expect(cache.held.size).toBe(1);
    clock.travel({ seconds: 31 });
    const second = await manual(30, { cache, clock, driver: first.driver });

    await using _second = second.application;
    expect(await second.worker.run({ queues: ['default'], stopWhenEmpty: true })).toMatchObject({
      processed: 1,
      released: 0,
      failed: 0,
    });
    // Not held back by the lock of the dead worker: waiting for it would be a second attempt, and the last one a job of two tries has.
    expect(ran).toEqual([2]);
    expect(second.driver.entries()).toEqual([]);
    gate.releaseAll();
  });

  it('are renewed during a long run: a second attempt does not get the lock after retryAfterSeconds', async () => {
    const cache = new ClockCache(real);
    const { application, driver, worker, push } = await manual(1, { cache });

    await using _ = application;
    await push('hb.locked-long', { label: 'a' });
    const run = worker.run({ queues: ['default'], maxJobs: 1 });

    await gate.reached(1);
    await until(() => driver.extendCalls >= 4);
    expect(await cache.lock('queue:overlap:hb.locked-long:key', 1).get(), 'another attempt finds the key taken').toBe(false);
    gate.release('a');
    expect(await run).toMatchObject({ processed: 1, failed: 0 });
    expect(cache.held.size, 'released at the end').toBe(0);
  });

  it('do not outlive their release: a lock freed while the job goes on is not taken again', async () => {
    const cache = new ClockCache(real);
    const { application, driver, worker, push } = await manual(1, { cache });

    await using _ = application;
    await push('hb.once-then-wait', { label: 'a' });
    const run = worker.run({ queues: ['default'], maxJobs: 1 });

    await gate.reached(1);
    await until(() => driver.extendCalls >= 3);
    expect(cache.held.size, 'the job.once lock is free').toBe(0);
    expect(cache.gets, 'taken once, never renewed after its release').toBe(1);
    gate.release('a');
    await run;
  });

  it('keep an expiresAfter of your own as it is: not renewed', async () => {
    const cache = new ClockCache(real);
    const { application, driver, worker, push } = await manual(1, { cache });

    await using _ = application;
    await push('hb.locked-explicit', { label: 'a' });
    const run = worker.run({ queues: ['default'], maxJobs: 1 });

    await gate.reached(1);
    await until(() => driver.extendCalls >= 3);
    expect(cache.gets).toBe(1);
    gate.release('a');
    await run;
  });

  it.each([
    ['takes the lock of another owner (a lock that cannot be renewed)', undefined],
    ['fails', 'throw'],
  ] as const)(
    'when the renewal %s the claim is lost: job.signal aborts, nothing is written, the lock of another is never taken',
    async (_name, how) => {
      const cache = new ClockCache(real);
      const { application, driver, worker, push, failed, events } = await manual(1, { cache });

      await using _ = application;
      await push('hb.locked-long', { label: 'a' });
      const run = worker.run({ queues: ['default'], maxJobs: 1 });

      await gate.reached(1);
      if (how === 'throw') cache.getHook = () => Promise.reject(new Error('cache down')) as never;
      else cache.held.set('queue:overlap:hb.locked-long:key', { owner: 'someone else', expires: performance.now() + 60_000 });
      expect(await run).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(reasons.get('a')).toBeInstanceOf(JobClaimLostError);
      expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
      expect(await failed.all()).toEqual([]);
      expect(
        events.some((event) => event instanceof JobProcessed || event instanceof JobFailed || event instanceof JobReleased),
      ).toBe(false);
      if (!how) expect(cache.held.get('queue:overlap:hb.locked-long:key')?.owner, 'never taken over').toBe('someone else');
      // After the claim was lost nothing renews the lock any more.
      const gets = cache.gets;

      await sleep(700);
      expect(cache.gets).toBe(gets);
    },
  );
});

describe('an attempt whose claim is lost while the listeners are called', () => {
  it('never starts the job', async () => {
    const { application, driver, worker, push } = await manual(0.6, {
      events: async (event) => {
        if (event instanceof JobProcessing) await sleep(500);
      },
    });

    await using _ = application;
    driver.onExtend = () => false;
    await push('hb.long', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;

    expect(await worker.process(reserved)).toBe('lost');
    expect(gate.entered, 'the handler never ran').toEqual([]);
    expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
  });
});

describe('a run whose attempt was stopped and then lost its claim', () => {
  it('ends as interrupted, so queue:work exits once the app is down', async () => {
    const { application, driver, worker, push } = await rig(1);

    await using _ = application;
    driver.onExtend = () => never();
    await push('hb.deaf', { label: 'a' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], stopTimeout: 0.5, signal: stop.signal });

    await gate.reached(1);
    stop.abort();
    // The renewal hangs: when the stop timeout is over the claim cannot be vouched for, and the handler still runs in this process.
    expect(await run).toMatchObject({ reason: 'interrupted', processed: 0 });
    expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
    gate.release('a');
  });
});

describe('a claim lost during the middleware', () => {
  it('never enters handle: the lock of withoutOverlapping took longer than the claim held', async () => {
    const cache = new ClockCache(() => performance.now());

    // The lock answers after 1.3 s; the renewal said `false` at about 1 s of a 3 s claim.
    cache.getDelay = (n) => (n === 1 ? 1300 : 0);
    const { application, driver, worker, push } = await manual(3, { cache });

    await using _ = application;
    driver.onExtend = () => false;
    await push('hb.locked-long', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;

    expect(await worker.process(reserved)).toBe('lost');
    expect(gate.entered, 'the handler never ran').toEqual([]);
    expect([driver.of('ack'), driver.of('release'), driver.of('fail')]).toEqual([[], [], []]);
    expect(cache.held.size, 'the lock was released').toBe(0);
  });
});

describe('releasing a lock during a renewal', () => {
  const real = () => performance.now();

  it.each([[false], [true]] as const)('leaves it free afterwards (the claim lost meanwhile: %s)', async (loss) => {
    const cache = new ClockCache(real);
    const lost = new AbortController();
    const locks = new AttemptLocks(lost.signal);
    const lock = cache.lock('x', 60);

    await lock.get();
    const forget = locks.add(lock as never);

    cache.gate = Promise.withResolvers<void>();
    const pass = locks.renew();

    if (loss) {
      // Nothing waits for the renewal: the release comes first, and the renewal takes the lock again when it returns.
      const forgetting = forget();

      lost.abort();
      await forgetting;
      await lock.release();
      cache.gate.resolve();
    } else {
      // The release waits for the renewal: it cannot come before the pass has taken the lock again.
      const done = forget().then(() => lock.release());

      cache.gate.resolve();
      await done;
    }

    await pass;
    // A renewal that comes back after the release takes the lock again; the owner's release afterwards frees it.
    await sleep(20);
    expect(cache.held.size).toBe(0);
  });
});
