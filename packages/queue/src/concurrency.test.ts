import { Clock, type Logger } from '@marmeon/core';
import type { TestClock } from '@marmeon/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { silent } from './__fixtures__/targets.ts';
import { AckFailingDriver, app, gate, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import { QueueError } from './registry.ts';
import { JobStuckError } from './worker.ts';

afterEach(() => gate.reset());

describe('a worker with concurrency', () => {
  it('runs exactly N jobs at once, never more, and starts the next as soon as one ends', async () => {
    await using application = await app();
    const { worker, push, driver } = setup(application);

    for (let n = 0; n < 10; n++) await push('cc.hold', { label: `j${n}` });
    const run = worker.run({ queues: ['default'], stopWhenEmpty: true, concurrency: 3 });

    // Job i+3 only starts once job i has ended: with a loop that runs one job at a time, the third never starts.
    for (let n = 0; n < 10; n++) {
      await gate.reached(Math.min(n + 3, 10));
      gate.release(`j${n}`);
    }

    expect(await run).toMatchObject({ processed: 10, reason: 'empty' });
    expect(gate.peak).toBe(3);
    expect(driver.entries()).toEqual([]);
  });

  it('claims in the order of the queues each time a slot is free', async () => {
    await using application = await app();
    const { worker, push } = setup(application);

    await push('cc.hold', { label: 'l1' }, {}, 'low');
    await push('cc.hold', { label: 'l2' }, {}, 'low');
    for (const label of ['h1', 'h2', 'h3']) await push('cc.hold', { label }, {}, 'high');
    const run = worker.run({ queues: ['high', 'low'], stopWhenEmpty: true, concurrency: 2 });

    await gate.reached(2);
    gate.release('h1');
    await gate.reached(3);
    expect(gate.entered, 'a freed slot takes the next job of the high queue before any of the low one').toEqual([
      'h1',
      'h2',
      'h3',
    ]);
    gate.releaseAll();
    expect(await run).toMatchObject({ processed: 5, reason: 'empty' });
    expect(gate.entered.slice(3).sort()).toEqual(['l1', 'l2']);
  });

  it('claims no more than maxJobs attempts, counting those still running', async () => {
    await using application = await app();
    const { worker, push, driver } = setup(application);

    for (let n = 0; n < 8; n++) await push('cc.hold', { label: `j${n}` });
    const run = worker.run({ queues: ['default'], concurrency: 3, maxJobs: 5 });

    await gate.reached(3);
    gate.release('j0');
    await gate.reached(4);
    gate.release('j1');
    await gate.reached(5);
    for (const label of ['j2', 'j3', 'j4']) gate.release(label);
    expect(await run).toMatchObject({ processed: 5, reason: 'max-jobs' });
    expect(gate.entered).toHaveLength(5);
    expect(driver.entries()).toHaveLength(3);
    expect(driver.entries().every((entry) => !entry.reserved && entry.attempts === 0)).toBe(true);
  });

  it('on a stop request lets each running job use the stop timeout, gives back the one that does not finish and reports "interrupted"', async () => {
    await using application = await app();
    const { worker, push, driver } = setup(application);

    await push('cc.hold', { label: 'quick' });
    await push('cc.hold', { label: 'stubborn' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.2, signal: stop.signal });

    await gate.reached(2);
    stop.abort();
    gate.release('quick');
    expect(await run).toMatchObject({ processed: 1, reason: 'interrupted' });
    // The finished job is gone; the other is back, its attempt given back — a job with one try would fail on the next worker otherwise.
    expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
    expect(driver.entries()[0]!.payload).toContain('stubborn');
  });

  it('ends with "stopped" when every running job finishes within the stop timeout', async () => {
    await using application = await app();
    const { worker, push, driver } = setup(application);

    await push('cc.hold', { label: 'a' });
    await push('cc.hold', { label: 'b' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 5, signal: stop.signal });

    await gate.reached(2);
    stop.abort();
    gate.releaseAll();
    expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
    expect(driver.entries()).toEqual([]);
  });

  it('gives the jobs next to a stuck one back before onStuck runs, and calls onStuck once', async () => {
    await using application = await app();
    const { worker, push, driver } = setup(application);

    await push('cc.stuck', { label: 'stuck' });
    await push('cc.polite', { label: 'bystander' });
    const seen: { calls: number; entries: { reserved: boolean; attempts: number; payload: string }[] } = {
      calls: 0,
      entries: [],
    };

    await expect(
      worker.run({
        queues: ['default'],
        concurrency: 2,
        stopTimeout: 0.1,
        onStuck: () => {
          seen.calls++;
          seen.entries = driver.entries().map(({ reserved, attempts, payload }) => ({ reserved, attempts, payload }));
        },
      }),
    ).rejects.toThrow(JobStuckError);
    expect(seen.calls).toBe(1);
    // The bystander is back with its attempt given back; the stuck job keeps its claim until retryAfterSeconds.
    const bystander = seen.entries.find((entry) => entry.payload.includes('bystander'))!;

    expect(bystander).toMatchObject({ reserved: false, attempts: 0 });
    expect(seen.entries.find((entry) => entry.payload.includes('"stuck"'))).toMatchObject({ reserved: true, attempts: 1 });
  });

  it('stops the other jobs and throws the error of a slot that failed on the driver', async () => {
    await using application = await app();
    const driver = new AckFailingDriver({ clock: application.container.make(Clock) });
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'bad', free: true });
    await push('cc.hold', { label: 'bystander' });
    let stuck = 0;

    await expect(worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => stuck++ })).rejects.toThrow(
      'ack down',
    );
    expect(stuck, 'onStuck is for a stuck job only').toBe(0);
    const left = driver.entries().filter((entry) => entry.payload.includes('bystander'));

    expect(left).toMatchObject([{ reserved: false, attempts: 0 }]);
  });

  it('with stopWhenEmpty waits for the running jobs, and takes the successor of a chain before it reports "empty"', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });
    const { worker, push } = setup(application, driver);
    const link = {
      v: 1,
      uuid: crypto.randomUUID(),
      job: 'cc.hold',
      data: { label: 'next' },
      tries: 1,
      backoff: [],
      dispatchedAt: 0,
    };

    await push('cc.hold', { label: 'first' }, { chain: [link] });
    let settled = false;
    const run = worker.run({ queues: ['default'], concurrency: 2, stopWhenEmpty: true }).finally(() => (settled = true));

    await gate.reached(1);
    // The second claim found the queue empty while a job runs: the worker is waiting, not done.
    await driver.claimed(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    gate.release('first');
    await gate.reached(2);
    gate.release('next');
    expect(await run).toMatchObject({ processed: 2, reason: 'empty' });
    expect(gate.entered).toEqual(['first', 'next']);
  });

  it('wakes from its pause when a job ends, to take the successor it handed on', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });
    const { worker, push } = setup(application, driver);
    const link = {
      v: 1,
      uuid: crypto.randomUUID(),
      job: 'cc.hold',
      data: { label: 'next' },
      tries: 1,
      backoff: [],
      dispatchedAt: 0,
    };

    await push('cc.hold', { label: 'first' }, { chain: [link] });
    const stop = new AbortController();
    // A pause of a minute: only a job that ends can end it early.
    const run = worker.run({ queues: ['default'], concurrency: 2, sleep: 60, signal: stop.signal });

    await gate.reached(1);
    await driver.claimed(2);
    await new Promise((resolve) => setImmediate(resolve));
    gate.release('first');
    await gate.reached(2);
    gate.release('next');
    stop.abort();
    expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
  });

  it('wakes the pause too when the job ended during the look at the other queues', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.queuesGate = Promise.withResolvers<void>();
    const { worker, push } = setup(application, driver);
    const link = {
      v: 1,
      uuid: crypto.randomUUID(),
      job: 'cc.hold',
      data: { label: 'next' },
      tries: 1,
      backoff: [],
      dispatchedAt: 0,
    };

    await push('cc.hold', { label: 'first' }, { chain: [link] });
    const stop = new AbortController();
    // A list of queues without `*`: the idle worker looks at the others first, and that look waits for the gate.
    const run = worker.run({ queues: ['default'], concurrency: 2, sleep: 60, signal: stop.signal });

    await gate.reached(1);
    await driver.claimed(2);
    await new Promise((resolve) => setImmediate(resolve));
    gate.release('first');
    // The job has ended — acknowledged, its slot freed — while the look still waits for the gate.
    await driver.acked.promise;
    await new Promise((resolve) => setImmediate(resolve));
    driver.queuesGate.resolve();
    // The successor comes before the pause of a minute is over.
    await gate.reached(2);
    gate.release('next');
    stop.abort();
    expect(await run).toMatchObject({ processed: 2, reason: 'stopped' });
  });

  it('stops the other jobs and throws when a claim fails while a job runs — nothing is left claimed, and onStuck is not called', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.failOn = 2;
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'running' });
    let stuck = 0;

    await expect(worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => stuck++ })).rejects.toThrow(
      'claim down',
    );
    expect(stuck).toBe(0);
    expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
  });

  it('does not start a job whose claim returns after a failure: it goes back, its attempt given back', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.holdOn = 2;
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'bad', free: true });
    await push('cc.hold', { label: 'late' });
    const run = worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1 });
    const outcome = expect(run).rejects.toThrow('ack down');

    // The second claim has taken `late` but is not back; the first job's acknowledgement fails meanwhile.
    await driver.failedAck.promise;
    await new Promise((resolve) => setImmediate(resolve));
    driver.hold.resolve();
    await outcome;
    expect(gate.entered).toEqual(['bad']);
    expect(driver.entries().filter((entry) => entry.payload.includes('"late"'))).toMatchObject([
      { reserved: false, attempts: 0 },
    ]);
  });

  it('does not start a job whose claim returns after a stop request, not even with one slot', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.holdOn = 1;
    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'late' });
    const stop = new AbortController();
    const run = worker.run({ queues: ['default'], signal: stop.signal });

    await driver.claimed(1);
    stop.abort();
    driver.hold.resolve();
    expect(await run).toMatchObject({ processed: 0, reason: 'stopped' });
    expect(gate.entered).toEqual([]);
    expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
  });

  it('keeps a failing release of a late claim from replacing the error of the run', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: application.container.make(Clock) });

    driver.holdOn = 2;
    driver.hangingRelease = undefined;
    const release = driver.release.bind(driver);

    driver.release = async (job, delay, options) => {
      if (job.payload.includes('"late"')) throw new Error('release down');

      return release(job, delay, options);
    };

    const { worker, push } = setup(application, driver);

    await push('cc.hold', { label: 'bad', free: true });
    await push('cc.hold', { label: 'late' });
    const run = worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1 });
    const outcome = expect(run).rejects.toThrow('ack down');

    await driver.failedAck.promise;
    await new Promise((resolve) => setImmediate(resolve));
    driver.hold.resolve();
    await outcome;
  });

  it.each([0, 1.5, Number.NaN, -1])('refuses concurrency %s', async (concurrency) => {
    await using application = await app();
    const { worker } = setup(application);
    const error = await worker.run({ queues: ['default'], stopWhenEmpty: true, concurrency }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(QueueError);
    expect((error as Error).message).toBe(`concurrency must be a whole number ≥ 1, not ${String(concurrency)}.`);
  });

  describe('when a job gets stuck', () => {
    it('calls onStuck for a stuck job that came after another slot failed, and rejects with the stuck error, the first failure as its cause', async () => {
      await using application = await app();
      const driver = new ProbeDriver({ clock: application.container.make(Clock) });
      const { worker, push } = setup(application, driver);

      await push('cc.stuck', { label: 'stuck' });
      await push('cc.hold', { label: 'bad' });
      const calls: string[] = [];
      const outcome = worker
        .run({ queues: ['default'], concurrency: 2, stopTimeout: 0.6, onStuck: (job) => calls.push(job.payload) })
        .catch((thrown: unknown) => thrown);

      // `stuck` ignores its timeout at 0.05 s, and is given up on 0.6 s later. `bad` fails once that timeout has passed; the stop this
      // causes gives `stuck` its own 0.6 s from the failure on — timers of one length run in the order they were set, so the stuck job
      // is given up on first. (The order relies on the grace period of the stuck check and the stop timer both being `stopTimeout` long.)
      await gate.abortOf('stuck');
      gate.release('bad');
      await driver.failedAck.promise;
      const error = await outcome;

      expect(error).toBeInstanceOf(JobStuckError);
      expect((error as Error).cause).toMatchObject({ message: 'ack down' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('"stuck"');
    });

    it('refuses to run again once a run ended with a stuck job', async () => {
      await using application = await app();
      const { worker, push } = setup(application);

      await push('cc.stuck', { label: 'stuck' });
      await expect(worker.run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.1 })).rejects.toThrow(JobStuckError);
      const error = await worker.run({ queues: ['default'], stopWhenEmpty: true }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(QueueError);
      expect((error as Error).message).toMatch(/ended with a JobStuckError.*the process must end/);
    });
  });

  describe('a claim that hangs', () => {
    it('does not hold up the end of a run after a failure: it ends within the stop timeout, and the job the claim returns later goes back', async () => {
      await using application = await app();
      const driver = new ProbeDriver({ clock: application.container.make(Clock) });

      driver.holdOn = 2;
      const { worker, push } = setup(application, driver);

      await push('cc.hold', { label: 'bad', free: true });
      await push('cc.hold', { label: 'late' });
      // The second claim never returns on its own; the first job's acknowledgement fails.
      await expect(worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1 })).rejects.toThrow('ack down');
      expect(gate.entered).toEqual(['bad']);
      // When the claim does return, its job is not started: it is given back with its attempt.
      driver.hold.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(driver.entries().filter((entry) => entry.payload.includes('"late"'))).toMatchObject([
        { reserved: false, attempts: 0 },
      ]);
    });

    it('does not hold up the end of a run after a stop request either', async () => {
      await using application = await app();
      const driver = new ProbeDriver({ clock: application.container.make(Clock) });

      driver.holdOn = 1;
      const { worker, push } = setup(application, driver);

      await push('cc.hold', { label: 'late' });
      const stop = new AbortController();
      const run = worker.run({ queues: ['default'], signal: stop.signal, stopTimeout: 0.1 });

      await driver.claimed(1);
      stop.abort();
      expect(await run).toMatchObject({ processed: 0, reason: 'stopped' });
      driver.hold.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(gate.entered).toEqual([]);
      expect(driver.entries()).toMatchObject([{ reserved: false, attempts: 0 }]);
    });
  });

  describe('a claim that waited', () => {
    // Waiting is simulated on the fake `performance` clock: the claim returns `ageMs` later than it was asked for. The job (timeout 1 s,
    // stop timeout 1 s) needs 2 s, the margin of a `retryAfterSeconds` of 20 is 1 s: a claim that waited 17 s has 3 s left, as much as it needs.
    const guarded = async (
      ageMs: number,
      extra: {
        retryAfterSeconds?: number;
        jobs?: number;
        aged?: number;
        due?: boolean;
        options?: Partial<Parameters<ReturnType<typeof setup>['worker']['run']>[0]>;
      } = {},
    ) => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const warned: string[] = [];
      const capture: Logger = { ...silent, warn: (message: string) => void warned.push(message), child: () => capture };
      const application = await app();
      const clock = application.container.make(Clock) as TestClock;
      const driver = new ProbeDriver({ clock });

      driver.agedClaims = extra.aged ?? 1;
      driver.ageMs = ageMs;
      // A job given back is claimable again after its delay: the test clock moves by it, unless the test wants it to wait.
      if (extra.due !== false) driver.onRelease = (delay) => clock.travel({ seconds: delay });
      const { worker, push } = setup(application, driver, { logger: capture, retryAfterSeconds: extra.retryAfterSeconds ?? 20 });

      for (let n = 0; n < (extra.jobs ?? 1); n++) await push('cc.short', { label: `short${n}` });
      gate.releaseAll();
      try {
        const result = await worker.run({
          queues: ['default'],
          stopWhenEmpty: true,
          stopTimeout: 1,
          sleep: 0.01,
          ...extra.options,
        });

        return { result, driver, warned };
      } finally {
        vi.useRealTimers();
        await application[Symbol.asyncDispose]();
      }
    };

    it('is given back, with its attempt and a pause of one second, when it waited and has no more left than the job needs plus the margin', async () => {
      const { result, driver, warned } = await guarded(17_000);

      // Given back once; it ran on the next claim as its first attempt, and was counted once.
      expect(result).toMatchObject({ processed: 1, released: 0, failed: 0, reason: 'empty' });
      expect(driver.releases).toEqual([{ payload: expect.stringContaining('"short0"'), refund: true, delaySeconds: 1 }]);
      expect(gate.entered).toEqual(['short0']);
      expect(gate.attempts).toEqual([1]);
      expect(warned).toEqual([
        expect.stringMatching(
          /^Gave cc\.short back without running it: its claim waited 17s and has 3s left, but the job may take its timeout plus the stop timeout \(2s\) and the worker keeps a margin of 1s\. It runs again in 1s/,
        ),
      ]);
    });

    it('runs a claim with one millisecond more left than that', async () => {
      const { driver, warned } = await guarded(16_999);

      expect([driver.releases, warned, gate.entered]).toEqual([[], [], ['short0']]);
    });

    it('runs a claim with little left that did not wait, however little: no livelock for a job that barely fits', async () => {
      // A retryAfterSeconds of 2.5 leaves a fresh claim 2.5 s for a job that needs 2 s plus the margin of 1 s.
      const { driver, warned, result } = await guarded(500, { retryAfterSeconds: 2.5 });

      expect([driver.releases, warned, gate.entered, result.processed]).toEqual([[], [], ['short0'], 1]);
    });

    it('counts a given-back job in no way, so maxJobs 1 ends with the good job behind it', async () => {
      // The first claim (short0) waited too long and goes back; the claim after takes short1 — short0 is not due for a second.
      const { result, driver } = await guarded(17_000, { jobs: 2, due: false, options: { maxJobs: 1, stopWhenEmpty: false } });

      expect(result).toMatchObject({ processed: 1, reason: 'max-jobs' });
      expect(gate.entered).toEqual(['short1']);
      expect(driver.entries().map((entry) => ({ attempts: entry.attempts, reserved: entry.reserved }))).toEqual([
        { attempts: 0, reserved: false },
      ]);
    });

    it('warns once for a job, however often it is given back', async () => {
      const { driver, warned } = await guarded(17_000, { aged: 3 });

      expect(driver.releases).toHaveLength(3);
      expect(warned).toHaveLength(1);
      expect(gate.entered).toEqual(['short0']);
    });
  });
});
