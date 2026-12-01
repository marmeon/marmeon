import { describe, expect, it } from 'vitest';
import { queueKinds, queueUnderTest, type QueueKind, type QueueUnderTest } from '../__fixtures__/targets.ts';
import { MAX_FLOW_CHILDREN } from '../composition.ts';
import type { BatchSettlement, NewBatch, QueueComposition, ReservedJob, ResultWrite, Settlement, StoredPush } from '../driver.ts';
import { QueueError } from '../registry.ts';

// The conformance suite of the composition contract: one table of scenarios that every driver which composes has to pass unchanged.
// A driver that gets the capability turns its flag on in COMPOSES; the table is not copied.

/** Whether a driver offers `composition()`: the flag a driver's step turns on once its store passes the table. */
const COMPOSES: Record<QueueKind, boolean> = { memory: true, sqlite: false, pgsql: false, redis: true };

type Outcome = BatchSettlement['outcome'];

/** What a scenario works with: one batch of jobs on queues of their own, and the jobs its continuations queue on `follow`. */
interface Harness {
  readonly driver: QueueUnderTest['driver'];
  readonly composition: QueueComposition;
  readonly clock: QueueUnderTest['clock'];
  readonly retryAfterSeconds: number;
  /** Creates a batch (or flow) of `total` jobs, each on a queue of its own, with continuations that name themselves (`payload`: the record a continuation has, by its label). */
  create(options: { kind?: 'batch' | 'flow'; total: number; allowFailures?: boolean; payload?: (label: string) => string }): Promise<{ id: string; members: string[] }>;
  /** Lets every claim expire and claims `member` again: the token (`attempts`) of the new claim. */
  reclaim(member: string): Promise<ReservedJob | undefined>;
  markFormat(id: string, v: unknown): Promise<void>;
  /** Writes the state of a member as a release that knows another one would. */
  markMember(id: string, member: string, state: string): Promise<void>;
  raw(id: string): Promise<string | undefined>;
  /** The records of the continuations queued since the last call, in order; each is taken off the queue. */
  drain(): Promise<string[]>;
  /** Claims the job of `member`. */
  claim(member: string): Promise<ReservedJob>;
  /** Queues a job of `member` again, as `queue:retry` does, and claims it. */
  claimAgain(member: string): Promise<ReservedJob>;
  /** Settles a claimed job: `ack` for a success or a skip, `fail` for a failure. */
  end(batch: string, member: string, outcome: Outcome, job: ReservedJob, result?: ResultWrite): Promise<boolean>;
  /** Claims `member` and ends it. */
  run(batch: string, member: string, outcome: Outcome): Promise<boolean>;
  /** The labels of the continuations queued since the last call, in order; each is taken off the queue. */
  follows(): Promise<string[]>;
  settlement(batch: string, member: string, outcome: Outcome): BatchSettlement;
}

const RETRY_AFTER_SECONDS = 90;
const record = (label: string) => JSON.stringify({ v: 1, label });
const push = (label: string, payload = record): StoredPush => ({ queue: 'follow', payload: payload(label) });

async function harness(kind: QueueKind, options: { retryAfterSeconds?: number } = {}): Promise<{ h: Harness; close: () => Promise<void> }> {
  const queue = await queueUnderTest(kind, { retryAfterSeconds: RETRY_AFTER_SECONDS, ...options });
  const { driver, clock } = queue;
  const composition = await driver.composition?.();
  if (composition === undefined) throw new Error(`The ${kind} driver has no composition store, though COMPOSES says it has.`);
  clock.freeze();
  const queueOf = (member: string) => `member:${member}`;
  const h: Harness = {
    driver,
    composition,
    clock,
    retryAfterSeconds: options.retryAfterSeconds ?? RETRY_AFTER_SECONDS,
    markFormat: (id, v) => queue.markBatchFormat(id, v),
    markMember: (id, member, state) => queue.markMemberState(id, member, state),
    raw: (id) => queue.rawBatch(id),
    async reclaim(member) {
      clock.travel({ seconds: (options.retryAfterSeconds ?? RETRY_AFTER_SECONDS) + 1 });
      return driver.reserve([queueOf(member)]);
    },
    async create({ kind: batchKind = 'batch', total, allowFailures = false, payload }) {
      const id = crypto.randomUUID();
      const members = Array.from({ length: total }, () => crypto.randomUUID());
      const batch: NewBatch =
        batchKind === 'batch'
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
          ? { id, kind: 'batch', total, allowFailures, then: push('then', payload), catch: push('catch', payload), finally: push('finally', payload) }
          : { id, kind: 'flow', total, allowFailures, members: members.map((member) => ({ id: member, job: 'test.child' })), parent: push('parent', payload) };
      await composition.create([batch], members.map((member) => ({ queue: queueOf(member), payload: JSON.stringify({ member }), delaySeconds: 0 })));
      return { id, members };
    },
    async claim(member) {
      const job = await driver.reserve([queueOf(member)]);
      if (!job) throw new Error(`No job of member ${member} to claim.`);
      return job;
    },
    async claimAgain(member) {
      await driver.push(queueOf(member), JSON.stringify({ member }), 0);
      return h.claim(member);
    },
    settlement: (batch, member, outcome) => ({ id: batch, member, outcome, job: member }),
    async end(batch, member, outcome, job, result) {
      const settlement = { batch: h.settlement(batch, member, outcome), ...(result === undefined ? {} : { result }) };
      return outcome === 'failed' ? driver.fail(job, settlement) : driver.ack(job, undefined, settlement);
    },
    async run(batch, member, outcome) {
      return h.end(batch, member, outcome, await h.claim(member));
    },
    async drain() {
      const payloads: string[] = [];
      for (let job = await driver.reserve(['follow']); job; job = await driver.reserve(['follow'])) {
        payloads.push(job.payload);
        // A continuation is a record of its own: it carries `availableAt` from when it was queued.
        expect((JSON.parse(job.payload) as { availableAt?: number }).availableAt).toBe(clock.now());
        await driver.ack(job);
      }
      return payloads;
    },
    async follows() {
      return (await h.drain()).map((payload) => (JSON.parse(payload) as { label: string }).label);
    },
  };
  return { h, close: () => queue.close() };
}

const resultOf = (id: string, expiresAt: number, batch?: string): ResultWrite => ({ id, job: 'test.child', value: JSON.stringify({ v: 1, data: id }), expiresAt, ...(batch === undefined ? {} : { batch }) });

interface Scenario {
  readonly name: string;
  readonly run: (h: Harness) => Promise<void>;
}

/** The scenarios, in the order of the rules of `docs/drivers.md#queue-drivers-and-failed-job-stores`. */
const SCENARIOS: readonly Scenario[] = [
  {
    name: 'queues then and finally once each when every job succeeded',
    async run(h) {
      const { id, members } = await h.create({ total: 3 });
      for (const member of members.slice(0, 2)) expect(await h.run(id, member, 'succeeded')).toBe(true);
      expect(await h.follows()).toEqual([]);
      await h.run(id, members[2]!, 'succeeded');
      expect(await h.follows()).toEqual(['then', 'finally']);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, finishedAt: h.clock.now() });
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'queues catch once at the first failure and cancels without allowFailures',
    async run(h) {
      const { id, members } = await h.create({ total: 3 });
      const first = await h.claim(members[0]!);
      const second = await h.claim(members[1]!);
      expect(await h.end(id, members[0]!, 'failed', first)).toBe(true);
      expect(await h.follows()).toEqual(['catch']);
      expect(await h.composition.find(id)).toMatchObject({ cancelledAt: h.clock.now(), failedJobs: 1, failedJobIds: [members[0]!] });
      // A job that was running already fails too: a second failure queues no second catch.
      expect(await h.end(id, members[1]!, 'failed', second)).toBe(true);
      expect(await h.follows()).toEqual([]);
      await h.run(id, members[2]!, 'skipped');
      expect(await h.follows()).toEqual(['finally']);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 2 });
    },
  },
  {
    name: 'goes on after a failure with allowFailures: finally when everything ran, then never',
    async run(h) {
      const { id, members } = await h.create({ total: 3, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      expect(await h.follows()).toEqual(['catch']);
      expect((await h.composition.find(id))?.cancelledAt).toBeUndefined();
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual([]);
      await h.run(id, members[2]!, 'succeeded');
      expect(await h.follows()).toEqual(['finally']);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 1, finishedAt: h.clock.now() });
    },
  },
  {
    name: 'counts a second failure of the same member once',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      expect(await h.end(id, members[0]!, 'failed', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 1, failedJobIds: [members[0]!] });
      expect(await h.follows()).toEqual(['catch']);
    },
  },
  {
    name: 'queues then after a retry succeeded, and finally not again',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['catch', 'finally']);
      expect(await h.end(id, members[0]!, 'succeeded', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.follows()).toEqual(['then']);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0, failedJobIds: [] });
    },
  },
  {
    name: 'counts the members a cancelled batch skips, queues finally and never then',
    async run(h) {
      const { id, members } = await h.create({ total: 2 });
      expect(await h.composition.cancel(id)).toBe(true);
      expect(await h.composition.cancel(id)).toBe(false);
      expect(await h.follows()).toEqual([]);
      for (const member of members) await h.run(id, member, 'skipped');
      expect(await h.follows()).toEqual(['finally']);
      expect(await h.composition.find(id)).toMatchObject({ cancelledAt: h.clock.now(), pendingJobs: 0 });
    },
  },
  {
    name: 'queues the parent of a strict flow at the first failed child, once, and nothing for later children',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 3 });
      await h.run(id, members[0]!, 'failed');
      expect(await h.follows()).toEqual(['parent']);
      await h.run(id, members[1]!, 'skipped');
      await h.run(id, members[2]!, 'skipped');
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'queues the parent of a strict flow after the last child succeeded',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2 });
      await h.run(id, members[0]!, 'succeeded');
      expect(await h.follows()).toEqual([]);
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['parent']);
    },
  },
  {
    name: 'queues the parent of a flow that continues only when every child ran',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      expect(await h.follows()).toEqual([]);
      expect((await h.composition.find(id))?.cancelledAt).toBeUndefined();
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['parent']);
    },
  },
  {
    name: 'queues the parent of a cancelled flow at once, once',
    async run(h) {
      const { id } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      expect(await h.composition.cancel(id)).toBe(true);
      expect(await h.follows()).toEqual(['parent']);
      expect(await h.composition.cancel(id)).toBe(false);
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'adds jobs to an open batch, counts them and queues them',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });
      const extra = crypto.randomUUID();
      expect(await h.composition.add(id, [{ queue: `member:${extra}`, payload: '{}', delaySeconds: 0 }])).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ totalJobs: 2, pendingJobs: 2 });
      expect(await h.driver.size(`member:${extra}`)).toBe(1);
      await h.run(id, members[0]!, 'succeeded');
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'refuses to add to a flow, to a finished batch and to a cancelled one, and queues nothing',
    async run(h) {
      const job = { queue: 'late', payload: '{}', delaySeconds: 0 };
      const flow = await h.create({ kind: 'flow', total: 1 });
      expect(await h.composition.add(flow.id, [job])).toBe(false);
      const finished = await h.create({ total: 1 });
      await h.run(finished.id, finished.members[0]!, 'succeeded');
      expect(await h.composition.add(finished.id, [job])).toBe(false);
      const cancelled = await h.create({ total: 2 });
      await h.composition.cancel(cancelled.id);
      expect(await h.composition.add(cancelled.id, [job])).toBe(false);
      expect(await h.composition.add(crypto.randomUUID(), [job])).toBe(false);
      expect(await h.composition.add('not-an-id', [job])).toBe(false);
      expect(await h.driver.size('late')).toBe(0);
      expect(await h.composition.find(finished.id)).toMatchObject({ totalJobs: 1 });
    },
  },
  {
    name: 'refuses a cancel of a finished batch, of an unknown one and of an invalid id',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });
      await h.run(id, members[0]!, 'succeeded');
      expect(await h.composition.cancel(id)).toBe(false);
      expect(await h.composition.cancel(crypto.randomUUID())).toBe(false);
      expect(await h.composition.cancel("x' or '1'='1")).toBe(false);
    },
  },
  {
    name: 'writes no settlement and no result for an ack or fail of an expired claim',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      const stale = await h.claim(members[0]!);
      h.clock.travel({ seconds: 91 });
      const holder = await h.driver.reserve([`member:${members[0]}`]);
      expect(holder?.attempts).toBe(2);
      const result = resultOf(members[0]!, h.clock.now() + 60_000, id);
      expect(await h.end(id, members[0]!, 'succeeded', stale, result)).toBe(false);
      expect(await h.end(id, members[0]!, 'failed', stale, result)).toBe(false);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      expect(await h.composition.results(id)).toEqual([]);
      expect(await h.follows()).toEqual([]);
      // The job is still the holder's: its own ack counts it, once.
      expect(await h.end(id, members[0]!, 'succeeded', holder!, result)).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1 });
      expect(await h.composition.result(members[0]!)).toMatchObject({ id: members[0], batch: id });
      expect(await h.end(id, members[0]!, 'succeeded', holder!)).toBe(false);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1 });
    },
  },
  {
    name: 'acknowledges a job whose batch is unknown, and changes nothing',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });
      const unknown = await h.claim(members[0]!);
      expect(await h.end(crypto.randomUUID(), members[0]!, 'succeeded', unknown)).toBe(true);
      expect(await h.driver.size(`member:${members[0]}`)).toBe(0);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1 });
      expect(await h.composition.find('../x')).toBeUndefined();
    },
  },
  {
    name: 'reports counters and ids of a batch, never a payload',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      const found = await h.composition.find(id);
      expect(found).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2, failedJobs: 1, failedJobIds: [members[0]!], allowFailures: true, createdAt: h.clock.now() });
      expect(found?.members?.map(({ id: member }) => member)).toEqual(members);
      expect(found).not.toHaveProperty('parent');
      expect(JSON.stringify(found)).not.toContain('"label"');
      expect(await h.composition.find(crypto.randomUUID())).toBeUndefined();
    },
  },
  {
    name: 'creates all or nothing',
    async run(h) {
      const id = crypto.randomUUID();
      const other = crypto.randomUUID();
      const job = { queue: 'created', payload: '{}', delaySeconds: 0 };
      const one: NewBatch = { id, kind: 'batch', total: 1, allowFailures: false };
      await expect(h.composition.create([{ ...one, total: 2 }], [job, { ...job, delaySeconds: Number.NaN }])).rejects.toThrow(QueueError);
      await expect(h.composition.create([one, { ...one, id: 'not-an-id' }], [job])).rejects.toThrow(QueueError);
      await expect(h.composition.create([one, one], [job])).rejects.toThrow(QueueError);
      expect(await h.composition.find(id)).toBeUndefined();
      expect(await h.driver.size('created')).toBe(0);
      await h.composition.create([one], [job]);
      await expect(h.composition.create([{ ...one, id: other }, one], [job])).rejects.toThrow(QueueError);
      expect(await h.composition.find(other)).toBeUndefined();
      expect(await h.driver.size('created')).toBe(1);
    },
  },
  {
    name: 'reads a result only until it expires, and the results of a batch whether they expired or not',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      const expiresAt = h.clock.now() + 60_000;
      await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), resultOf(members[0]!, expiresAt, id));
      expect(await h.composition.result(members[0]!)).toEqual(resultOf(members[0]!, expiresAt, id));
      expect(await h.composition.result(crypto.randomUUID())).toBeUndefined();
      expect(await h.composition.result('not-an-id')).toBeUndefined();
      h.clock.travel({ seconds: 61 });
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      expect(await h.composition.results(id)).toEqual([resultOf(members[0]!, expiresAt, id)]);
      expect(await h.composition.results('not-an-id')).toEqual([]);
    },
  },
  {
    name: 'writes the result of a failed job with its settlement too',
    async run(h) {
      const { id, members } = await h.create({ total: 1, allowFailures: true });
      const job = await h.claim(members[0]!);
      expect(await h.end(id, members[0]!, 'failed', job, resultOf(members[0]!, h.clock.now() + 1000))).toBe(true);
      expect(await h.composition.result(members[0]!)).toMatchObject({ id: members[0] });
    },
  },
  {
    name: 'prunes batches that finished before the given time, and no other',
    async run(h) {
      const finished = await h.create({ total: 1 });
      await h.run(finished.id, finished.members[0]!, 'succeeded');
      h.clock.travel({ seconds: 10 });
      const open = await h.create({ total: 1 });
      const now = h.clock.now();
      expect(await h.composition.prune({ now })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, finishedBefore: now - 20_000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, finishedBefore: now - 5000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(finished.id)).toBeUndefined();
      expect(await h.composition.find(open.id)).toBeDefined();
    },
  },
  {
    name: 'prunes cancelled batches that have not finished before the given time',
    async run(h) {
      const cancelled = await h.create({ total: 2 });
      await h.composition.cancel(cancelled.id);
      h.clock.travel({ seconds: 10 });
      const open = await h.create({ total: 1 });
      const now = h.clock.now();
      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, cancelledBefore: now - 20_000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, cancelledBefore: now - 5000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(cancelled.id)).toBeUndefined();
      expect(await h.composition.find(open.id)).toBeDefined();
    },
  },
  {
    name: 'prunes batches that did not finish before the given time, cancelled or not',
    async run(h) {
      const old = await h.create({ total: 1 });
      const cancelled = await h.create({ total: 2 });
      await h.composition.cancel(cancelled.id);
      const finished = await h.create({ total: 1 });
      await h.run(finished.id, finished.members[0]!, 'succeeded');
      h.clock.travel({ seconds: 10 });
      const fresh = await h.create({ total: 1 });
      const now = h.clock.now();
      expect(await h.composition.prune({ now, unfinishedBefore: now - 5000 })).toEqual({ batches: 2, results: 0 });
      expect(await h.composition.find(old.id)).toBeUndefined();
      expect(await h.composition.find(cancelled.id)).toBeUndefined();
      expect(await h.composition.find(finished.id)).toBeDefined();
      expect(await h.composition.find(fresh.id)).toBeDefined();
    },
  },
  {
    name: 'prunes expired results, but keeps those of a batch that still exists',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      const expiresAt = h.clock.now() + 1000;
      await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), resultOf(members[0]!, expiresAt, id));
      const loose = crypto.randomUUID();
      await h.driver.push('loose', '{}', 0);
      expect(await h.driver.ack((await h.driver.reserve(['loose']))!, undefined, { result: resultOf(loose, expiresAt) })).toBe(true);
      h.clock.travel({ seconds: 5 });
      const now = h.clock.now();
      expect(await h.composition.prune({ now })).toEqual({ batches: 0, results: 1 });
      expect(await h.composition.results(id)).toHaveLength(1);
      expect(await h.composition.prune({ now, unfinishedBefore: now + 1 })).toEqual({ batches: 1, results: 1 });
      expect(await h.composition.results(id)).toEqual([]);
    },
  },
  {
    name: 'counts a member once when its job succeeds twice',
    async run(h) {
      const { id, members } = await h.create({ total: 2 });
      await h.run(id, members[0]!, 'succeeded');
      expect(await h.end(id, members[0]!, 'succeeded', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1 });
      expect(await h.follows()).toEqual([]);
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['then', 'finally']);
    },
  },
  {
    name: 'ignores the failure of a copy of a member that succeeded, and the success of a copy of a member that was skipped',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'succeeded');
      expect(await h.end(id, members[0]!, 'failed', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
      await h.run(id, members[1]!, 'skipped');
      expect(await h.end(id, members[1]!, 'succeeded', await h.claimAgain(members[1]!))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
      expect(await h.follows()).toEqual(['then', 'finally']);
    },
  },
  {
    name: 'counts a retry that succeeded once: a copy of the retried job changes nothing',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      await h.run(id, members[0]!, 'failed');
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['catch', 'finally']);
      await h.end(id, members[0]!, 'succeeded', await h.claimAgain(members[0]!));
      expect(await h.follows()).toEqual(['then']);
      expect(await h.end(id, members[0]!, 'succeeded', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.end(id, members[0]!, 'failed', await h.claimAgain(members[0]!))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'ignores an end of a job that is no member of the flow',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      const stranger = crypto.randomUUID();
      await h.driver.push('stranger', '{}', 0);
      expect(await h.end(id, stranger, 'succeeded', (await h.driver.reserve(['stranger']))!)).toBe(true);
      await h.driver.push('stranger', '{}', 0);
      expect(await h.end(id, stranger, 'failed', (await h.driver.reserve(['stranger']))!)).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
      await h.run(id, members[0]!, 'succeeded');
      await h.run(id, members[1]!, 'succeeded');
      expect(await h.follows()).toEqual(['parent']);
    },
  },
  {
    name: 'changes nothing for a cancel after every job ran, a surplus success and a failure when none is left',
    async run(h) {
      const failedAll = await h.create({ total: 2, allowFailures: true });
      await h.run(failedAll.id, failedAll.members[0]!, 'failed');
      await h.run(failedAll.id, failedAll.members[1]!, 'failed');
      expect(await h.follows()).toEqual(['catch', 'finally']);
      expect(await h.composition.cancel(failedAll.id)).toBe(false);
      expect(await h.follows()).toEqual([]);
      const surplus = crypto.randomUUID();
      await h.driver.push('surplus', '{}', 0);
      expect(await h.end(failedAll.id, surplus, 'failed', (await h.driver.reserve(['surplus']))!)).toBe(true);
      await h.driver.push('surplus', '{}', 0);
      expect(await h.end(failedAll.id, surplus, 'succeeded', (await h.driver.reserve(['surplus']))!)).toBe(true);
      expect(await h.composition.find(failedAll.id)).toMatchObject({ pendingJobs: 2, failedJobs: 2 });

      const ran = await h.create({ total: 1 });
      await h.run(ran.id, ran.members[0]!, 'succeeded');
      await h.follows();
      await h.driver.push('surplus', '{}', 0);
      expect(await h.end(ran.id, surplus, 'succeeded', (await h.driver.reserve(['surplus']))!)).toBe(true);
      expect(await h.composition.find(ran.id)).toMatchObject({ pendingJobs: 0 });
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'queues the due continuations of a batch of no job at once',
    async run(h) {
      const { id } = await h.create({ total: 0 });
      expect(await h.follows()).toEqual(['then', 'finally']);
      expect(await h.composition.find(id)).toMatchObject({ totalJobs: 0, pendingJobs: 0, finishedAt: h.clock.now() });
      expect(await h.composition.cancel(id)).toBe(false);
      expect(await h.composition.add(id, [{ queue: 'late', payload: '{}', delaySeconds: 0 }])).toBe(false);
      expect(await h.driver.size('late')).toBe(0);
    },
  },
  {
    name: 'queues the parent of a flow of no child at once',
    async run(h) {
      await h.create({ kind: 'flow', total: 0 });
      expect(await h.follows()).toEqual(['parent']);
    },
  },
  {
    name: 'refuses to create what a reader would refuse, and leaves no batch and no job',
    async run(h) {
      const id = crypto.randomUUID();
      const job = { queue: 'created', payload: '{}', delaySeconds: 0 };
      const member = (n: number) => ({ id: crypto.randomUUID(), job: `test.child${n}` });
      const dup = member(1);
      const refused: NewBatch[] = [
        // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
        { id, kind: 'batch', total: 1, allowFailures: false, then: { queue: 'follow', payload: '{}', priority: 1.5 } },
        { id, kind: 'batch', total: 1, allowFailures: false, catch: { queue: 'follow', payload: '{}', priority: 1001 } },
        { id, kind: 'batch', total: 1, allowFailures: false, finally: { queue: 'follow', payload: 5 as unknown as string } },
        { id, kind: 'batch', total: 1, allowFailures: 'yes' as unknown as boolean },
        { id, kind: 'batch', total: 1, allowFailures: false, name: 5 as unknown as string },
        { id, kind: 'batch', total: 1, allowFailures: false, name: 'x'.repeat(256) },
        { id, kind: 'queue' as unknown as 'batch', total: 1, allowFailures: false },
        { id, kind: 'batch', total: 1.5, allowFailures: false },
        { id, kind: 'batch', total: 1, allowFailures: false, members: [member(1)] },
        { id, kind: 'flow', total: 1, allowFailures: false },
        { id, kind: 'flow', total: 2, allowFailures: false, members: [member(1)] },
        { id, kind: 'flow', total: 2, allowFailures: false, members: [dup, dup] },
        { id, kind: 'flow', total: 1, allowFailures: false, members: [{ id: '../x', job: 'a' }] },
        { id, kind: 'flow', total: MAX_FLOW_CHILDREN + 1, allowFailures: false, members: Array.from({ length: MAX_FLOW_CHILDREN + 1 }, (_, n) => member(n)) },
      ];
      for (const batch of refused) await expect(h.composition.create([batch], [job]), JSON.stringify(batch).slice(0, 80)).rejects.toThrow(QueueError);
      expect(await h.composition.find(id)).toBeUndefined();
      expect(await h.driver.size('created')).toBe(0);
    },
  },
  {
    name: 'creates a flow node of exactly the most children it may have',
    async run(h) {
      const id = crypto.randomUUID();
      const members = Array.from({ length: MAX_FLOW_CHILDREN }, (_, n) => ({ id: crypto.randomUUID(), job: `test.child${n}` }));
      await h.composition.create([{ id, kind: 'flow', total: MAX_FLOW_CHILDREN, allowFailures: false, members }], []);
      expect((await h.composition.find(id))?.members).toEqual(members);
    },
  },
  ...(
    [
      ['a batch id that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, id: '../x' })],
      ['a member that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, member: 'm1' })],
      ['a job that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, job: "1' or '1'='1" })],
      ['an outcome that is none of the three', (settlement: BatchSettlement) => ({ ...settlement, outcome: 'done' as BatchSettlement['outcome'] })],
    ] as const
  ).map(([what, bad]): Scenario => ({
    name: `refuses an ack and a fail with ${what}, and the job stays claimed`,
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      const job = await h.claim(members[0]!);
      const settlement: Settlement = { batch: bad(h.settlement(id, members[0]!, 'succeeded')) };
      await expect(h.driver.ack(job, undefined, settlement)).rejects.toThrow(QueueError);
      await expect(h.driver.fail(job, settlement)).rejects.toThrow(QueueError);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
      expect(await h.follows()).toEqual([]);
    },
  })),
  ...(
    [
      ['a result id that is no UUID', (id: string) => ({ id: 'r1', job: 'test.child', value: '{}', expiresAt: 1, batch: id })],
      ['a result batch that is no UUID', (_id: string, member: string) => ({ id: member, job: 'test.child', value: '{}', expiresAt: 1, batch: '../x' })],
      ['a result of another batch than the one it settles', (_id: string, member: string) => ({ id: member, job: 'test.child', value: '{}', expiresAt: 1, batch: crypto.randomUUID() })],
      ['a result of another job than the one it settles', (id: string) => ({ id: crypto.randomUUID(), job: 'test.child', value: '{}', expiresAt: 1, batch: id })],
      ['a result without a job name', (id: string, member: string) => ({ id: member, value: '{}', expiresAt: 1, batch: id }) as unknown as ResultWrite],
      ['a result without a value', (id: string, member: string) => ({ id: member, job: 'test.child', expiresAt: 1, batch: id }) as unknown as ResultWrite],
      ['a result that expires at no time', (id: string, member: string) => ({ id: member, job: 'test.child', value: '{}', expiresAt: Number.NaN, batch: id })],
    ] as const
  ).map(([what, bad]): Scenario => ({
    name: `refuses an ack and a fail with ${what}, and the job stays claimed`,
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      const job = await h.claim(members[0]!);
      const settlement: Settlement = { batch: h.settlement(id, members[0]!, 'succeeded'), result: bad(id, members[0]!) };
      await expect(h.driver.ack(job, undefined, settlement)).rejects.toThrow(QueueError);
      await expect(h.driver.fail(job, settlement)).rejects.toThrow(QueueError);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
      expect(await h.composition.results(id)).toEqual([]);
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  })),
  {
    name: 'takes the batch of a result from the settlement: it stays listed and survives a prune while the flow exists',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      const expiresAt = h.clock.now() + 1000;
      await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), resultOf(members[0]!, expiresAt));
      h.clock.travel({ seconds: 5 });
      const now = h.clock.now();
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      expect(await h.composition.prune({ now })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.results(id)).toEqual([resultOf(members[0]!, expiresAt, id)]);
      expect(await h.composition.prune({ now, unfinishedBefore: now + 1 })).toEqual({ batches: 1, results: 1 });
      expect(await h.composition.results(id)).toEqual([]);
    },
  },
  {
    name: 'keeps the structure of a flow the same size, with no member list in it, however many children ended',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 300, allowFailures: true });
      await h.run(id, members[0]!, 'succeeded');
      const first = (await h.raw(id))!;
      expect(first).not.toContain('"members"');
      for (const [n, member] of members.slice(1, 201).entries()) await h.run(id, member, n % 2 === 0 ? 'failed' : 'succeeded');
      expect((await h.raw(id))!.length - first.length).toBeLessThan(8);
      const found = await h.composition.find(id);
      expect(found).toMatchObject({ pendingJobs: 300 - 1 - 100, failedJobs: 100 });
      expect(found?.members).toEqual(members.map((member) => ({ id: member, job: 'test.child' })));
    },
  },
  {
    name: 'removes the result of a job of a plain batch when it expires, while the batch is stored, and keeps that of a flow child',
    async run(h) {
      const plain = await h.create({ total: 2 });
      const flow = await h.create({ kind: 'flow', total: 1 });
      const expiresAt = h.clock.now() + 1000;
      await h.end(plain.id, plain.members[0]!, 'succeeded', await h.claim(plain.members[0]!), resultOf(plain.members[0]!, expiresAt));
      // A result that names its plain batch, and one that names the flow without being a member's, are no flow child's either.
      await h.end(plain.id, plain.members[1]!, 'succeeded', await h.claim(plain.members[1]!), resultOf(plain.members[1]!, expiresAt, plain.id));
      const stranger = crypto.randomUUID();
      await h.driver.push('stranger', '{}', 0);
      await h.driver.ack((await h.driver.reserve(['stranger']))!, undefined, { result: resultOf(stranger, expiresAt, flow.id) });
      await h.end(flow.id, flow.members[0]!, 'succeeded', await h.claim(flow.members[0]!), resultOf(flow.members[0]!, expiresAt));
      expect(await h.composition.result(plain.members[0]!)).not.toHaveProperty('batch');
      expect(await h.composition.result(flow.members[0]!)).toMatchObject({ batch: flow.id });
      h.clock.travel({ seconds: 30 * 86_400 });
      const now = h.clock.now();
      expect(await h.composition.find(plain.id)).toMatchObject({ pendingJobs: 0 });
      expect(await h.composition.prune({ now })).toEqual({ batches: 0, results: 3 });
      expect(await h.composition.results(flow.id)).toEqual([resultOf(flow.members[0]!, expiresAt, flow.id)]);
    },
  },
  {
    name: 'leaves no member state behind when a batch is pruned: the same id counts its members afresh',
    async run(h) {
      const id = crypto.randomUUID();
      const member = crypto.randomUUID();
      const batch: NewBatch = { id, kind: 'batch', total: 2, allowFailures: true };
      const jobs = [{ queue: `member:${member}`, payload: '{}', delaySeconds: 0 }];
      await h.composition.create([batch], jobs);
      expect(await h.end(id, member, 'failed', await h.claim(member))).toBe(true);
      h.clock.travel({ seconds: 10 });
      expect(await h.composition.prune({ now: h.clock.now(), unfinishedBefore: h.clock.now() })).toEqual({ batches: 1, results: 0 });
      await h.composition.create([batch], jobs);
      expect(await h.end(id, member, 'succeeded', await h.claim(member))).toBe(true);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, failedJobIds: [] });
    },
  },
  {
    name: 'keeps the batch structure the same size however many jobs ended',
    async run(h) {
      const { id, members } = await h.create({ total: 300, allowFailures: true });
      await h.run(id, members[0]!, 'succeeded');
      const first = (await h.raw(id))!.length;
      for (const [n, member] of members.slice(1, 201).entries()) await h.run(id, member, n % 2 === 0 ? 'failed' : 'succeeded');
      // What is written for a job is its own member and the counters: a few digits more, never a share of the 200 members that ended.
      expect((await h.raw(id))!.length - first).toBeLessThan(8);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 300 - 1 - 100, failedJobs: 100 });
    },
  },
  {
    name: 'refuses an invalid settlement also for a claim that expired',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });
      const stale = await h.claim(members[0]!);
      await h.reclaim(members[0]!);
      await expect(h.driver.ack(stale, undefined, { batch: { ...h.settlement(id, members[0]!, 'succeeded'), id: 'x' } })).rejects.toThrow(QueueError);
    },
  },
  {
    name: 'returns the results of the members of a flow only',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
      const expiresAt = h.clock.now() + 60_000;
      await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), resultOf(members[0]!, expiresAt, id));
      // A result that names the flow without being the result of one of its jobs is not the flow's.
      const stranger = crypto.randomUUID();
      await h.driver.push('stranger', '{}', 0);
      await h.driver.ack((await h.driver.reserve(['stranger']))!, undefined, { result: resultOf(stranger, expiresAt, id) });
      // Nor is the result of one of its members that names another batch.
      const other = await h.create({ kind: 'flow', total: 1 });
      await h.driver.push('stranger', '{}', 0);
      await h.driver.ack((await h.driver.reserve(['stranger']))!, undefined, { result: resultOf(members[1]!, expiresAt, other.id) });
      expect(await h.composition.results(id)).toEqual([resultOf(members[0]!, expiresAt, id)]);
      expect(await h.composition.results(other.id)).toEqual([]);
      expect(await h.composition.results(crypto.randomUUID())).toEqual([]);
    },
  },
  {
    name: 'refuses a prune with a time that is not finite, and deletes nothing',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });
      await h.run(id, members[0]!, 'succeeded');
      const now = h.clock.now() + 1000;
      for (const options of [{ now: Number.NaN }, { now: Number.POSITIVE_INFINITY }, { now, finishedBefore: Number.POSITIVE_INFINITY }, { now, cancelledBefore: Number.NaN }, { now, unfinishedBefore: Number.NEGATIVE_INFINITY }, { now, finishedBefore: Number.POSITIVE_INFINITY, unfinishedBefore: 0 }]) {
        await expect(h.composition.prune(options), JSON.stringify(options)).rejects.toThrow(QueueError);
      }
      expect(await h.composition.find(id)).toBeDefined();
    },
  },
  ...([2, undefined, '1'] as const).map((version): Scenario => ({
    name: `never reads or writes a batch whose format version is ${version === undefined ? 'missing' : JSON.stringify(version)}`,
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      const job = await h.claim(members[0]!);
      await h.markFormat(id, version);
      const before = await h.raw(id);
      const late = { queue: 'late', payload: '{}', delaySeconds: 0 };
      await expect(h.driver.ack(job, undefined, { batch: h.settlement(id, members[0]!, 'succeeded') })).rejects.toThrow(QueueError);
      await expect(h.driver.fail(job, { batch: h.settlement(id, members[0]!, 'failed') })).rejects.toThrow(QueueError);
      await expect(h.composition.find(id)).rejects.toThrow(QueueError);
      await expect(h.composition.cancel(id)).rejects.toThrow(QueueError);
      await expect(h.composition.add(id, [late])).rejects.toThrow(QueueError);
      await expect(h.composition.results(id)).rejects.toThrow(QueueError);
      expect(await h.driver.size('late')).toBe(0);
      // Pruning leaves it for the release that wrote it, however old it is.
      expect(await h.composition.prune({ now: h.clock.now() + 1e9, unfinishedBefore: h.clock.now() + 1e9, finishedBefore: h.clock.now() + 1e9, cancelledBefore: h.clock.now() + 1e9 })).toEqual({ batches: 0, results: 0 });
      expect(await h.raw(id)).toBe(before);
      // The job stayed claimed: it is claimed again only after its claim expires, with the next token.
      expect(await h.driver.reserve([`member:${members[0]}`])).toBeUndefined();
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  })),
  ...(['batch', 'flow'] as const).map((kind): Scenario => ({
    name: `refuses an ack and a fail of a member of a ${kind} whose state it does not know, and the job stays claimed`,
    async run(h) {
      const { id, members } = await h.create({ kind, total: 2, allowFailures: true });
      const job = await h.claim(members[0]!);
      await h.markMember(id, members[0]!, 'running');
      const before = await h.raw(id);
      const found = await h.composition.find(id);
      const result = resultOf(members[0]!, h.clock.now() + 60_000, id);
      for (const outcome of ['succeeded', 'skipped', 'failed'] as const) {
        await expect(h.end(id, members[0]!, outcome, job, result), outcome).rejects.toThrow(QueueError);
      }
      // Nothing visible was written: not the batch structure (`raw`), its counts, a continuation, a result. A driver's own tests compare the member store too.
      expect(await h.raw(id)).toBe(before);
      expect(await h.composition.find(id)).toEqual(found);
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      expect(await h.composition.results(id)).toEqual([]);
      expect(await h.follows()).toEqual([]);
      // The claim is still held: the job is claimed again only after it expires, with the next token.
      expect(await h.driver.reserve([`member:${members[0]}`])).toBeUndefined();
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  })),
  {
    name: 'refuses an add with a delay it cannot hold among valid jobs, and counts and queues nothing',
    async run(h) {
      const { id } = await h.create({ total: 1 });
      const ok = { queue: 'late', payload: '{}', delaySeconds: 0 };
      await expect(h.composition.add(id, [ok, { ...ok, delaySeconds: Number.NaN }, ok])).rejects.toThrow(QueueError);
      expect(await h.composition.find(id)).toMatchObject({ totalJobs: 1, pendingJobs: 1 });
      expect(await h.driver.size('late')).toBe(0);
      expect(await h.composition.add(id, [])).toBe(false);
    },
  },
  {
    name: 'lets exactly one of a stale and a current ack count',
    async run(h) {
      const { id, members } = await h.create({ total: 2 });
      const stale = await h.claim(members[0]!);
      const holder = await h.reclaim(members[0]!);
      const outcomes = await Promise.all([h.end(id, members[0]!, 'succeeded', stale), h.end(id, members[0]!, 'succeeded', holder!)]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1 });
    },
  },
  {
    name: 'queues then and finally once each when the last two jobs end together',
    async run(h) {
      const { id, members } = await h.create({ total: 2 });
      const jobs = await Promise.all(members.map((member) => h.claim(member)));
      const outcomes = await Promise.all(members.map((member, n) => h.end(id, member, 'succeeded', jobs[n]!)));
      expect(outcomes).toEqual([true, true]);
      expect(await h.follows()).toEqual(['then', 'finally']);
    },
  },
  {
    name: 'queues a continuation with its payload as it was, and availableAt added',
    async run(h) {
      const extra = { list: [], object: {}, nothing: null, big: Number.MAX_SAFE_INTEGER, text: 'héllo ☃ 日本', nested: { a: { b: [1, { c: 2 }] } } };
      const original = (label: string) => ({ v: 1, label, extra });
      const { id, members } = await h.create({ total: 1, payload: (label) => JSON.stringify(original(label)) });
      await h.run(id, members[0]!, 'succeeded');
      const payloads = (await h.drain()).map((payload) => JSON.parse(payload) as unknown);
      expect(payloads).toEqual([{ ...original('then'), availableAt: h.clock.now() }, { ...original('finally'), availableAt: h.clock.now() }]);
    },
  },
  {
    name: 'reads a result only while it has not expired: at its time it is gone',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 1 });
      await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), resultOf(members[0]!, h.clock.now() + 1, id));
      expect(await h.composition.result(members[0]!)).toBeDefined();
      h.clock.travel({ milliseconds: 1 });
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      expect(await h.composition.results(id)).toHaveLength(1);
    },
  },
  {
    name: 'prunes a result at the time it expires, not before',
    async run(h) {
      const now = h.clock.now();
      for (const expiresAt of [now, now + 1]) {
        const id = crypto.randomUUID();
        await h.driver.push('loose', '{}', 0);
        await h.driver.ack((await h.driver.reserve(['loose']))!, undefined, { result: resultOf(id, expiresAt) });
      }
      expect(await h.composition.prune({ now })).toEqual({ batches: 0, results: 1 });
      expect(await h.composition.prune({ now: now + 1 })).toEqual({ batches: 0, results: 1 });
    },
  },
  {
    name: 'prunes batches strictly before a cutoff: a batch at the cutoff stays',
    async run(h) {
      const finished = await h.create({ total: 1 });
      await h.run(finished.id, finished.members[0]!, 'succeeded');
      const cancelled = await h.create({ total: 2 });
      await h.composition.cancel(cancelled.id);
      const open = await h.create({ total: 1 });
      const at = h.clock.now();
      expect(await h.composition.prune({ now: at, finishedBefore: at, cancelledBefore: at, unfinishedBefore: at })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now: at, finishedBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.prune({ now: at, cancelledBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.prune({ now: at, unfinishedBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(open.id)).toBeUndefined();
    },
  },

];

describe.each(queueKinds)('the %s queue driver, composing batches', (kind) => {
  it('says whether it keeps batches and results', async () => {
    const queue = await queueUnderTest(kind);
    try {
      expect((await queue.driver.composition?.()) !== undefined).toBe(COMPOSES[kind]);
    } finally {
      await queue.close();
    }
  });

  describe.runIf(COMPOSES[kind])('that composes', () => {
    it.each(SCENARIOS.map(({ name, run }) => [name, run] as const))('%s', async (_name, run) => {
      const { h, close } = await harness(kind);
      try {
        await run(h);
      } finally {
        await close();
      }
    });
  });
});
