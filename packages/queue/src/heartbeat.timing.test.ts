import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gate } from './__fixtures__/concurrency.ts';
import { ClockCache, manual, never, reasons, rig } from './__fixtures__/heartbeat.ts';
import { JobProcessing } from './events.ts';
import type { ReservedJob } from './driver.ts';
import { MemoryQueueDriver } from './drivers/memory.ts';
import { ClaimKeeper } from './heartbeat.ts';
import { JobStuckError } from './worker.ts';

// What a worker does with a claim it renews depends on how much of the claim is left, which is wall-clock time: these tests run alone.
afterEach(() => {
  gate.reset();
  reasons.clear();
});

describe('a job that ignores job.signal after its claim was lost', () => {
  it('ends the worker before another worker can take the job, though the stop timeout is longer than the claim', async () => {
    const { application, driver, worker, push } = await rig(1);

    await using _ = application;
    // The renewal hangs: the claim counts as lost after two thirds of a second. The grace period is two seconds, the claim lasts one.
    driver.onExtend = () => never();
    await push('hb.deaf', { label: 'a' });
    let stuckAt: number | undefined;
    let stolen = false;
    const poll = setInterval(() => {
      if (stuckAt !== undefined || stolen) return;
      void driver.reserve(['default']).then((job) => {
        if (job && stuckAt === undefined) stolen = true;
      });
    }, 25);

    try {
      const error = await worker
        .run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 2, onStuck: () => (stuckAt = performance.now()) })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(JobStuckError);
      expect(stuckAt, 'onStuck ran').toBeDefined();
      expect(stolen, 'no second claim took the job before onStuck').toBe(false);
    } finally {
      clearInterval(poll);
      gate.release('a');
    }
  });
});

describe('a stuck job with renewals', () => {
  it('calls onStuck without waiting for a renewal that hangs', async () => {
    const { application, driver, worker, push } = await rig(3);

    await using _ = application;
    driver.onExtend = () => never();
    await push('hb.slow-stuck', { label: 'a' });
    const started = performance.now();
    const error = await worker
      .run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.1, onStuck: () => {} })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(JobStuckError);
    // The claim would count as lost at 2 s; the stuck job is given up on at 1.6 s.
    expect(performance.now() - started).toBeLessThan(1900);
    expect(driver.extendCalls).toBe(1);
    gate.release('a');
  });

  it('keeps the lock of withoutOverlapping until onStuck: the job is stuck on its renewed claim, behind a sibling whose release hangs', async () => {
    const held = new Map<string, number>();
    const cache = {
      has: async () => false,
      put: async () => {},
      lock: (name: string, seconds: number) => ({
        get: async () => {
          if ((held.get(name) ?? 0) > performance.now()) return false;
          held.set(name, performance.now() + seconds * 1000);

          return true;
        },
        release: async () => void held.delete(name),
      }),
    };
    const { application, driver, worker, push } = await manual(4, { cache });

    await using _ = application;
    driver.hangingRelease = 'sibling';
    await push('hb.locked-stuck', { label: 'stuck' });
    await push('hb.long', { label: 'sibling' });
    let heldAtStuck: boolean | undefined;
    // The stuck job runs 1.5 s and is renewed once (at 1.33 s); its claim runs to 5.33 s and the worker ends a second before. A lock for
    // `retryAfterSeconds` alone, taken at the start, would be gone by 4 s.
    const error = await worker
      .run({
        queues: ['default'],
        concurrency: 2,
        stopTimeout: 0.1,
        onStuck: () => {
          heldAtStuck = (held.get('queue:overlap:hb.locked-stuck:key') ?? 0) > performance.now();
        },
      })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(JobStuckError);
    expect(heldAtStuck).toBe(true);
    gate.releaseAll();
  }, 20_000);
});

describe('the start of an attempt', () => {
  it('is bounded: a listener that hangs does not keep the claim renewed for ever', async () => {
    const { application, driver, worker, push, warned } = await manual(1, {
      events: async (event) => (event instanceof JobProcessing ? never() : undefined),
    });

    await using _ = application;
    await push('hb.quick', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;

    // The job may take 0.2 s and its stop timeout is 0.2 s: it must start within 0.4 s of its claim.
    void worker.process(reserved, { stopTimeout: 0.2 });
    await sleep(1800);
    expect(warned).toEqual([expect.stringMatching(/did not start within 0s of its claim/)]);
    expect(driver.extendCalls, 'no renewal after the bound').toBeLessThanOrEqual(1);
    // Not renewed for longer than a claim: another worker takes the job.
    expect(await driver.reserve(['default'])).toMatchObject({ attempts: 2 });
    expect(gate.entered).toEqual([]);
  });
});

describe('the bound before the start of an attempt', () => {
  it('ends with the decision: a job that fails before it starts, with a slow failed(), is not reported as one that did not start', async () => {
    const { application, driver, worker, push, warned } = await manual(1);

    await using _ = application;
    driver.onExtend = () => true;
    await push('hb.slow-failed', { label: 'a' });
    // Over its tries: claimed once (a worker that died), claimed again as attempt 2 of 1. It fails before it starts, and failed() takes 1.5 s,
    // more than the claim holds.
    await driver.release((await driver.reserve(['default']))!, 0);
    const reserved = (await driver.reserve(['default']))!;

    expect(reserved.attempts).toBe(2);
    expect(await worker.process(reserved)).toBe('failed');
    expect(driver.entries()).toEqual([]);
    expect(warned.filter((line) => /did not start/.test(line))).toEqual([]);
  }, 15_000);

  it('ends with the decision to give a claim that waited back: a slow release is not reported as a job that did not start', async () => {
    const { application, driver, worker, push, warned } = await manual(3);

    await using _ = application;
    driver.releaseDelayMs = 2200;
    await push('hb.long', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;
    const now = performance.now();

    // Waited 1.1 s of 3: it goes back. The bound (3 s from the claim) would pass during the release, which takes 2.2 s.
    expect(await worker.process(reserved, { claim: { askedAt: now - 1100, end: now - 1100 + 3000 } })).toBe('returned');
    expect(warned.filter((line) => /did not start/.test(line))).toEqual([]);
  }, 15_000);

  it('ends with process() when it throws before any decision', async () => {
    // The job's logger is made before any decision and is the one call there not guarded: its lines (Processing …) are.
    const logger = (capture: any): any => ({
      ...capture,
      child: () => {
        throw new Error('log down');
      },
    });
    const { application, driver, worker, push, warned } = await manual(1, { logger });

    await using _ = application;
    await push('hb.long', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;

    await expect(worker.process(reserved)).rejects.toThrow('log down');
    await sleep(1300);
    expect(warned.filter((line) => /did not start/.test(line))).toEqual([]);
  });
});

describe('the start of an attempt, bounded from the claim', () => {
  it('covers reading the record too: a record that takes for ever to prepare does not keep the claim renewed', async () => {
    // Nothing is known of the job yet, so the claim (1 s) is the bound.
    const { application, driver, worker, push, warned } = await manual(1, { prepareMs: 4000 });

    await using _ = application;
    await push('hb.quick', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;
    const processing = worker.process(reserved, { stopTimeout: 0.2 });

    await sleep(2200);
    expect(await driver.reserve(['default']), 'not renewed any more: another worker takes it').toMatchObject({ attempts: 2 });
    expect(await processing).toBe('lost');
    // One line, the bound's: the drop that follows does not say it again.
    expect(warned).toEqual([expect.stringMatching(/did not start within 1s of its claim/)]);
    expect(gate.entered).toEqual([]);
  }, 15_000);

  it('ends with the start: a job that runs longer than the bound is not cut off by it', async () => {
    // Timeout 1 s, stop timeout 0.2 s: the bound is 1.2 s; the listener takes 0.5 s and the job runs 1 s, so it ends at 1.5 s.
    const { application, driver, worker, push } = await manual(3, {
      events: async (event) => {
        if (event instanceof JobProcessing) await sleep(500);
      },
    });

    await using _ = application;
    await push('hb.timed', { label: 'a' });
    const reserved = (await driver.reserve(['default']))!;
    const processing = worker.process(reserved, { stopTimeout: 0.2 });

    await gate.reached(1);
    setTimeout(() => gate.release('a'), 1000);
    expect(await processing).toBe('processed');
  }, 15_000);
});

describe('the renewal of locks', () => {
  it('takes the locks after the answer of the renewal of the claim, never before', async () => {
    const cache = new ClockCache(() => performance.now());
    const { application, driver, worker, push } = await manual(1, { cache });

    await using _ = application;
    await push('hb.locked-long', { label: 'a' });
    const run = worker.run({ queues: ['default'], maxJobs: 1 });

    await gate.reached(1);
    while (driver.of('extend').filter((call) => call.phase === 'end').length < 3) await sleep(20);
    gate.release('a');
    await run;
    const answered = driver
      .of('extend')
      .filter((call) => call.phase === 'end')
      .map((call) => call.at);
    const renewals = cache.getAt.slice(1);

    expect(renewals.length).toBeGreaterThanOrEqual(3);
    // The lock ends after the claim does: its renewal starts after the claim's has been answered.
    renewals.slice(0, 3).forEach((at, index) => expect(at).toBeGreaterThanOrEqual(answered[index]!));
  });

  it('does not report a renewal that finished its locks after the claim was given up meanwhile', async () => {
    const driver = new MemoryQueueDriver();

    (driver as { extend: unknown }).extend = async () => true;
    const renewed: number[] = [];
    const keeper = new ClaimKeeper(
      driver,
      { id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 },
      {
        retryAfterSeconds: 0.6,
        since: performance.now(),
        onRenewed: (end) => renewed.push(end),
        // The beat is at 200 ms, the locks take 100 ms, the claim is given up at 250 ms, well before the deadline (400 ms).
        renewLocks: async () => {
          await sleep(100);

          return true;
        },
        onLost() {},
        onError() {},
      },
    );

    await sleep(250);
    keeper.expire();
    await sleep(150);
    expect([renewed, keeper.lost]).toEqual([[], true]);
  });
});

describe('the deadline of a stuck job', () => {
  it('keeps the process alive until onStuck: the loop arms its timers without unref, so an idle process does not exit 0 first', async () => {
    const armed: { timer: NodeJS.Timeout; delay: number }[] = [];
    let spying = false;
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) => {
      const timer = real(fn, delay);

      if (spying) armed.push({ timer, delay: delay ?? 0 });

      return timer;
    }) as never);

    try {
      const logger = (capture: any): any => ({ ...capture, error: () => void (spying = true), child: () => logger(capture) });
      const { application, driver, worker, push } = await manual(4, { logger });

      await using _ = application;
      driver.hangingRelease = 'sibling';
      await push('hb.locked-stuck', { label: 'stuck' });
      await push('hb.long', { label: 'sibling' });
      let atStuck: boolean[] = [];

      await worker
        .run({
          queues: ['default'],
          concurrency: 2,
          stopTimeout: 0.1,
          onStuck: () => (atStuck = armed.filter((one) => one.delay > 1500).map((one) => one.timer.hasRef())),
        })
        .catch(() => {});
      // The deadline timer (seconds away) is among them, and none of them lets go of the process.
      expect(atStuck.length).toBeGreaterThan(0);
      expect(atStuck.every(Boolean)).toBe(true);
      gate.releaseAll();
    } finally {
      spy.mockRestore();
    }
  }, 20_000);
});

describe('the keeper, by the clock', () => {
  const claimed = (): ReservedJob => ({ id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 });
  const keep = (extend: (n: number) => unknown, since = performance.now()) => {
    const driver = new MemoryQueueDriver();
    let n = 0;

    (driver as { extend: unknown }).extend = async () => extend(++n);
    const events: { renewed: number[]; lostAt?: number } = { renewed: [] };
    const started = performance.now();
    const keeper = new ClaimKeeper(driver, claimed(), {
      retryAfterSeconds: 0.3,
      since,
      onRenewed: (end) => events.renewed.push(end),
      onLost: () => (events.lostAt = performance.now() - started),
      onError() {},
    });

    return { keeper, events, started };
  };

  it('counts the deadline from the start of a slow renewal, not from its answer', async () => {
    // Beats every 100 ms, the deadline is 200 ms after the last confirmed start. The first renewal starts at 100 ms and takes 80 ms.
    const { keeper, events } = keep((n) => (n === 1 ? sleep(80).then(() => true) : never()));

    await sleep(450);
    expect(events.renewed).toHaveLength(1);
    // Lost at 100 + 200 = 300 ms; counted from its answer (180 ms) it would be 380 ms.
    expect(events.lostAt).toBeGreaterThanOrEqual(280);
    expect(events.lostAt).toBeLessThan(350);
    await keeper.stop();
  });

  it('counts the deadline from the moment the claim was asked for', async () => {
    const { keeper, events } = keep(() => never(), performance.now() - 150);

    await sleep(200);
    // 200 ms after the claim was asked for, which is 50 ms from now.
    expect(events.lostAt).toBeLessThan(120);
    await keeper.stop();
  });

  it('ignores a confirmation that comes after the claim was lost: no renewal is reported, the claim stays lost', async () => {
    const answer = Promise.withResolvers<boolean>();
    const { keeper, events } = keep((n) => (n === 1 ? answer.promise : never()));

    await sleep(350);
    expect(keeper.lost).toBe(true);
    answer.resolve(true);
    await sleep(30);
    expect([events.renewed, keeper.lost]).toEqual([[], true]);
  });
});
