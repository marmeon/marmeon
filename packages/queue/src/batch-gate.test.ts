import { Clock, createApplication, Logger, type ServiceProviderClass } from '@marmeon/core';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { queueUnderTest, silent } from './__fixtures__/targets.ts';
import { QueueConnections } from './connections.ts';
import { Queue, QueueServiceProvider, type JobContext, type JobPayload } from './index.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

// Every member of a batch passes the batch's gate before it runs, so the gate costs a batch of n jobs n times what one gate costs. A gate that
// reads the members that ended makes that n². This test counts what the gates read (entries of the lists `find` returns, and the calls of `state`)
// and measures no time, so it runs with the other tests and not in the `timing` project; the sizes only have to differ enough for the old gate (about n²/4 entries:
// 100 for 20 jobs, 10,000 for 200) to show.
const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';

/** Fails when told to (no retry), so a batch that allows failures piles up failed members. */
class GateMemberJob {
  static readonly job = 'test.gate-member';
  static readonly schema = v.object({ fail: v.boolean() });
  static readonly tries = 1;
  async handle(payload: JobPayload<typeof GateMemberJob>, job: JobContext): Promise<void> {
    if (job.batch === undefined) throw new Error('A member knows its batch.');
    // The check a long-running job makes between its steps reads the same state as the gate.
    if (await job.batch.cancelled()) throw new Error('Nobody cancelled this batch.');
    if (payload.fail) throw new Error('failed on purpose');
  }
}

/** Runs a batch of `size` jobs, every second one failing, and reports what its gates and `cancelled()` calls read. */
async function run(size: number): Promise<{ finds: number; entries: number; states: number; failed: number }> {
  const queue = await queueUnderTest('memory');

  try {
    const store = (await queue.driver.composition!())!;
    const seen = { finds: 0, entries: 0, states: 0 };
    const find = store.find.bind(store);

    store.find = async (id) => {
      const found = await find(id);

      seen.finds++;
      seen.entries += (found?.failedJobIds.length ?? 0) + (found?.members?.length ?? 0);

      return found;
    };

    const state = store.state?.bind(store);

    if (state !== undefined) {
      store.state = async (id) => {
        seen.states++;

        return state(id);
      };
    }

    const Package = class {
      static queueDrivers = { 'gate-x': () => ({ driver: queue.driver, queue: 'default', retryAfterSeconds: 90 }) };
      static failedJobDrivers = { 'failed-x': () => queue.failed };
    };

    Object.defineProperty(Package, 'name', { value: 'GatePackage' });
    const application = await createApplication(
      {
        root: tempDir('marmeon-queue-gate-'),
        discover: false,
        providers: [EncryptionServiceProvider, QueueServiceProvider, Package as unknown as ServiceProviderClass],
        modules: [{ name: 'test', jobs: [GateMemberJob] }],
      },
      {
        env: { APP_KEY: KEY, NODE_ENV: 'test', QUEUE_DRIVER: 'gate-x', QUEUE_FAILED_DRIVER: 'failed-x' },
        override: (container) => {
          container.instance(Logger, silent);
          container.instance(Clock, queue.clock);
        },
      },
    );

    try {
      const dispatched = await application.container.make(Queue).batch(
        Array.from({ length: size }, (_, n) => [GateMemberJob, { fail: n % 2 === 0 }] as const),
        { allowFailures: true },
      );
      const result = await application.container
        .make(QueueConnections)
        .worker('gate-x', 10)
        .run({ queues: ['default'], stopWhenEmpty: true });
      const counted = { ...seen };

      expect(await application.container.make(Queue).findBatch(dispatched.id)).toMatchObject({
        pendingJobs: size / 2,
        failedJobs: size / 2,
      });

      return { ...counted, failed: result.failed };
    } finally {
      await application[Symbol.asyncDispose]();
    }
  } finally {
    await queue.close();
  }
}

describe('the gate of a batch member and job.batch.cancelled()', () => {
  it('read no member list and no failed id, however many members ended: the work per member is the same for 20 and for 200 jobs', async () => {
    const small = await run(20);
    const large = await run(200);

    expect(small.failed).toBe(10);
    expect(large.failed).toBe(100);
    // Nothing read the lists of ended members, and every member went through the cheap read twice: its gate, and its own cancelled().
    expect(small.entries).toBe(0);
    expect(large.entries).toBe(0);
    expect(small.states).toBe(40);
    expect(large.states).toBe(400);
    // The cost of one member does not depend on the size of the batch.
    expect(large.states / 200).toBe(small.states / 20);
    expect(large.entries / 200).toBe(small.entries / 20);
  });
});
