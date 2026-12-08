import { SystemClock } from '@marmeon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { app, gate, HoldJob, ProbeDriver, setup } from './__fixtures__/concurrency.ts';
import type { JobContext, JobPayload } from './index.ts';
import { JobStuckError } from './worker.ts';

// What a worker does about a stuck job depends on how much of the job's claim is left, which is wall-clock time: these tests run alone.
afterEach(() => gate.reset());

/** Ignores its signal like `HoldJob`, but its timeout and the grace of 3 s (5.5 s) end after the deadline of 5 s: only the give-back can end it. */
class LateHoldJob {
  static readonly job = 'cc.late-hold';
  static readonly schema = HoldJob.schema;
  static readonly timeout = 2.5;

  handle(payload: JobPayload<typeof LateHoldJob>, job: JobContext): Promise<void> {
    return new HoldJob().handle(payload, job);
  }
}

const claimSeen = (driver: ProbeDriver) =>
  driver.entries().map(({ reserved, attempts, payload }) => ({ reserved, attempts, payload }));

describe('a worker with a stuck job and a claim that runs out', () => {
  it("calls onStuck once, before the stuck job's claim can be taken, though a sibling's release hangs", async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: new SystemClock(), retryAfterSeconds: 4 });

    driver.hangingRelease = 'sibling';
    const { worker, push } = setup(application, driver, { clock: new SystemClock(), retryAfterSeconds: 4 });

    await push('cc.stuck', { label: 'stuck' });
    await push('cc.hold', { label: 'sibling' });
    const seen: { calls: number; reclaimable: boolean | undefined; entries: ReturnType<typeof claimSeen> } = {
      calls: 0,
      reclaimable: undefined,
      entries: [],
    };

    await expect(
      worker.run({
        queues: ['default'],
        concurrency: 2,
        stopTimeout: 0.1,
        onStuck: async () => {
          seen.calls++;
          seen.entries = claimSeen(driver);
          // The stuck job's claim is still its own: no other worker could take it yet.
          seen.reclaimable = (await driver.reserve(['default'])) !== undefined;
        },
      }),
    ).rejects.toThrow(JobStuckError);
    expect(seen.calls).toBe(1);
    expect(seen.reclaimable).toBe(false);
    // The sibling's release never returned: the deadline, not the sibling, ended the wait. Its attempt stays counted.
    expect(seen.entries.find((entry) => entry.payload.includes('"sibling"'))).toMatchObject({ reserved: true, attempts: 1 });
    expect(seen.entries.find((entry) => entry.payload.includes('"stuck"'))).toMatchObject({ reserved: true, attempts: 1 });
  }, 15_000);

  it("gives a sibling back sooner than its stop timeout when the stuck job's claim would run out first", async () => {
    await using application = await app([LateHoldJob]);
    const driver = new ProbeDriver({ clock: new SystemClock(), retryAfterSeconds: 6 });
    const { worker, push } = setup(application, driver, { clock: new SystemClock(), retryAfterSeconds: 6 });

    await push('cc.stuck', { label: 'stuck' });
    await push('cc.late-hold', { label: 'sibling' });
    let calls = 0;
    let sibling: { reserved: boolean; attempts: number } | undefined;

    // The stuck job is given up on after 0.05 + 3 s; its claim ends at 6 s, so the sibling goes back at 6 - 2 * 1 = 4 s and the deadline is 5 s.
    // The sibling's own stuck moment is 2.5 + 3 = 5.5 s and its stop timeout would end at about 6 s: only the give-back can free it before the deadline.
    await expect(
      worker.run({
        queues: ['default'],
        concurrency: 2,
        stopTimeout: 3,
        onStuck: () => {
          calls++;
          sibling = driver.entries().find((entry) => entry.payload.includes('"sibling"'));
        },
      }),
    ).rejects.toThrow(JobStuckError);
    expect(calls).toBe(1);
    expect(sibling).toMatchObject({ reserved: false, attempts: 0 });
    expect(driver.releases.filter((release) => release.payload.includes('"sibling"'))).toEqual([
      expect.objectContaining({ refund: true, delaySeconds: 0 }),
    ]);
  }, 15_000);

  it('ends the run when a job gets stuck while the worker looks at the other queues and that look never returns', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: new SystemClock(), retryAfterSeconds: 10 });

    driver.hangingQueues = true;
    const { worker, push } = setup(application, driver, { clock: new SystemClock(), retryAfterSeconds: 10 });

    await push('cc.stuck', { label: 'stuck' });
    const started = performance.now();
    let calls = 0;

    // A list of queues without `*`: the idle worker looks at the queues it does not take — and that call hangs.
    await expect(
      worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => void calls++ }),
    ).rejects.toThrow(JobStuckError);
    expect(calls).toBe(1);
    // The stuck job is given up on after 0.15 s; the deadline is at 9 s. The wait for the look does not reach it.
    expect(performance.now() - started).toBeLessThan(3000);
  }, 15_000);

  it('does not wait longer than the stop timeout for a claim that hangs, once a job is stuck', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: new SystemClock(), retryAfterSeconds: 4 });

    driver.holdOn = 2;
    const { worker, push } = setup(application, driver, { clock: new SystemClock(), retryAfterSeconds: 4 });

    await push('cc.stuck', { label: 'stuck' });
    await push('cc.hold', { label: 'late' });
    const started = performance.now();
    let calls = 0;

    await expect(
      worker.run({ queues: ['default'], concurrency: 2, stopTimeout: 0.1, onStuck: () => void calls++ }),
    ).rejects.toThrow(JobStuckError);
    expect(calls).toBe(1);
    // The stuck job is given up on after 0.15 s and the claim gets 0.1 s more; the deadline is at 3 s.
    expect(performance.now() - started).toBeLessThan(2000);
    driver.hold.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(driver.entries().filter((entry) => entry.payload.includes('"late"'))).toMatchObject([
      { reserved: false, attempts: 0 },
    ]);
  }, 15_000);

  it('calls onStuck at the deadline when the worker is in that look and a sibling cannot be given back', async () => {
    await using application = await app();
    const driver = new ProbeDriver({ clock: new SystemClock(), retryAfterSeconds: 4 });

    driver.hangingQueues = true;
    driver.hangingRelease = 'sibling';
    const { worker, push } = setup(application, driver, { clock: new SystemClock(), retryAfterSeconds: 4 });

    await push('cc.stuck', { label: 'stuck' });
    await push('cc.hold', { label: 'sibling' });
    let reclaimable: boolean | undefined;

    await expect(
      worker.run({
        queues: ['default'],
        concurrency: 3,
        stopTimeout: 0.1,
        onStuck: async () => {
          reclaimable = (await driver.reserve(['default'])) !== undefined;
        },
      }),
    ).rejects.toThrow(JobStuckError);
    expect(reclaimable).toBe(false);
  }, 15_000);
});
