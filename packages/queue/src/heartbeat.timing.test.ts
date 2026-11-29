import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gate } from './__fixtures__/concurrency.ts';
import { manual, never, reasons, rig } from './__fixtures__/heartbeat.ts';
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
      const error = await worker.run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 2, onStuck: () => (stuckAt = performance.now()) }).catch((thrown: unknown) => thrown);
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
    const error = await worker.run({ queues: ['default'], stopWhenEmpty: true, stopTimeout: 0.1, onStuck: () => {} }).catch((thrown: unknown) => thrown);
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
        .run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => (atStuck = armed.filter((one) => one.delay > 1500).map((one) => one.timer.hasRef())) })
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
    const keeper = new ClaimKeeper(driver, claimed(), { retryAfterSeconds: 0.3, since, onRenewed: (end) => events.renewed.push(end), onLost: () => (events.lostAt = performance.now() - started), onError() {} });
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
