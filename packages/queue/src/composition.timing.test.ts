import { describe, expect, it } from 'vitest';
import { MemoryQueueDriver } from './drivers/memory.ts';

// Wall-clock tests run alone and last (the `timing` project). Settling a job looks at its own member and the batch's counters, so a batch
// of thousands of jobs must not cost work that grows with its size: the whole batch settles in a time its jobs' count alone explains.
const JOBS = 5000;
const CHILDREN = 1000;
const NODES = 10;

describe('settling a large batch', () => {
  it('costs work that does not grow with the number of jobs already settled', async () => {
    const driver = new MemoryQueueDriver();
    const composition = (await driver.composition())!;
    const id = crypto.randomUUID();
    const members = Array.from({ length: JOBS }, () => crypto.randomUUID());

    await composition.create([{ id, kind: 'batch', total: JOBS, allowFailures: true }], []);

    const started = performance.now();

    for (const [n, member] of members.entries()) {
      await driver.push('members', '{}', 0);
      const job = (await driver.reserve(['members']))!;
      const outcome = n % 10 === 0 ? 'failed' : 'succeeded';
      const settlement = { batch: { id, member, outcome, job: member } } as const;

      expect(outcome === 'failed' ? await driver.fail(job, settlement) : await driver.ack(job, undefined, settlement)).toBe(true);
    }

    const elapsed = performance.now() - started;

    expect(await composition.find(id)).toMatchObject({ pendingJobs: JOBS / 10, failedJobs: JOBS / 10 });
    // The measure is generous: a state that is parsed and written whole for every job takes seconds, this takes tens of milliseconds.
    expect(elapsed).toBeLessThan(2000);
  });

  it('costs the same for the children of a flow: ten nodes of a thousand children settle in a time their count alone explains', async () => {
    const driver = new MemoryQueueDriver();
    const composition = (await driver.composition())!;
    const nodes = Array.from({ length: NODES }, () => ({
      id: crypto.randomUUID(),
      members: Array.from({ length: CHILDREN }, () => ({ id: crypto.randomUUID(), job: 'test.child' })),
    }));

    await composition.create(
      nodes.map(({ id, members }) => ({
        id,
        kind: 'flow',
        total: CHILDREN,
        allowFailures: true,
        members,
        parent: { queue: 'parents', payload: '{}' },
      })),
      [],
    );

    const started = performance.now();

    for (const [index, { id, members }] of nodes.entries()) {
      for (const [n, { id: member }] of members.entries()) {
        await driver.push('members', '{}', 0);
        const job = (await driver.reserve(['members']))!;
        const settlement = { batch: { id, member, outcome: n % 10 === 0 ? 'failed' : 'succeeded', job: member } } as const;

        expect(
          settlement.batch.outcome === 'failed'
            ? await driver.fail(job, settlement)
            : await driver.ack(job, undefined, settlement),
        ).toBe(true);
      }

      expect(await driver.size('parents')).toBe(index + 1);
    }

    const elapsed = performance.now() - started;

    expect(await composition.find(nodes[0]!.id)).toMatchObject({ pendingJobs: CHILDREN / 10, failedJobs: CHILDREN / 10 });
    expect(elapsed).toBeLessThan(2000);
  });
});
