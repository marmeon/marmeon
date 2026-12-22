import { TransactionError } from '@marmeon/core';
import { Connections, outsideTransaction, sql, type Connection } from '@marmeon/database';
import { describe, expect, it, vi } from 'vitest';
import {
  composingQueue,
  connectionOptions,
  databaseConnections,
  databaseKindsAndMysql,
  openDriver,
  queueKindsAndMysql,
  redisConnections,
  silent,
  type MysqlTarget,
  type QueueKind,
  type QueueTarget,
  type QueueUnderTest,
  type SharedTarget,
} from '../__fixtures__/targets.ts';
import { databaseQueueConnection } from '../connections.ts';
import { MAX_FLOW_CHILDREN } from '../composition.ts';
import {
  BatchRefusedError,
  type BatchSettlement,
  type FailedJob,
  type NewBatch,
  type QueueComposition,
  type ReservedJob,
  type ResultWrite,
  type Settlement,
  type StoredPush,
} from '../driver.ts';
import { QueueError } from '../registry.ts';
import { gatedAtStatement, gatedAtUnitStart, startsUnit, turns, type Plugin } from '../__fixtures__/gates.ts';
import { DatabaseFailedJobStore, DatabaseQueueDriver } from './database.ts';
import type { Transaction } from '@marmeon/database';

// The conformance suite of the composition contract: one table of scenarios that every driver which composes has to pass unchanged.
// A driver that gets the capability turns its flag on in COMPOSES; the table is not copied.
// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`), through the driver and its store.

/** Whether a driver offers `composition()`: the flag a driver's step turns on once its store passes the table. */
const COMPOSES: Record<QueueKind | 'mysql', boolean> = { memory: true, sqlite: true, pgsql: true, redis: true, mysql: true };

type Kind = QueueKind | 'mysql';
type Under = QueueUnderTest<QueueTarget | MysqlTarget>;

type Outcome = BatchSettlement['outcome'];

/** A refusal a worker of another release could answer: a `BatchRefusedError`, which is no `QueueError` (that would mean a settlement that can never be written). */
async function refused(attempt: Promise<unknown>, message?: RegExp): Promise<void> {
  const error = await attempt.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

  expect(error).toBeInstanceOf(BatchRefusedError);
  expect(error).not.toBeInstanceOf(QueueError);
  if (message !== undefined) expect((error as Error).message).toMatch(message);
}

/** What a scenario works with: one batch of jobs on queues of their own, and the jobs its continuations queue on `follow`. */
interface Harness {
  readonly driver: QueueUnderTest['driver'];
  readonly composition: QueueComposition;
  readonly clock: QueueUnderTest['clock'];
  readonly retryAfterSeconds: number;
  /** Creates a batch (or flow) of `total` jobs, each on a queue of its own, with continuations that name themselves (`payload`: the record a continuation has, by its label). */
  create(options: {
    kind?: 'batch' | 'flow';
    total: number;
    allowFailures?: boolean;
    payload?: (label: string) => string;
  }): Promise<{ id: string; members: string[] }>;
  /** Lets every claim expire and claims `member` again: the token (`attempts`) of the new claim. */
  reclaim(member: string): Promise<ReservedJob | undefined>;
  markFormat(id: string, v: unknown): Promise<void>;
  /** Writes the state of a member as a release that knows another one would. */
  markMember(id: string, member: string, state: string): Promise<void>;
  raw(id: string): Promise<string | undefined>;
  /** Writes the stored result of `member` of the flow `batch` as broken text. */
  markResult(batch: string, member: string, value: string): Promise<void>;
  /** The records of the continuations queued since the last call, in order; each is taken off the queue. */
  drain(): Promise<string[]>;
  /** Claims the job of `member`. */
  claim(member: string): Promise<ReservedJob>;
  /** Queues a job of `member` again, as `queue:retry` does, and claims it. */
  claimAgain(member: string): Promise<ReservedJob>;
  /** Settles a claimed job: `ack` for a success or a skip, `fail` for a failure. */
  end(batch: string, member: string, outcome: Outcome, job: ReservedJob, result?: ResultWrite): Promise<boolean>;
  /** Lets every claim expire and claims the next job of `queue` again. */
  reclaimQueue(queue: string): Promise<ReservedJob | undefined>;
  /** Claims `member` and ends it. */
  run(batch: string, member: string, outcome: Outcome): Promise<boolean>;
  /** The labels of the continuations queued since the last call, in order; each is taken off the queue. */
  follows(): Promise<string[]>;
  settlement(batch: string, member: string, outcome: Outcome): BatchSettlement;
}

const RETRY_AFTER_SECONDS = 90;
const record = (label: string) => JSON.stringify({ v: 1, label });
const push = (label: string, payload = record): StoredPush => ({ queue: 'follow', payload: payload(label) });

async function harness(
  kind: Kind,
  options: { retryAfterSeconds?: number } = {},
): Promise<{ h: Harness; close: () => Promise<void>; queue: Under }> {
  const queue = await composingQueue(kind, { retryAfterSeconds: RETRY_AFTER_SECONDS, ...options });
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
    markResult: (batch, member, value) => queue.markResult(batch, member, value),
    async reclaim(member) {
      clock.travel({ seconds: (options.retryAfterSeconds ?? RETRY_AFTER_SECONDS) + 1 });

      return driver.reserve([queueOf(member)]);
    },
    async reclaimQueue(name) {
      clock.travel({ seconds: (options.retryAfterSeconds ?? RETRY_AFTER_SECONDS) + 1 });

      return driver.reserve([name]);
    },
    async create({ kind: batchKind = 'batch', total, allowFailures = false, payload }) {
      const id = crypto.randomUUID();
      const members = Array.from({ length: total }, () => crypto.randomUUID());
      const batch: NewBatch =
        batchKind === 'batch'
          ? {
              id,
              kind: 'batch',
              total,
              allowFailures,
              // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
              then: push('then', payload),
              catch: push('catch', payload),
              finally: push('finally', payload),
            }
          : {
              id,
              kind: 'flow',
              total,
              allowFailures,
              members: members.map((member) => ({ id: member, job: 'test.child' })),
              parent: push('parent', payload),
            };

      await composition.create(
        [batch],
        members.map((member) => ({ queue: queueOf(member), payload: JSON.stringify({ member }), delaySeconds: 0 })),
      );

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

  return { h, queue, close: () => queue.close() };
}

const resultOf = (id: string, expiresAt: number, batch?: string): ResultWrite => ({
  id,
  job: 'test.child',
  value: JSON.stringify({ v: 1, data: id }),
  expiresAt,
  ...(batch === undefined ? {} : { batch }),
});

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
      expect(await h.composition.find(id)).toMatchObject({
        cancelledAt: h.clock.now(),
        failedJobs: 1,
        failedJobIds: [members[0]!],
      });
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

      expect(found).toMatchObject({
        kind: 'flow',
        totalJobs: 2,
        pendingJobs: 2,
        failedJobs: 1,
        failedJobIds: [members[0]!],
        allowFailures: true,
        createdAt: h.clock.now(),
      });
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

      await expect(h.composition.create([{ ...one, total: 2 }], [job, { ...job, delaySeconds: Number.NaN }])).rejects.toThrow(
        QueueError,
      );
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
    name: 'keeps a batch that finished with a failed job for failedBefore, and prunes one with nothing open or one that was cancelled by finishedBefore',
    async run(h) {
      const failing = await h.create({ total: 2, allowFailures: true });

      await h.run(failing.id, failing.members[0]!, 'failed');
      await h.run(failing.id, failing.members[1]!, 'succeeded');
      const clean = await h.create({ total: 2, allowFailures: true });

      await h.run(clean.id, clean.members[0]!, 'succeeded');
      await h.run(clean.id, clean.members[1]!, 'skipped');
      const cancelled = await h.create({ total: 2, allowFailures: true });

      await h.composition.cancel(cancelled.id);
      await h.run(cancelled.id, cancelled.members[0]!, 'failed');
      await h.run(cancelled.id, cancelled.members[1]!, 'succeeded');
      expect(await h.composition.find(failing.id)).toMatchObject({
        pendingJobs: 1,
        failedJobs: 1,
        finishedAt: expect.any(Number),
      });
      expect(await h.composition.find(cancelled.id)).toMatchObject({
        pendingJobs: 1,
        cancelledAt: expect.any(Number),
        finishedAt: expect.any(Number),
      });
      h.clock.travel({ seconds: 10 });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 2, results: 0 });
      expect(await h.composition.find(failing.id)).toBeDefined();
      expect(await h.composition.find(clean.id)).toBeUndefined();
      expect(await h.composition.find(cancelled.id)).toBeUndefined();
      expect(await h.composition.prune({ now, failedBefore: now - 20_000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, failedBefore: now - 5000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(failing.id)).toBeUndefined();
    },
  },
  {
    name: 'keeps a flow while its parent has not ended: finishedBefore and failedBefore never match it, unfinishedBefore does',
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 2 });

      for (const member of flow.members) await h.run(flow.id, member, 'succeeded');
      h.clock.travel({ seconds: 10 });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now + 1000, failedBefore: now + 1000 })).toEqual({
        batches: 0,
        results: 0,
      });
      expect(await h.composition.prune({ now, cancelledBefore: now + 1000, unfinishedBefore: now - 20_000 })).toEqual({
        batches: 0,
        results: 0,
      });
      expect(await h.composition.find(flow.id)).toBeDefined();
      expect(await h.composition.prune({ now, unfinishedBefore: now - 5000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(flow.id)).toBeUndefined();
    },
  },
  {
    name: 'keeps a flow that was cancelled before it finished while its parent has not ended, and removes it with cancelledBefore; once the parent failed it goes by failedBefore',
    async run(h) {
      const waiting = await h.create({ kind: 'flow', total: 2 });

      expect(await h.composition.cancel(waiting.id)).toBe(true);
      const failing = await h.create({ kind: 'flow', total: 2 });

      expect(await h.composition.cancel(failing.id)).toBe(true);
      h.clock.travel({ seconds: 10 });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now + 1000, failedBefore: now + 1000 })).toEqual({
        batches: 0,
        results: 0,
      });
      expect(await h.composition.prune({ now, cancelledBefore: now - 20_000 })).toEqual({ batches: 0, results: 0 });
      // The parents of both are queued; the second one fails for good (its FlowFailedError).
      const parents = [(await h.driver.reserve(['follow']))!, (await h.driver.reserve(['follow']))!];

      expect(await h.driver.fail(parents[0]!, { parentOf: failing.id })).toBe(true);
      expect(await h.composition.prune({ now, cancelledBefore: now + 1000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(waiting.id)).toBeUndefined();
      expect(await h.composition.find(failing.id)).toBeDefined();
      expect(await h.composition.prune({ now, failedBefore: now })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, failedBefore: now + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(failing.id)).toBeUndefined();
    },
  },
  {
    name: 'prunes a flow whose parent failed by failedBefore from its last failure, and one whose retried parent then succeeded by finishedBefore from that end',
    async run(h) {
      const failing = await h.create({ kind: 'flow', total: 1 });
      const retried = await h.create({ kind: 'flow', total: 1 });

      await h.run(failing.id, failing.members[0]!, 'succeeded');
      await h.run(retried.id, retried.members[0]!, 'succeeded');
      const failParent = async (flow: string) => {
        const job = (await h.driver.reserve(['follow']))!;

        expect(await h.driver.fail(job, { parentOf: flow })).toBe(true);
      };

      await failParent(failing.id);
      await failParent(retried.id);
      const first = h.clock.now();

      h.clock.travel({ seconds: 100 });
      // A retry: the parent runs again and fails again, which moves the time; for the other flow it succeeds.
      await h.driver.push('follow', '{}', 0);
      await failParent(failing.id);
      await h.driver.push('follow', '{}', 0);
      expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: retried.id })).toBe(true);
      const second = h.clock.now();

      expect(second).toBeGreaterThan(first);
      expect(await h.composition.prune({ now: second, finishedBefore: second, failedBefore: second })).toEqual({
        batches: 0,
        results: 0,
      });
      expect(
        await h.composition.prune({
          now: second,
          failedBefore: second + 1,
          unfinishedBefore: second + 1,
          cancelledBefore: second + 1,
        }),
      ).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(failing.id)).toBeUndefined();
      expect(await h.composition.find(retried.id)).toBeDefined();
      expect(await h.composition.prune({ now: second, finishedBefore: second + 1 })).toEqual({ batches: 1, results: 0 });
    },
  },
  {
    name: 'reopens a flow whose parent failed when the parent is queued again: it is kept like a flow whose parent waits, and goes by the end of the parent after that',
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 1 });
      const plain = await h.create({ total: 1 });

      await h.run(flow.id, flow.members[0]!, 'succeeded');
      expect(await h.driver.fail((await h.driver.reserve(['follow']))!, { parentOf: flow.id })).toBe(true);
      h.clock.travel({ seconds: 10 });
      const now = h.clock.now();

      expect(await h.composition.reopenParent(flow.id)).toBe(true);
      expect(await h.composition.prune({ now, finishedBefore: now + 1000, failedBefore: now + 1000 })).toEqual({
        batches: 0,
        results: 0,
      });
      // A flow without a mark is a stored flow too; an unknown id, one that is no UUID and a plain batch are not.
      expect(await h.composition.reopenParent(flow.id)).toBe(true);
      expect(await h.composition.reopenParent(crypto.randomUUID())).toBe(false);
      expect(await h.composition.reopenParent('x')).toBe(false);
      const stored = await h.raw(plain.id);

      expect(await h.composition.reopenParent(plain.id)).toBe(false);
      expect(await h.raw(plain.id)).toBe(stored);
      // The parent runs and ends: the flow goes by that time.
      await h.driver.push('follow', '{}', 0);
      expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: flow.id })).toBe(true);
      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(flow.id)).toBeUndefined();
    },
  },
  {
    name: 'prunes a flow whose parent ended or failed while its children have not ended, by finishedBefore or failedBefore from that time',
    async run(h) {
      const hours = 3_600_000;
      // An inner flow that is cancelled, so that its parent is queued, while its children never end; the outer flow is cancelled too, and skips the inner parent.
      const inner = await h.create({ kind: 'flow', total: 1 });
      const outer = await h.create({ kind: 'flow', total: 1 });

      expect(await h.composition.cancel(inner.id)).toBe(true);
      expect(await h.composition.cancel(outer.id)).toBe(true);
      const skipped = (await h.driver.reserve(['follow']))!;

      expect(
        await h.driver.ack(skipped, undefined, {
          batch: h.settlement(outer.id, outer.members[0]!, 'skipped'),
          parentOf: inner.id,
        }),
      ).toBe(true);
      expect((await h.composition.find(inner.id))?.finishedAt).toBeUndefined();
      // Another cancelled flow whose parent fails for good while its children have not ended.
      const failing = await h.create({ kind: 'flow', total: 1 });

      expect(await h.composition.cancel(failing.id)).toBe(true);
      expect(await h.driver.fail((await h.driver.reserve(['follow']))!, { parentOf: failing.id })).toBe(true);
      expect((await h.composition.find(failing.id))?.finishedAt).toBeUndefined();
      h.clock.travel({ seconds: 25 * 3600 });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now - 24 * hours })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(inner.id)).toBeUndefined();
      expect(await h.composition.find(failing.id)).toBeDefined();
      expect(await h.composition.prune({ now, failedBefore: now - 24 * hours })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(failing.id)).toBeUndefined();
      expect(await h.composition.find(outer.id)).toBeDefined();
    },
  },
  {
    name: 'prunes a flow by finishedBefore from the end of its parent, not from the end of its children, and not by failedBefore',
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 2 });

      for (const member of flow.members) await h.run(flow.id, member, 'succeeded');
      h.clock.travel({ seconds: 10 });
      expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: flow.id })).toBe(true);
      h.clock.travel({ seconds: 10 });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, failedBefore: now + 1000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, finishedBefore: now - 15_000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.composition.prune({ now, finishedBefore: now - 5000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(flow.id)).toBeUndefined();
    },
  },
  {
    name: 'notes the end of a parent that is a member of an outer flow as well: the inner flow is marked and the outer one counts the member',
    async run(h) {
      const inner = await h.create({ kind: 'flow', total: 1 });
      const outer = await h.create({ kind: 'flow', total: 1 });

      await h.run(inner.id, inner.members[0]!, 'succeeded');
      h.clock.travel({ seconds: 10 });
      const settled = await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, {
        batch: h.settlement(outer.id, outer.members[0]!, 'succeeded'),
        parentOf: inner.id,
      });

      expect(settled).toBe(true);
      expect(await h.composition.find(outer.id)).toMatchObject({ pendingJobs: 0, finishedAt: expect.any(Number) });
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(inner.id)).toBeUndefined();
      expect(await h.composition.find(outer.id)).toBeDefined();
    },
  },
  {
    name: 'notes the end of a parent only while the claim is held, refuses a flow id that is no UUID, and ignores a flow that is gone or is no flow',
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 1 });
      const plain = await h.create({ total: 1 });

      await h.run(flow.id, flow.members[0]!, 'succeeded');
      const stale = (await h.driver.reserve(['follow']))!;

      await expect(h.driver.ack(stale, undefined, { parentOf: 'x' })).rejects.toThrow(QueueError);
      const current = (await h.reclaimQueue('follow'))!;

      expect(await h.driver.ack(stale, undefined, { parentOf: flow.id })).toBe(false);
      const now = h.clock.now();

      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 0, results: 0 });
      expect(await h.driver.ack(current, undefined, { parentOf: flow.id })).toBe(true);
      expect(await h.composition.prune({ now, finishedBefore: now + 1000 })).toEqual({ batches: 1, results: 0 });
      await h.driver.push('follow', '{}', 0);
      expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: crypto.randomUUID() })).toBe(true);
      await h.driver.push('follow', '{}', 0);
      const stored = await h.raw(plain.id);

      expect(stored).toBeDefined();
      expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: plain.id })).toBe(true);
      expect(await h.raw(plain.id)).toBe(stored);
      await h.driver.push('follow', '{}', 0);
      expect(await h.driver.fail((await h.driver.reserve(['follow']))!, { parentOf: plain.id })).toBe(true);
      expect(await h.raw(plain.id)).toBe(stored);
      expect(await h.composition.find(plain.id)).toBeDefined();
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
    name: 'still lists a member whose stored result cannot be read, so that reading it is refused and the member is not taken for one that kept none',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 3, allowFailures: true });
      const expiresAt = h.clock.now() + 60_000;

      for (const member of members) await h.end(id, member, 'succeeded', await h.claim(member), resultOf(member, expiresAt, id));
      await h.markResult(id, members[1]!, '{"v":1,"data":');
      const found = await h.composition.results(id);

      expect(found.map((result) => result.id)).toEqual(members);
      // A store gives the raw text or an empty job: either way a reader of the class refuses it.
      const broken = found[1]!;

      expect(broken.job === '' || broken.value === '{"v":1,"data":').toBe(true);
      expect(found[0]).toEqual(resultOf(members[0]!, expiresAt, id));
      expect(found[2]).toEqual(resultOf(members[2]!, expiresAt, id));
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
      expect(await h.driver.ack((await h.driver.reserve(['loose']))!, undefined, { result: resultOf(loose, expiresAt) })).toBe(
        true,
      );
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
    name: 'creates a flow nested in another in one step, queues the inner parent after its children and counts the inner parent as a member of the outer flow',
    run: async (h) => {
      const [outer, inner, child, innerParent, innerChild] = Array.from({ length: 5 }, () => crypto.randomUUID()) as [
        string,
        string,
        string,
        string,
        string,
      ];
      const batches: NewBatch[] = [
        {
          id: outer,
          kind: 'flow',
          total: 2,
          allowFailures: false,
          members: [
            { id: child, job: 'test.child' },
            { id: innerParent, job: 'test.parent' },
          ],
          parent: push('outer parent'),
        },
        {
          id: inner,
          kind: 'flow',
          total: 1,
          allowFailures: false,
          members: [{ id: innerChild, job: 'test.child' }],
          parent: push('inner parent'),
        },
      ];

      await h.composition.create(
        batches,
        [child, innerChild].map((member) => ({
          queue: `member:${member}`,
          payload: JSON.stringify({ member }),
          delaySeconds: 0,
        })),
      );
      expect(await h.composition.find(outer)).toMatchObject({ kind: 'flow', totalJobs: 2, pendingJobs: 2 });
      expect(await h.composition.find(inner)).toMatchObject({ kind: 'flow', totalJobs: 1, pendingJobs: 1 });
      await h.run(outer, child, 'succeeded');
      await h.run(inner, innerChild, 'succeeded');
      // The inner parent is queued by the inner flow; the outer one waits for it.
      const parent = await h.driver.reserve(['follow']);

      expect(JSON.parse(parent!.payload)).toMatchObject({ label: 'inner parent' });
      expect(await h.composition.find(outer)).toMatchObject({ pendingJobs: 1 });
      expect((await h.composition.find(outer))?.finishedAt).toBeUndefined();
      expect(await h.driver.ack(parent!, undefined, { batch: h.settlement(outer, innerParent, 'succeeded') })).toBe(true);
      expect(await h.follows()).toEqual(['outer parent']);
      expect(await h.composition.find(outer)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
    },
  },
  {
    name: 'queues the parent of the outer flow when the parent of a nested flow fails, and cancels the outer flow',
    run: async (h) => {
      const [outer, inner, innerParent, innerChild] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [
        string,
        string,
        string,
        string,
      ];
      const batches: NewBatch[] = [
        {
          id: outer,
          kind: 'flow',
          total: 1,
          allowFailures: false,
          members: [{ id: innerParent, job: 'test.parent' }],
          parent: push('outer parent'),
        },
        {
          id: inner,
          kind: 'flow',
          total: 1,
          allowFailures: false,
          members: [{ id: innerChild, job: 'test.child' }],
          parent: push('inner parent'),
        },
      ];

      await h.composition.create(batches, [
        { queue: `member:${innerChild}`, payload: JSON.stringify({ member: innerChild }), delaySeconds: 0 },
      ]);
      await h.run(inner, innerChild, 'succeeded');
      const parent = await h.driver.reserve(['follow']);

      expect(await h.driver.fail(parent!, { batch: h.settlement(outer, innerParent, 'failed') })).toBe(true);
      expect(await h.follows()).toEqual(['outer parent']);
      expect(await h.composition.find(outer)).toMatchObject({ failedJobs: 1, failedJobIds: [innerParent] });
      expect((await h.composition.find(outer))?.cancelledAt).toBeDefined();
    },
  },
  {
    name: 'creates nothing when the inner flow of a nested pair is refused, though its parent is a member with no job of its own',
    run: async (h) => {
      const [outer, inner, innerParent, innerChild] = Array.from({ length: 4 }, () => crypto.randomUUID()) as [
        string,
        string,
        string,
        string,
      ];
      const job = { queue: `member:${innerChild}`, payload: JSON.stringify({ member: innerChild }), delaySeconds: 0 };
      const good: NewBatch = {
        id: outer,
        kind: 'flow',
        total: 1,
        allowFailures: false,
        members: [{ id: innerParent, job: 'test.parent' }],
        parent: push('outer parent'),
      };
      // The inner flow says it has two children but lists one.
      const bad: NewBatch = {
        id: inner,
        kind: 'flow',
        total: 2,
        allowFailures: false,
        members: [{ id: innerChild, job: 'test.child' }],
        parent: push('inner parent'),
      };

      await expect(h.composition.create([good, bad], [job])).rejects.toThrow(QueueError);
      expect(await h.composition.find(outer)).toBeUndefined();
      expect(await h.composition.find(inner)).toBeUndefined();
      expect(await h.driver.size(job.queue)).toBe(0);
      expect(await h.follows()).toEqual([]);
    },
  },
  {
    name: 'queues the outer parent of a flow that continues only after every member ended, the failed inner parent counted',
    run: async (h) => {
      const [outer, inner, child, innerParent, innerChild] = Array.from({ length: 5 }, () => crypto.randomUUID()) as [
        string,
        string,
        string,
        string,
        string,
      ];
      const batches: NewBatch[] = [
        {
          id: outer,
          kind: 'flow',
          total: 2,
          allowFailures: true,
          members: [
            { id: child, job: 'test.child' },
            { id: innerParent, job: 'test.parent' },
          ],
          parent: push('outer parent'),
        },
        {
          id: inner,
          kind: 'flow',
          total: 1,
          allowFailures: false,
          members: [{ id: innerChild, job: 'test.child' }],
          parent: push('inner parent'),
        },
      ];

      await h.composition.create(
        batches,
        [child, innerChild].map((member) => ({
          queue: `member:${member}`,
          payload: JSON.stringify({ member }),
          delaySeconds: 0,
        })),
      );
      await h.run(inner, innerChild, 'succeeded');
      const parent = await h.driver.reserve(['follow']);

      expect(await h.driver.fail(parent!, { batch: h.settlement(outer, innerParent, 'failed') })).toBe(true);
      // The outer child has not ended: the outer parent waits, and the flow is not cancelled.
      expect(await h.follows()).toEqual([]);
      expect(await h.composition.find(outer)).toMatchObject({ failedJobs: 1, failedJobIds: [innerParent] });
      expect((await h.composition.find(outer))?.cancelledAt).toBeUndefined();
      await h.run(outer, child, 'succeeded');
      expect(await h.follows()).toEqual(['outer parent']);
      expect(await h.composition.find(outer)).toMatchObject({ pendingJobs: 1, failedJobs: 1 });
      expect((await h.composition.find(outer))?.finishedAt).toBeDefined();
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
        {
          id,
          kind: 'flow',
          total: MAX_FLOW_CHILDREN + 1,
          allowFailures: false,
          members: Array.from({ length: MAX_FLOW_CHILDREN + 1 }, (_, n) => member(n)),
        },
      ];

      for (const batch of refused)
        await expect(h.composition.create([batch], [job]), JSON.stringify(batch).slice(0, 80)).rejects.toThrow(QueueError);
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
      expect((await h.composition.find(id))?.members).toEqual(members.map((member) => ({ ...member, state: 'pending' })));
    },
  },
  ...(
    [
      ['a batch id that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, id: '../x' })],
      ['a member that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, member: 'm1' })],
      ['a job that is no UUID', (settlement: BatchSettlement) => ({ ...settlement, job: "1' or '1'='1" })],
      [
        'an outcome that is none of the three',
        (settlement: BatchSettlement) => ({ ...settlement, outcome: 'done' as BatchSettlement['outcome'] }),
      ],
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
      [
        'a result batch that is no UUID',
        (_id: string, member: string) => ({ id: member, job: 'test.child', value: '{}', expiresAt: 1, batch: '../x' }),
      ],
      [
        'a result of another batch than the one it settles',
        (_id: string, member: string) => ({
          id: member,
          job: 'test.child',
          value: '{}',
          expiresAt: 1,
          batch: crypto.randomUUID(),
        }),
      ],
      [
        'a result of another job than the one it settles',
        (id: string) => ({ id: crypto.randomUUID(), job: 'test.child', value: '{}', expiresAt: 1, batch: id }),
      ],
      [
        'a result without a job name',
        (id: string, member: string) => ({ id: member, value: '{}', expiresAt: 1, batch: id }) as unknown as ResultWrite,
      ],
      [
        'a result without a value',
        (id: string, member: string) => ({ id: member, job: 'test.child', expiresAt: 1, batch: id }) as unknown as ResultWrite,
      ],
      [
        'a result that expires at no time',
        (id: string, member: string) => ({ id: member, job: 'test.child', value: '{}', expiresAt: Number.NaN, batch: id }),
      ],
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
      const ended = new Map([
        [members[0]!, 'done'],
        ...members.slice(1, 201).map((member, n) => [member, n % 2 === 0 ? 'failed' : 'done'] as const),
      ]);

      expect(found?.members).toEqual(
        members.map((member) => ({ id: member, job: 'test.child', state: ended.get(member) ?? 'pending' })),
      );
    },
  },
  {
    name: 'reports where each member of a flow stands: pending until it ends, then done or failed, and a skipped one as done',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 4, allowFailures: true });

      expect((await h.composition.find(id))?.members?.map((member) => member.state)).toEqual([
        'pending',
        'pending',
        'pending',
        'pending',
      ]);
      await h.run(id, members[0]!, 'succeeded');
      await h.run(id, members[1]!, 'failed');
      await h.run(id, members[2]!, 'skipped');
      const found = await h.composition.find(id);

      expect(found?.members?.map(({ id: member, state }) => [member, state])).toEqual([
        [members[0], 'done'],
        [members[1], 'failed'],
        [members[2], 'done'],
        [members[3], 'pending'],
      ]);
    },
  },
  {
    name: 'removes the result of a job of a plain batch when it expires, while the batch is stored, and keeps that of a flow child',
    async run(h) {
      const plain = await h.create({ total: 2 });
      const flow = await h.create({ kind: 'flow', total: 1 });
      const expiresAt = h.clock.now() + 1000;

      await h.end(
        plain.id,
        plain.members[0]!,
        'succeeded',
        await h.claim(plain.members[0]!),
        resultOf(plain.members[0]!, expiresAt),
      );
      // A result that names its plain batch, and one that names the flow without being a member's, are no flow child's either.
      await h.end(
        plain.id,
        plain.members[1]!,
        'succeeded',
        await h.claim(plain.members[1]!),
        resultOf(plain.members[1]!, expiresAt, plain.id),
      );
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
      expect(await h.composition.prune({ now: h.clock.now(), unfinishedBefore: h.clock.now() })).toEqual({
        batches: 1,
        results: 0,
      });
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
      await expect(
        h.driver.ack(stale, undefined, { batch: { ...h.settlement(id, members[0]!, 'succeeded'), id: 'x' } }),
      ).rejects.toThrow(QueueError);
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
      await h.driver.ack((await h.driver.reserve(['stranger']))!, undefined, {
        result: resultOf(members[1]!, expiresAt, other.id),
      });
      expect(await h.composition.results(id)).toEqual([resultOf(members[0]!, expiresAt, id)]);
      expect(await h.composition.results(other.id)).toEqual([]);
      expect(await h.composition.results(crypto.randomUUID())).toEqual([]);
    },
  },
  {
    name: 'returns the results of a flow in the order of its members, whatever order the jobs ended in',
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 8 });
      const expiresAt = h.clock.now() + 60_000;
      // A fixed shuffle: neither the order of the members nor its reverse, so a store that returns them in the order they were written fails.
      const shuffled = [5, 2, 7, 0, 3, 6, 1, 4].map((index) => members[index]!);

      for (const member of shuffled) await h.end(id, member, 'succeeded', await h.claim(member), resultOf(member, expiresAt, id));
      expect((await h.composition.results(id)).map((result) => result.id)).toEqual(members);
    },
  },
  {
    name: 'refuses a prune with a time that is not a whole number of epoch milliseconds of 0 or more, and deletes nothing',
    async run(h) {
      const { id, members } = await h.create({ total: 1 });

      await h.run(id, members[0]!, 'succeeded');
      const now = h.clock.now() + 1000;

      for (const options of [
        { now: Number.NaN },
        { now: Number.POSITIVE_INFINITY },
        { now, finishedBefore: Number.POSITIVE_INFINITY },
        { now, cancelledBefore: Number.NaN },
        { now, failedBefore: Number.POSITIVE_INFINITY },
        { now, failedBefore: Number.NaN },
        { now, unfinishedBefore: Number.NEGATIVE_INFINITY },
        { now, finishedBefore: Number.POSITIVE_INFINITY, unfinishedBefore: 0 },
        { now, finishedBefore: 1.5 },
        { now, failedBefore: -1 },
        { now: -1 },
        { now: 1.5 },
        { now, cancelledBefore: -1 },
        { now, unfinishedBefore: 2 ** 53 },
        {} as never,
      ]) {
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

      await refused(h.driver.ack(job, undefined, { batch: h.settlement(id, members[0]!, 'succeeded') }), /cannot be read/);
      await refused(h.driver.fail(job, { batch: h.settlement(id, members[0]!, 'failed') }), /cannot be read/);
      await refused(h.composition.state!(id));
      await expect(h.composition.find(id)).rejects.toThrow(QueueError);
      await expect(h.composition.cancel(id)).rejects.toThrow(QueueError);
      await expect(h.composition.add(id, [late])).rejects.toThrow(QueueError);
      await expect(h.composition.results(id)).rejects.toThrow(QueueError);
      expect(await h.driver.size('late')).toBe(0);
      // Pruning leaves it for the release that wrote it, however old it is.
      expect(
        await h.composition.prune({
          now: h.clock.now() + 1e9,
          unfinishedBefore: h.clock.now() + 1e9,
          finishedBefore: h.clock.now() + 1e9,
          cancelledBefore: h.clock.now() + 1e9,
        }),
      ).toEqual({ batches: 0, results: 0 });
      expect(await h.raw(id)).toBe(before);
      // The job stayed claimed: it is claimed again only after its claim expires, with the next token.
      expect(await h.driver.reserve([`member:${members[0]}`])).toBeUndefined();
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  })),
  {
    name: 'refuses the end of a parent and the reopening of its flow when the flow has another format version, as a newer release may own it, and writes nothing',
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 1 });

      await h.run(flow.id, flow.members[0]!, 'succeeded');
      await h.markFormat(flow.id, 2);
      const before = await h.raw(flow.id);
      const parent = (await h.driver.reserve(['follow']))!;

      await refused(h.driver.ack(parent, undefined, { parentOf: flow.id }), /cannot be read/);
      await refused(h.driver.fail(parent, { parentOf: flow.id }), /cannot be read/);
      await refused(h.composition.reopenParent(flow.id), /cannot be read/);
      expect(await h.raw(flow.id)).toBe(before);
      // The parent stayed claimed.
      expect(await h.driver.reserve(['follow'])).toBeUndefined();
    },
  },
  ...(['the flow', 'the batch'] as const).map((unreadable): Scenario => ({
    name: `refuses a settlement with a batch part and a note on a flow when ${unreadable} has another format version, and writes neither`,
    async run(h) {
      const flow = await h.create({ kind: 'flow', total: 1 });
      const { id, members } = await h.create({ total: 2, allowFailures: true });
      const job = await h.claim(members[0]!);

      await h.markFormat(unreadable === 'the flow' ? flow.id : id, 2);
      const [flowBefore, batchBefore] = [await h.raw(flow.id), await h.raw(id)];

      await refused(
        h.driver.ack(job, undefined, { batch: h.settlement(id, members[0]!, 'succeeded'), parentOf: flow.id }),
        /cannot be read/,
      );
      await refused(h.driver.fail(job, { batch: h.settlement(id, members[0]!, 'failed'), parentOf: flow.id }), /cannot be read/);
      expect([await h.raw(flow.id), await h.raw(id)]).toEqual([flowBefore, batchBefore]);
      // The job stayed claimed.
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  })),
  ...(['running', 'failed', 'failed:x', 'failed:'] as const).map((stored): Scenario => ({
    name: `reports a member of a flow whose stored state is "${stored}" (one this release does not write) as pending, and the member after it by its own state`,
    async run(h) {
      const { id, members } = await h.create({ kind: 'flow', total: 3, allowFailures: true });

      await h.run(id, members[2]!, 'succeeded');
      await h.markMember(id, members[0]!, stored);
      const found = await h.composition.find(id);

      expect(found?.members?.map((member) => member.state)).toEqual(['pending', 'pending', 'done']);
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

      // A flow reports a state it does not know as pending: a caller that compensates for work then treats the job as possibly running.
      if (kind === 'flow') expect(found?.members?.[0]?.state).toBe('pending');
      const result = resultOf(members[0]!, h.clock.now() + 60_000, id);

      for (const outcome of ['succeeded', 'skipped', 'failed'] as const) {
        await refused(h.end(id, members[0]!, outcome, job, result), /state this release does not know/);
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
      const outcomes = await Promise.all([
        h.end(id, members[0]!, 'succeeded', stale),
        h.end(id, members[0]!, 'succeeded', holder!),
      ]);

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
      const extra = {
        list: [],
        object: {},
        nothing: null,
        big: Number.MAX_SAFE_INTEGER,
        text: 'héllo ☃ 日本',
        nested: { a: { b: [1, { c: 2 }] } },
      };
      const original = (label: string) => ({ v: 1, label, extra });
      const { id, members } = await h.create({ total: 1, payload: (label) => JSON.stringify(original(label)) });

      await h.run(id, members[0]!, 'succeeded');
      const payloads = (await h.drain()).map((payload) => JSON.parse(payload) as unknown);

      expect(payloads).toEqual([
        { ...original('then'), availableAt: h.clock.now() },
        { ...original('finally'), availableAt: h.clock.now() },
      ]);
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

      expect(await h.composition.prune({ now: at, finishedBefore: at, cancelledBefore: at, unfinishedBefore: at })).toEqual({
        batches: 0,
        results: 0,
      });
      expect(await h.composition.prune({ now: at, finishedBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.prune({ now: at, cancelledBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.prune({ now: at, unfinishedBefore: at + 1 })).toEqual({ batches: 1, results: 0 });
      expect(await h.composition.find(open.id)).toBeUndefined();
    },
  },
  {
    name: 'refuses the retry of a member of a plain batch whose stored state it does not know, and the job stays claimed',
    async run(h) {
      const { id, members } = await h.create({ total: 2, allowFailures: true });

      expect(await h.run(id, members[0]!, 'failed')).toBe(true);
      await h.follows();
      await h.markMember(id, members[0]!, 'unknown');
      const retry = await h.claimAgain(members[0]!);
      const before = await h.raw(id);

      await refused(
        h.driver.ack(retry, undefined, { batch: h.settlement(id, members[0]!, 'succeeded') }),
        /state this release does not know/,
      );
      expect(await h.raw(id)).toBe(before);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 1 });
      expect(await h.follows()).toEqual([]);
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    },
  },
  {
    name: 'reads the state of a batch and of a flow as find reads them, without the members and the failed ids',
    async run(h) {
      const batch = await h.create({ total: 3, allowFailures: true });

      expect(await h.run(batch.id, batch.members[0]!, 'failed')).toBe(true);
      expect(await h.run(batch.id, batch.members[1]!, 'succeeded')).toBe(true);
      const { members: _m, failedJobIds: _f, ...found } = (await h.composition.find(batch.id))!;
      const state = (await h.composition.state!(batch.id))!;

      expect(state).toEqual(found);
      expect(state).toMatchObject({ kind: 'batch', pendingJobs: 2, failedJobs: 1 });
      expect(Object.keys(state)).not.toContain('failedJobIds');
      expect(Object.keys(state)).not.toContain('members');
      expect(await h.composition.cancel(batch.id)).toBe(true);
      expect((await h.composition.state!(batch.id))?.cancelledAt).toBe(h.clock.now());

      const flow = await h.create({ kind: 'flow', total: 2, allowFailures: true });

      expect(await h.run(flow.id, flow.members[0]!, 'succeeded')).toBe(true);
      expect(await h.run(flow.id, flow.members[1]!, 'succeeded')).toBe(true);
      const { members: _n, failedJobIds: _g, ...flowFound } = (await h.composition.find(flow.id))!;

      expect(await h.composition.state!(flow.id)).toEqual(flowFound);
      expect(await h.composition.state!(flow.id)).toMatchObject({ kind: 'flow', finishedAt: h.clock.now() });
    },
  },
  {
    name: 'reads no state for an unknown batch or an id that is no lowercase UUID',
    async run(h) {
      expect(await h.composition.state!(crypto.randomUUID())).toBeUndefined();
      expect(await h.composition.state!("x' or '1'='1")).toBeUndefined();
      expect(await h.composition.state!(crypto.randomUUID().toUpperCase())).toBeUndefined();
    },
  },
  {
    name: 'refuses to read the state of a batch of another format version, as find does',
    async run(h) {
      const { id } = await h.create({ total: 1 });

      await h.markFormat(id, 2);
      await refused(h.composition.state!(id));
      await expect(h.composition.find(id)).rejects.toBeInstanceOf(QueueError);
    },
  },
];

describe.each(queueKindsAndMysql)('the %s queue driver, composing batches', (kind) => {
  it('says whether it keeps batches and results', async () => {
    const queue = await composingQueue(kind);

    try {
      expect((await queue.driver.composition?.()) !== undefined).toBe(COMPOSES[kind]);
    } finally {
      await queue.close();
    }
  });

  describe.runIf(COMPOSES[kind])('that composes', () => {
    it('keeps a result value as it was written, byte for byte', async () => {
      const { h, close } = await harness(kind);

      try {
        const { id, members } = await h.create({ total: 1 });
        // Text a store must not re-encode: astral and non-Latin characters, an escaped surrogate, whitespace and key order a parser would not keep.
        const value = `{"v":1,  "data":{"b":"€😀\\ud800 \u2028","a":${JSON.stringify('x'.repeat(60_000))},"b":2}}`;
        const written = { ...resultOf(members[0]!, h.clock.now() + 60_000), value };

        expect(await h.end(id, members[0]!, 'succeeded', await h.claim(members[0]!), written)).toBe(true);
        expect((await h.composition.result(members[0]!))?.value).toBe(value);
      } finally {
        await close();
      }
    });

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

describe.each(queueKindsAndMysql)('the %s queue driver, settling two jobs of one member', (kind) => {
  describe.runIf(COMPOSES[kind])('that composes', () => {
    it('counts a retry that succeeded once when its failure comes first: pending 1, failed 0, catch once', async () => {
      const { h, close } = await harness(kind);

      try {
        const { id, members } = await h.create({ total: 2, allowFailures: true });
        const first = await h.claim(members[0]!);
        const second = await h.claimAgain(members[0]!);

        expect(await h.end(id, members[0]!, 'failed', second)).toBe(true);
        expect(await h.end(id, members[0]!, 'succeeded', first)).toBe(true);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, failedJobIds: [] });
        expect(await h.follows()).toEqual(['catch']);
      } finally {
        await close();
      }
    });

    it('ignores the failure of a second job of a member that succeeded already: pending 1, failed 0, nothing queued', async () => {
      const { h, close } = await harness(kind);

      try {
        const { id, members } = await h.create({ total: 2, allowFailures: true });
        const first = await h.claim(members[0]!);
        const second = await h.claimAgain(members[0]!);

        expect(await h.end(id, members[0]!, 'succeeded', first)).toBe(true);
        expect(await h.end(id, members[0]!, 'failed', second)).toBe(true);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, failedJobIds: [] });
        expect(await h.follows()).toEqual([]);
      } finally {
        await close();
      }
    });
  });
});

/** The jobs of `queue` in total. */
const driverSize = (queue: Under, name: string) => queue.driver.size(name);

/** Waits until `count` statements of this database wait for a lock — the statements are then queued behind it, whichever got there first. */
async function waitForLockWaiters(queue: Under, count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const db = queue.connections!.get();
      const { rows } =
        queue.target.kind === 'mysql'
          ? await sql<{
              n: number | string;
            }>`select count(distinct w.requesting_engine_transaction_id) as n from performance_schema.data_lock_waits w
              join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id where l.object_schema = database()`.execute(
              db,
            )
          : await sql<{
              n: number | string;
            }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
              db,
            );

      expect(Number(rows[0]!.n)).toBeGreaterThanOrEqual(count);
    },
    { timeout: 10_000, interval: 20 },
  );
}

/** A trigger that refuses a job with the payload `explode`. */
async function refuseExplode(db: Connection<any>, kind: 'sqlite' | 'pgsql' | 'mysql'): Promise<void> {
  if (kind === 'sqlite') {
    await sql`create trigger refuse before insert on jobs when new.payload = 'explode' begin select raise(abort, 'refused'); end`.execute(
      db,
    );
  } else if (kind === 'mysql') {
    await sql
      .raw(
        `create trigger refuse before insert on jobs for each row begin if new.payload = 'explode' then signal sqlstate '45000' set message_text = 'refused'; end if; end`,
      )
      .execute(db);
  } else {
    await sql
      .raw(
        `create function refuse() returns trigger language plpgsql as $$ begin if new.payload = 'explode' then raise exception 'refused'; end if; return new; end $$`,
      )
      .execute(db);
    await sql`create trigger refuse before insert on jobs for each row execute function refuse()`.execute(db);
  }
}

/**
 * The connections of a second worker. Postgres: a pool of its own, so that the row locks decide. SQLite: the same ones, since `node:sqlite` waits
 * for a lock by blocking the thread, which would stop the other connection of this process from ever releasing it; the connection runs one
 * transaction at a time, so the two drivers interleave their statements between transactions only.
 */
function otherConnections(queue: Under) {
  return queue.target.kind === 'pgsql' || queue.target.kind === 'mysql'
    ? databaseConnections(connectionOptions(queue.target))
    : queue.connections!;
}

/** `handle` with a plugin that calls `then` once, from the result of the first statement sent through it. */
function atFirstStatement(handle: Connection<any>, then: () => void): Connection<any> {
  let called = false;
  const plugin: Plugin = {
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      if (!called) {
        called = true;
        then();
      }

      return result;
    },
  };

  return handle.withPlugin(plugin);
}

/** `handle` with a plugin that calls `then` once, from the result of the first statement of a unit's work, and waits for what it returns. */
function atUnitStart(handle: Connection<any>, then: () => Promise<void> | void): Connection<any> {
  const starts = new WeakSet<object>();
  let called = false;
  const plugin: Plugin = {
    transformQuery({ node, queryId }) {
      const raw = node as unknown as { kind: string; sqlFragments?: string[] };

      if (!called && raw.kind === 'RawNode' && startsUnit((raw.sqlFragments ?? []).join('').trimStart())) starts.add(queryId);

      return node;
    },
    async transformResult({ result, queryId }) {
      if (starts.has(queryId) && !called) {
        called = true;
        await then();
      }

      return result;
    },
  };

  return handle.withPlugin(plugin);
}

/** The schema `trx` writes in, to name it in `withSchema()`. */
async function currentSchema(trx: Connection<any>, kind: Kind): Promise<string> {
  if (kind === 'sqlite') return 'main';
  const { rows } = await sql<{
    name: string;
  }>`${sql.raw(kind === 'pgsql' ? 'select current_schema()' : 'select database()')} as name`.execute(trx);

  return rows[0]!.name;
}

/** The other handles of one transaction: each is a new object on the same connection. */
const derivedHandles: [string, (trx: Connection<any>, schema: string) => Connection<any>][] = [
  ['trx itself', (trx) => trx],
  ['trx.withTables()', (trx) => trx.withTables()],
  ['trx.withSchema()', (trx, schema) => trx.withSchema(schema)],
  ['trx.withoutPlugins()', (trx) => trx.withoutPlugins()],
];

describe.each(databaseKindsAndMysql)('the database queue driver on %s, composing batches in its own transaction', (kind) => {
  it(`counts 20 members that two workers acknowledge together to exactly 0 pending, and queues then and finally once each (${kind !== 'sqlite' ? 'on two pools of connections' : 'on one connection: the transactions run one after the other'})`, async () => {
    const { h, queue, close } = await harness(kind);
    const secondConnections = otherConnections(queue);
    const second = openDriver(queue.target as SharedTarget, secondConnections, { clock: queue.clock });

    try {
      const { id, members } = await h.create({ total: 20 });
      const jobs = await Promise.all(members.map((member) => h.claim(member)));
      const settle = (driver: typeof h.driver, member: string, job: ReservedJob) =>
        driver.ack(job, undefined, { batch: h.settlement(id, member, 'succeeded') });
      const outcomes = await Promise.all(
        members.map((member, n) => settle(n % 2 === 0 ? h.driver : second.driver, member, jobs[n]!)),
      );

      expect(outcomes).toEqual(members.map(() => true));
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
      expect(await h.follows()).toEqual(['then', 'finally']);
      // A late ack of any of them, from either worker, writes nothing.
      expect(await settle(second.driver, members[0]!, jobs[0]!)).toBe(false);
      expect(await h.follows()).toEqual([]);
    } finally {
      await second.close();
      if (secondConnections !== queue.connections) await secondConnections.destroy();
      await close();
    }
  });

  // The race a plain read loses: the transaction of the app took its snapshot of the batch (REPEATABLE READ) before the other worker committed the last-but-one member.
  it.runIf(kind === 'mysql')(
    "queues then and finally once each when the app's transaction read the batch before the other worker ended the last-but-one member, and ends the last",
    async () => {
      const { h, queue, close } = await harness(kind);
      const secondConnections = databaseConnections(connectionOptions(queue.target as SharedTarget));
      const second = openDriver(queue.target as SharedTarget, secondConnections, { clock: queue.clock });

      try {
        const { id, members } = await h.create({ total: 2 });
        const [first, last] = [await h.claim(members[0]!), await h.claim(members[1]!)];
        const connections = queue.connections!;
        const app = new DatabaseQueueDriver(
          {
            db: connections.get(),
            driver: 'mysql',
            hasPriority: async () => true,
            hasTables: async () => true,
            inTransaction: () => connections.inTransaction(),
            transaction: (work, options) => connections.transaction(() => work(), options),
          },
          { retryAfterSeconds: RETRY_AFTER_SECONDS, clock: queue.clock },
        );
        const ended = await connections.transaction(async () => {
          const level = await sql<{ level: string }>`select @@transaction_isolation as level`.execute(connections.get());

          expect(level.rows[0]!.level, 'the transaction of the app runs at the default level').toBe('REPEATABLE-READ');
          // The snapshot of this transaction: it has read the batch with both members open.
          const seen = await sql<{
            pending: number | string;
          }>`select pending_jobs as pending from job_batches where id = ${id}`.execute(connections.get());

          expect(Number(seen.rows[0]!.pending)).toBe(2);
          // The other worker ends the last-but-one member, and commits.
          expect(await second.driver.ack(last, undefined, { batch: h.settlement(id, members[1]!, 'succeeded') })).toBe(true);

          // This transaction ends the other member: it counts the commit that happened after its snapshot.
          return app.ack(first, undefined, { batch: h.settlement(id, members[0]!, 'succeeded') });
        });

        expect(ended).toBe(true);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 0, failedJobs: 0 });
        expect(await h.follows()).toEqual(['then', 'finally']);
      } finally {
        await second.close();
        await secondConnections.destroy();
        await close();
      }
    },
  );

  it('rolls the delete, the counters, the member and the result back when the insert of a continuation is refused, and the job stays claimed', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const { id, members } = await h.create({ total: 1, payload: () => 'explode' });
      const job = await h.claim(members[0]!);

      await refuseExplode(queue.connections!.get(), kind);
      const before = await h.raw(id);

      await expect(h.end(id, members[0]!, 'succeeded', job, resultOf(members[0]!, h.clock.now() + 1000, id))).rejects.toThrow(
        /refused/,
      );
      expect(await h.raw(id)).toBe(before);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
      expect(await h.composition.result(members[0]!)).toBeUndefined();
      const { rows } = await sql<{ n: number | string }>`select count(*) as n from job_batch_members`.execute(
        queue.connections!.get(),
      );

      expect(Number(rows[0]!.n)).toBe(0);
      expect(await h.driver.reserve([`member:${members[0]}`])).toBeUndefined();
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    } finally {
      await close();
    }
  });

  it('leaves neither a batch nor a job when the app transaction that created them rolls back, and keeps both when it commits', async () => {
    const { queue, close } = await harness(kind);

    try {
      const driver = queue.driver as DatabaseQueueDriver;
      const id = crypto.randomUUID();
      const batch: NewBatch = {
        id,
        kind: 'flow',
        total: 1,
        allowFailures: false,
        members: [{ id: crypto.randomUUID(), job: 'test.child' }],
      };
      const jobs = [{ queue: 'created', payload: '{}', delaySeconds: 0 }];

      await queue
        .connections!.get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          await (await driver.using(trx).composition())!.create([batch], jobs);
          expect(await (await driver.using(trx).composition())!.find(id)).toBeDefined();
          throw new Error('rollback');
        })
        .catch(() => {});
      expect(await (await driver.composition())!.find(id)).toBeUndefined();
      expect(await driver.size('created')).toBe(0);
      const { rows } = await sql<{ n: number | string }>`select count(*) as n from job_batch_members`.execute(
        queue.connections!.get(),
      );

      expect(Number(rows[0]!.n)).toBe(0);
      await queue
        .connections!.get()
        .transaction()
        .execute(async (trx: Transaction<any>) => (await driver.using(trx).composition())!.create([batch], jobs));
      expect((await (await driver.composition())!.find(id))?.members).toEqual(
        batch.members?.map((member) => ({ ...member, state: 'pending' })),
      );
      expect(await driver.size('created')).toBe(1);
    } finally {
      await close();
    }
  });

  it('offers no store, and refuses a settlement with a message that names the migration, while a table of batches and results is missing', async () => {
    const queue = await composingQueue(kind, { batches: false });

    try {
      expect(await queue.driver.composition?.()).toBeUndefined();
      await queue.driver.push('default', '{}', 0);
      const job = (await queue.driver.reserve(['default']))!;
      const id = crypto.randomUUID();
      const attempt = queue.driver.ack(job, undefined, { batch: { id, member: id, job: id, outcome: 'succeeded' } });

      // Missing tables can pass later: not a refusal the worker may answer by writing the job again without its batch.
      await refused(attempt, /make:queue-table/);
      expect(await queue.driver.size('default')).toBe(1);
      expect(await queue.driver.ack(job)).toBe(true);
    } finally {
      await queue.close();
    }
  });

  it('offers no store while only some of the tables exist', async () => {
    const queue = await composingQueue(kind);

    try {
      await sql`drop table job_results`.execute(queue.connections!.get());
      const fresh = openDriver(queue.target as SharedTarget, queue.connections!);

      expect(await fresh.driver.composition?.()).toBeUndefined();
    } finally {
      await queue.close();
    }
  });

  it('reads the flow members in the order they were given, and the job name in full', async () => {
    const { h, close } = await harness(kind);

    try {
      const members = Array.from({ length: 12 }, (_, n) => ({ id: crypto.randomUUID(), job: `${'a'.repeat(80)}.${n}` }));
      const id = crypto.randomUUID();

      await h.composition.create([{ id, kind: 'flow', total: 12, allowFailures: true, members }], []);
      for (const member of members.slice().reverse().slice(0, 6)) await h.driver.push(`member:${member.id}`, '{}', 0);
      for (const member of members.slice().reverse().slice(0, 6))
        await h.end(id, member.id, 'succeeded', await h.claim(member.id));
      const ended = new Set(
        members
          .slice()
          .reverse()
          .slice(0, 6)
          .map(({ id: member }) => member),
      );

      expect((await h.composition.find(id))?.members).toEqual(
        members.map((member) => ({ ...member, state: ended.has(member.id) ? 'done' : 'pending' })),
      );
    } finally {
      await close();
    }
  });

  /** A trigger that refuses a row with the job `explode` in `job_results`. */
  async function refuseResults(db: Connection<any>): Promise<void> {
    if (kind === 'sqlite') {
      await sql`create trigger refuse_result before insert on job_results begin select raise(abort, 'refused'); end`.execute(db);
    } else if (kind === 'mysql') {
      await sql
        .raw(
          `create trigger refuse_result before insert on job_results for each row signal sqlstate '45000' set message_text = 'refused'`,
        )
        .execute(db);
    } else {
      await sql
        .raw(`create function refuse_result() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`)
        .execute(db);
      await sql`create trigger refuse_result before insert on job_results for each row execute function refuse_result()`.execute(
        db,
      );
    }
  }

  const countOf = async (queue: Under, table: string) =>
    Number(
      (await sql<{ n: number | string }>`select count(*) as n from ${sql.id(table)}`.execute(queue.connections!.get())).rows[0]!
        .n,
    );

  it('rolls the delete, the counters and the member back when the insert of the result is refused', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const { id, members } = await h.create({ kind: 'flow', total: 2 });
      const job = await h.claim(members[0]!);

      await refuseResults(queue.connections!.get());
      const before = await h.raw(id);

      await expect(h.end(id, members[0]!, 'succeeded', job, resultOf(members[0]!, h.clock.now() + 1000, id))).rejects.toThrow(
        /refused/,
      );
      expect(await h.raw(id)).toBe(before);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
      const { rows } = await sql<{ state: string }>`select state from job_batch_members where member = ${members[0]!}`.execute(
        queue.connections!.get(),
      );

      expect(rows.map((row) => row.state)).toEqual(['pending']);
      expect(await countOf(queue, 'job_results')).toBe(0);
      expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
    } finally {
      await close();
    }
  });

  describe.each([
    ['ack', (driver: DatabaseQueueDriver, job: ReservedJob, settlement: Settlement) => driver.ack(job, undefined, settlement)],
    ['fail', (driver: DatabaseQueueDriver, job: ReservedJob, settlement: Settlement) => driver.fail(job, settlement)],
  ] as const)('through using(trx), the %s of a job', (name, end) => {
    const outcome = name === 'ack' ? 'succeeded' : 'failed';

    it('takes back the delete, the counters, the member and the result when the database refuses a write, and leaves the transaction of the app usable', async () => {
      const { h, queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        const { id, members } = await h.create({ total: 1, allowFailures: name === 'fail', payload: () => 'explode' });
        const job = await h.claim(members[0]!);

        await refuseExplode(queue.connections!.get(), kind);
        const before = await h.raw(id);

        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            const settlement = {
              batch: h.settlement(id, members[0]!, outcome),
              result: resultOf(members[0]!, h.clock.now() + 1000, id),
            };

            await expect(end(driver.using(trx), job, settlement)).rejects.toThrow(/refused/);
            // The app catches the refusal and goes on: its transaction still runs statements, and commits.
            const { rows } = await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(trx);

            expect(Number(rows[0]!.n)).toBe(1);
          });
        expect(await h.raw(id)).toBe(before);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0 });
        expect(await driver.size(`member:${members[0]}`)).toBe(1);
        expect(await countOf(queue, 'job_results')).toBe(0);
        expect(await h.follows()).toEqual([]);
        expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
      } finally {
        await close();
      }
    });

    it.each([
      ['a batch of another format version', async (h: Harness, id: string) => h.markFormat(id, 2)],
      ['a member state it does not know', async (h: Harness, id: string, member: string) => h.markMember(id, member, 'unknown')],
    ] as const)('takes back the claim it ended for %s, and the job stays when the app commits', async (_what, plant) => {
      const { h, queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        const { id, members } = await h.create({ kind: 'flow', total: 2, allowFailures: true });
        const job = await h.claim(members[0]!);

        await plant(h, id, members[0]!);
        const before = await h.raw(id);

        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            await refused(end(driver.using(trx), job, { batch: h.settlement(id, members[0]!, outcome) }));
          });
        expect(await driver.size(`member:${members[0]}`)).toBe(1);
        expect(await h.raw(id)).toBe(before);
        expect(await h.driver.reserve([`member:${members[0]}`])).toBeUndefined();
        expect((await h.reclaim(members[0]!))?.attempts).toBe(2);
      } finally {
        await close();
      }
    });
  });

  it('takes back a cancel and an add through using(trx) when the database refuses a write, and the transaction of the app stays usable', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const driver = queue.driver as DatabaseQueueDriver;
      const { id } = await h.create({ total: 1 });

      await refuseExplode(queue.connections!.get(), kind);
      const before = await h.raw(id);

      await queue
        .connections!.get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          const store = (await driver.using(trx).composition())!;

          await expect(store.add(id, [{ queue: 'late', payload: 'explode', delaySeconds: 0 }])).rejects.toThrow(/refused/);
          expect(await store.cancel(id)).toBe(true);
          await expect(
            store.create(
              [
                {
                  id: crypto.randomUUID(),
                  kind: 'batch',
                  total: 0,
                  allowFailures: false,
                  finally: { queue: 'follow', payload: 'explode' },
                },
              ],
              [],
            ),
          ).rejects.toThrow(/refused/);
        });
      expect(await h.composition.find(id)).toMatchObject({ totalJobs: 1, pendingJobs: 1, cancelledAt: h.clock.now() });
      expect(await h.raw(id)).not.toBe(before);
      expect(await countOf(queue, 'job_batches')).toBe(1);
      expect(await driver.size('late')).toBe(0);
    } finally {
      await close();
    }
  });

  it('refuses a member state "failed" without the job that failed like a state it does not know', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const { id, members } = await h.create({ total: 2, allowFailures: true });

      await h.run(id, members[0]!, 'failed');
      await sql`update job_batch_members set failed_job_id = null where batch_id = ${id} and member = ${members[0]!}`.execute(
        queue.connections!.get(),
      );
      const retry = await h.claimAgain(members[0]!);
      const before = await h.raw(id);

      await refused(h.end(id, members[0]!, 'succeeded', retry), /state this release does not know/);
      expect(await h.raw(id)).toBe(before);
      expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 1 });
    } finally {
      await close();
    }
  });

  it('settles through a plain connection in a transaction of its own: a refused write takes everything back and leaves the connection usable, a good one commits', async () => {
    const { h, queue, close } = await harness(kind);
    const other = databaseConnections(connectionOptions(queue.target as SharedTarget));

    try {
      const driver = queue.driver as DatabaseQueueDriver;
      const plain = driver.using(queue.connections!.get());
      const seen = openDriver(queue.target as SharedTarget, other, { clock: queue.clock }).driver;

      // The first call checks the shapes of `jobs` and the three batch tables. The trigger is created afterwards, so `seen` does not see it.
      await seen.size('shape');
      const { id, members } = await h.create({ total: 1, payload: () => 'explode' });
      const refused = await h.claim(members[0]!);
      const good = await h.create({ total: 1 });
      const accepted = await h.claim(good.members[0]!);

      await refuseExplode(queue.connections!.get(), kind);
      const before = await h.raw(id);

      await expect(plain.ack(refused, undefined, { batch: h.settlement(id, members[0]!, 'succeeded') })).rejects.toThrow(
        /refused/,
      );
      expect(await h.raw(id)).toBe(before);
      expect(await driver.size(`member:${members[0]}`)).toBe(1);
      // The connection is no transaction now, and a transaction of the app starts on it.
      await queue
        .connections!.get()
        .transaction()
        .execute((trx) => sql`select 1`.execute(trx));
      // Another connection sees what a push of this process wrote: nothing is left open.
      await plain.push('visible', '{}', 0);
      expect(await seen.size('visible')).toBe(1);
      // A settlement that needs no refused write commits.
      expect(await plain.ack(accepted, undefined, { batch: h.settlement(good.id, good.members[0]!, 'succeeded') })).toBe(true);
      expect(await seen.size(`member:${good.members[0]}`)).toBe(0);
      expect(await seen.size('follow')).toBe(2);
      expect(await h.composition.find(good.id)).toMatchObject({ pendingJobs: 0 });
    } finally {
      await other.destroy();
      await close();
    }
  });

  it('keeps two units on one transaction of the app apart: the one the database refuses is taken back, the other stays', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const driver = queue.driver as DatabaseQueueDriver;

      await refuseExplode(queue.connections!.get(), kind);
      const refused = crypto.randomUUID();
      const kept = crypto.randomUUID();
      const job = { queue: 'kept', payload: '{}', delaySeconds: 0 };
      let outcomes: PromiseSettledResult<void>[] = [];

      await queue
        .connections!.get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          const first = (await driver.using(trx).composition())!;
          const second = (await driver.using(trx).composition())!;

          outcomes = await Promise.allSettled([
            first.create(
              [{ id: refused, kind: 'batch', total: 0, allowFailures: false, finally: { queue: 'follow', payload: 'explode' } }],
              [{ ...job, queue: 'refused' }],
            ),
            second.create([{ id: kept, kind: 'batch', total: 1, allowFailures: false }], [job]),
          ]);
        });
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
      expect(await h.composition.find(refused)).toBeUndefined();
      expect(await h.composition.find(kept)).toBeDefined();
      expect(await driver.size('refused')).toBe(0);
      expect(await driver.size('kept')).toBe(1);
    } finally {
      await close();
    }
  });

  it.runIf(kind === 'pgsql')(
    'lets exactly one of two workers on two pools fail the same claim, and counts the failure and queues catch once',
    async () => {
      const { h, queue, close } = await harness(kind);
      const secondConnections = databaseConnections(connectionOptions(queue.target as SharedTarget));
      const second = openDriver(queue.target as SharedTarget, secondConnections, { clock: queue.clock });

      try {
        const { id, members } = await h.create({ total: 2 });
        const job = await h.claim(members[0]!);
        const settlement = { batch: h.settlement(id, members[0]!, 'failed') };
        const outcomes = await Promise.all([h.driver.fail(job, settlement), second.driver.fail(job, settlement)]);

        expect(outcomes.filter(Boolean)).toHaveLength(1);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 2, failedJobs: 1, failedJobIds: [members[0]!] });
        expect(await h.follows()).toEqual(['catch']);
      } finally {
        await second.close();
        await secondConnections.destroy();
        await close();
      }
    },
  );

  it('keeps a plain connection out of the transaction path of the existing writes: a refused successor leaves the job claimed', async () => {
    const { queue, close } = await harness(kind);

    try {
      const driver = queue.driver as DatabaseQueueDriver;

      await driver.push('chain', '{}', 0);
      const job = (await driver.reserve(['chain']))!;

      await refuseExplode(queue.connections!.get(), kind);
      await expect(
        driver.using(queue.connections!.get()).ack(job, [{ queue: 'x', payload: 'explode', delaySeconds: 0 }]),
      ).rejects.toThrow(/refused/);
      expect(await driver.size('chain')).toBe(1);
      expect(await driver.size('x')).toBe(0);
    } finally {
      await close();
    }
  });

  it.each([
    [
      'an ack with a successor',
      async (driver: DatabaseQueueDriver, job: ReservedJob) =>
        driver.ack(job, [{ queue: 'next', payload: '{}', delaySeconds: 0 }]),
      'next',
    ],
    ['a push', async (driver: DatabaseQueueDriver) => driver.push('pushed', '{}', 0), 'pushed'],
    [
      'a push of many',
      async (driver: DatabaseQueueDriver) => driver.pushMany([{ queue: 'pushed', payload: '{}', delaySeconds: 0 }]),
      'pushed',
    ],
  ] as const)(
    'keeps %s that resolves on a transaction of the app while a unit of it is taken back',
    async (_what, write, queueName) => {
      const { queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;

        await driver.push('chain', '{}', 0);
        const job = (await driver.reserve(['chain']))!;

        await refuseExplode(queue.connections!.get(), kind);
        let outcomes: PromiseSettledResult<unknown>[] = [];

        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            const store = (await driver.using(trx).composition())!;

            outcomes = await Promise.allSettled([
              store.create(
                [
                  {
                    id: crypto.randomUUID(),
                    kind: 'batch',
                    total: 0,
                    allowFailures: false,
                    finally: { queue: 'follow', payload: 'explode' },
                  },
                ],
                [],
              ),
              write(driver.using(trx), job),
            ]);
          });
        expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
        // What resolved is there after the commit.
        expect(await driver.size(queueName)).toBe(1);
      } finally {
        await close();
      }
    },
  );

  it.each(derivedHandles)(
    'keeps a dispatch through %s that runs while a unit through another handle of the transaction is taken back',
    { timeout: 90_000 },
    async (_name, derive) => {
      const { queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;

        await refuseExplode(queue.connections!.get(), kind);
        let settledWhileOpen: boolean | undefined;
        let outcomes: PromiseSettledResult<unknown>[] = [];
        let kept: unknown;

        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            let release!: () => void;
            const open = new Promise<void>((resolve) => (release = resolve));
            // Read before the unit runs: a statement sent through `trx` beside it is refused.
            const schema = await currentSchema(trx, kind);
            const gate = gatedAtUnitStart(trx, () => open);
            const store = (await driver.using(gate.handle).composition())!;
            const unit = store.create(
              [
                {
                  id: crypto.randomUUID(),
                  kind: 'batch',
                  total: 0,
                  allowFailures: false,
                  finally: { queue: 'follow', payload: 'explode' },
                },
              ],
              [],
            );

            await Promise.race([
              gate.reached,
              unit.then(() => {
                throw new Error('the unit ended before its first statement');
              }),
            ]);
            let settled = false;
            const write = driver.using(derive(trx, schema)).push('kept', '{}', 0);

            void write.then(
              () => (settled = true),
              () => (settled = true),
            );
            await turns(trx, 50);
            settledWhileOpen = settled;
            release();
            outcomes = await Promise.allSettled([unit, write]);
            kept = (await sql<{ n: number | string }>`select count(*) as n from jobs where queue = 'kept'`.execute(trx)).rows[0]!
              .n;
          });
        expect(settledWhileOpen).toBe(false);
        expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
        expect((outcomes[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/refused/) });
        expect(Number(kept)).toBe(1);
        expect(await driver.size('kept')).toBe(1);
        expect(await driver.size('follow')).toBe(0);
      } finally {
        await close();
      }
    },
  );

  it.each(derivedHandles)(
    'creates a valid batch through %s while a unit through another handle of the transaction is taken back, and the transaction of the app commits',
    { timeout: 90_000 },
    async (_name, derive) => {
      const { h, queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;

        await refuseExplode(queue.connections!.get(), kind);
        const kept = crypto.randomUUID();
        let outcomes: PromiseSettledResult<unknown>[] = [];
        let inside: unknown;

        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            let release!: () => void;
            const open = new Promise<void>((resolve) => (release = resolve));
            let unitSettled!: Promise<unknown>;
            const first = gatedAtUnitStart(trx, () => open);
            // Pauses inside the savepoint of the other unit until that unit is over: it then opens its own, or fails.
            const second = gatedAtUnitStart(derive(trx, await currentSchema(trx, kind)), () => unitSettled);
            const unit = (await driver.using(first.handle).composition())!.create(
              [
                {
                  id: crypto.randomUUID(),
                  kind: 'batch',
                  total: 0,
                  allowFailures: false,
                  finally: { queue: 'follow', payload: 'explode' },
                },
              ],
              [],
            );

            unitSettled = unit.then(
              () => {},
              () => {},
            );
            await Promise.race([
              first.reached,
              unit.then(() => {
                throw new Error('the unit ended before its first statement');
              }),
            ]);
            const valid = (await driver.using(second.handle).composition())!.create(
              [{ id: kept, kind: 'batch', total: 1, allowFailures: false }],
              [{ queue: 'kept', payload: '{}', delaySeconds: 0 }],
            );

            await turns(trx, 50);
            release();
            outcomes = await Promise.allSettled([unit, valid]);
            inside = (await sql<{ n: number | string }>`select count(*) as n from job_batches where id = ${kept}`.execute(trx))
              .rows[0]!.n;
          });
        expect(outcomes[0]).toMatchObject({ status: 'rejected' });
        expect(outcomes[1], String((outcomes[1] as PromiseRejectedResult).reason)).toMatchObject({ status: 'fulfilled' });
        expect(Number(inside)).toBe(1);
        expect(await h.composition.find(kept)).toBeDefined();
        expect(await driver.size('kept')).toBe(1);
      } finally {
        await close();
      }
    },
  );

  describe('inside connections.transaction(), with and without using()', () => {
    /** A driver as the app builds it for the connection (the same builder), joining the transaction of the call chain; `db` replaces its handle. */
    const ambient = async (queue: Under, db?: Connection<any>) => {
      const internal = await import('@marmeon/database/internal');

      return new DatabaseQueueDriver(
        {
          ...databaseQueueConnection(queue.connections!, 'default', kind, internal),
          // MySQL: the shape check refuses the trigger of the test; `queue.driver` was checked before it was made.
          keysChecked: async () => 'PRIMARY',
          compositionChecked: async () => {},
          ...(db ? { db } : {}),
        },
        { retryAfterSeconds: RETRY_AFTER_SECONDS, clock: queue.clock },
      );
    };

    it('keys the writes of a queue on a named connection by the transaction of that connection', async () => {
      const { queue, close } = await harness(kind);
      const options = { ...connectionOptions(queue.target as SharedTarget), managed: false } as const;
      const named = new Connections({ connections: { default: options, jobs: options }, root: '/', logger: silent });

      try {
        const internal = await import('@marmeon/database/internal');
        const key = databaseQueueConnection(named, 'jobs', kind, internal).transactionKey!;

        expect(key()).toBeUndefined();
        await named.transaction(async () => {
          expect(key()).toBeUndefined();
        });
        await named.transaction(
          async (trx) => {
            expect(key()).toBe(await internal.transactionConnectionKey(trx));
          },
          { connection: 'jobs' },
        );
      } finally {
        await named.destroy();
        await close();
      }
    });

    const refusedBatch = (driver: DatabaseQueueDriver) =>
      driver.composition().then((store) =>
        store!.create(
          [
            {
              id: crypto.randomUUID(),
              kind: 'batch',
              total: 0,
              allowFailures: false,
              finally: { queue: 'follow', payload: 'explode' },
            },
          ],
          [],
        ),
      );
    const validBatch = (driver: DatabaseQueueDriver, id: string) =>
      driver
        .composition()
        .then((store) =>
          store!.create(
            [{ id, kind: 'batch', total: 1, allowFailures: false }],
            [{ queue: 'kept', payload: '{}', delaySeconds: 0 }],
          ),
        );
    const validFlow = (driver: DatabaseQueueDriver, id: string) =>
      driver.composition().then((store) =>
        store!.create(
          [
            {
              id,
              kind: 'flow',
              total: 1,
              allowFailures: false,
              members: [{ id: crypto.randomUUID(), job: 'test.child' }],
              parent: { queue: 'follow', payload: '{}' },
            },
          ],
          [{ queue: 'kept', payload: '{}', delaySeconds: 0 }],
        ),
      );
    const atBatchCheck = (text: string) => text.startsWith('select id from job_batches');

    type Side = 'using' | 'ambient';
    const unitOf = async (side: Side, queue: Under, trx: Connection<any>, wait: () => Promise<unknown>) => {
      if (side === 'using') {
        const gate = gatedAtUnitStart(trx, wait);

        return { gate, driver: (queue.driver as DatabaseQueueDriver).using(gate.handle) };
      }

      const gate = gatedAtStatement(queue.connections!.get(), atBatchCheck, wait);

      return { gate, driver: await ambient(queue, gate.handle) };
    };
    const writerOf = async (side: Side, queue: Under, trx: Connection<any>) =>
      side === 'using' ? (queue.driver as DatabaseQueueDriver).using(trx) : ambient(queue);

    it.each([
      ['keeps a dispatch without using() that runs while a batch through using(trx) is taken back', 'using', 'ambient'],
      ['keeps a dispatch through using(trx) that runs while a batch without using() is taken back', 'ambient', 'using'],
      ['keeps a dispatch without using() that runs while a batch without using() is taken back', 'ambient', 'ambient'],
    ] as const)('%s', { timeout: 90_000 }, async (_name, unitSide, writeSide) => {
      const { queue, close } = await harness(kind);

      try {
        await refuseExplode(queue.connections!.get(), kind);
        let settledWhileOpen: boolean | undefined;
        let outcomes: PromiseSettledResult<unknown>[] = [];
        let kept: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          let release!: () => void;
          const open = new Promise<void>((resolve) => (release = resolve));
          const { gate, driver } = await unitOf(unitSide, queue, trx, () => open);
          const unit = refusedBatch(driver);

          await Promise.race([
            gate.reached,
            unit.then(() => {
              throw new Error('the unit ended before its first statement');
            }),
          ]);
          let settled = false;
          const write = (await writerOf(writeSide, queue, trx)).push('kept', '{}', 0);

          void write.then(
            () => (settled = true),
            () => (settled = true),
          );
          await turns(trx, 50);
          settledWhileOpen = settled;
          release();
          outcomes = await Promise.allSettled([unit, write]);
          kept = (await sql<{ n: number | string }>`select count(*) as n from jobs where queue = 'kept'`.execute(trx)).rows[0]!.n;
        });
        expect(settledWhileOpen).toBe(false);
        expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
        expect((outcomes[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/refused/) });
        expect(Number(kept)).toBe(1);
        expect(await queue.driver.size('kept')).toBe(1);
        expect(await queue.driver.size('follow')).toBe(0);
      } finally {
        await close();
      }
    });

    const gate = () => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => (open = resolve));

      return { promise, open };
    };
    /**
     * `trx` as a handle whose connection no Marmeon driver owns, as the transaction of a Kysely of the app's own is: its statements still go through `trx`, but
     * the connection it hands out is a plain object the driver does not know.
     */
    const foreignOf = (trx: Connection<any> | Transaction<any>): Connection<any> => {
      const real = trx as unknown as { getExecutor(): object };
      const executor = real.getExecutor();
      // One plain wrapper per held connection: the connection key of a wrapper must be the same on every call.
      const plains = new WeakMap<object, object>();
      const plain = (held: { executeQuery: (...args: unknown[]) => unknown; streamQuery: (...args: unknown[]) => unknown }) => {
        let wrapper = plains.get(held);

        if (!wrapper) {
          wrapper = {
            executeQuery: (...args: unknown[]) => held.executeQuery(...args),
            streamQuery: (...args: unknown[]) => held.streamQuery(...args),
          };
          plains.set(held, wrapper);
        }

        return wrapper;
      };
      const seen = new Proxy(executor, {
        get(target, property) {
          if (property === 'provideConnection')
            return (consume: (held: object) => unknown, ...rest: unknown[]) =>
              (target as { provideConnection: (...args: unknown[]) => unknown }).provideConnection(
                (held: never) => consume(plain(held)),
                ...rest,
              );
          const value = Reflect.get(target, property, target);

          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      return new Proxy(trx, {
        get(target, property) {
          if (property === 'getExecutor') return () => seen;
          const value = Reflect.get(target, property, target);

          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const insertMarker = (trx: Connection<any>, name: string) =>
      sql`insert into jobs (queue, payload, attempts, available_at, created_at) values (${name}, '{}', 0, 0, 0)`.execute(trx);
    const rowsOf = async (queue: Under, text: ReturnType<typeof sql>) =>
      Number((await (text as ReturnType<typeof sql<{ n: number | string }>>).execute(queue.connections!.get())).rows[0]!.n);
    const batchRows = (queue: Under, id: string) => rowsOf(queue, sql`select count(*) as n from job_batches where id = ${id}`);
    const markerRows = (queue: Under, name: string) => rowsOf(queue, sql`select count(*) as n from jobs where queue = ${name}`);
    /** A batch through `using(trx)`, held after its batch row is written; `refused` rejects once the row is there, so that a `Promise.all` fails with the batch still running. */
    const heldBatch = (
      queue: Under,
      trx: Connection<any>,
      id: string,
      open: Promise<void>,
      shape: 'batch' | 'flow' = 'batch',
    ) => {
      const gate = gatedAtStatement(
        trx,
        (text) => text.startsWith('insert into job_batches'),
        () => open,
      );
      const valid = (shape === 'flow' ? validFlow : validBatch)((queue.driver as DatabaseQueueDriver).using(gate.handle), id);
      const refused = gate.reached.then(() => {
        throw new Error('refused');
      });

      return { valid, refused, gate };
    };
    const D24 = /^\[marmeon:D24\]/;
    const BATCH_OR_FLOW = 'a batch or flow of queue.using(trx)';
    const BESIDE_UNIT =
      'A transaction was opened on this connection while a write through the transaction was running in a savepoint of its own (a batch or flow of queue.using(trx)';
    const BESIDE_TRANSACTION = 'was started while a nested transaction() opened elsewhere in the callback was still running';
    const BESIDE_DB_TRANSACTION =
      'was started while a db.transaction() or db.startTransaction() opened elsewhere in the callback was still running';
    /** The transaction after the refusal: it is usable, and a batch through `using(trx)` is written and found. */
    const followedBy = async (queue: Under) => {
      const id = crypto.randomUUID();

      await queue.connections!.transaction(async (trx: Transaction<any>) => {
        await validBatch((queue.driver as DatabaseQueueDriver).using(trx), id);
      });
      expect(await batchRows(queue, id)).toBe(1);
    };

    it.each([
      [
        'connections.transaction()',
        (queue: Under, work: (trx: Transaction<any>) => Promise<void>) => queue.connections!.transaction(work),
        'batch',
      ],
      [
        "Kysely's db.transaction()",
        (queue: Under, work: (trx: Transaction<any>) => Promise<void>) => queue.connections!.get().transaction().execute(work),
        'batch',
      ],
      [
        'connections.transaction(), a flow',
        (queue: Under, work: (trx: Transaction<any>) => Promise<void>) => queue.connections!.transaction(work),
        'flow',
      ],
    ] as const)(
      'rolls the transaction back and keeps no batch when its callback returns while a batch through using(trx) is still being written (%s)',
      { timeout: 90_000 },
      async (_name, begin, shape) => {
        const { queue, close } = await harness(kind);

        try {
          const kept = crypto.randomUUID();
          let release!: () => void;
          const open = new Promise<void>((resolve) => (release = resolve));
          let valid!: Promise<void>;
          const outcome = await begin(queue, async (trx) => {
            const held = heldBatch(queue, trx, kept, open, shape);

            valid = held.valid;
            try {
              await Promise.all([held.valid, held.refused]);
            } catch {
              // The batch failed early and the callback goes on: the batch is still being written.
            }
          }).then(
            () => 'committed',
            (error: unknown) => error,
          );

          release();
          const unit = await valid.then(
            () => 'fulfilled',
            (error: unknown) => error,
          );

          expect(outcome).toBeInstanceOf(TransactionError);
          expect((outcome as Error).message).toMatch(D24);
          expect((outcome as Error).message).toContain(BATCH_OR_FLOW);
          expect(unit).toBeInstanceOf(Error);
          expect(await batchRows(queue, kept)).toBe(0);
          expect(await queue.driver.size('kept')).toBe(0);
          await followedBy(queue);
        } finally {
          await close();
        }
      },
    );

    it.each(['connections.transaction()', "Kysely's db.transaction()"] as const)(
      'a %s whose callback returns after n microticks with a batch through using(trx) still being written keeps the whole batch or none of it, whatever n is',
      { timeout: 300_000 },
      async (name) => {
        const { queue, close } = await harness(kind);

        try {
          let refused = 0;

          for (let ticks = 0; ticks <= 440; ticks += ticks < 400 ? 4 : 1) {
            const id = crypto.randomUUID();
            let unit!: Promise<unknown>;
            const body = async (trx: Transaction<any>) => {
              unit = validBatch((queue.driver as DatabaseQueueDriver).using(trx), id).then(
                () => 'fulfilled',
                (error: unknown) => error,
              );
              // The first steps are microticks, the later ones macrotasks: the statements of a server take a few of those.
              for (let tick = 0; tick < ticks; tick++)
                await (tick < 400 ? Promise.resolve() : new Promise((resolve) => setImmediate(resolve)));
            };
            const outcome = await (
              name === 'connections.transaction()'
                ? queue.connections!.transaction(body)
                : queue.connections!.get().transaction().execute(body)
            ).then(
              () => 'committed',
              (error: unknown) => error,
            );

            await unit;
            await new Promise((resolve) => setTimeout(resolve, 5));
            const batches = await batchRows(queue, id);
            const kept = await queue.driver.size('kept');

            if (outcome instanceof TransactionError) refused++;
            expect({ batches, kept }, `n=${ticks}`).toSatisfy(
              (found: { batches: number; kept: number }) =>
                found.batches === found.kept && (found.batches === 0 || outcome === 'committed'),
            );
            await sql`delete from jobs`.execute(queue.connections!.get());
            await sql`delete from job_batches`.execute(queue.connections!.get());
          }

          expect(refused).toBeGreaterThan(0);
          await followedBy(queue);
        } finally {
          await close();
        }
      },
    );

    it('rolls back only its savepoint when a nested connections.transaction() returns while a batch through using(trx) of it is still being written; the outer transaction commits its own row', async () => {
      const { queue, close } = await harness(kind);

      try {
        const kept = crypto.randomUUID();
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let valid!: Promise<void>;
        let nested: unknown;

        await queue.connections!.transaction(async (outer: Transaction<any>) => {
          await insertMarker(outer, 'outer');
          nested = await queue
            .connections!.transaction(async (trxN: Transaction<any>) => {
              const held = heldBatch(queue, trxN, kept, open);

              valid = held.valid;
              try {
                await Promise.all([held.valid, held.refused]);
              } catch {
                // The batch failed early and the callback goes on: the batch is still being written.
              }
            })
            .then(
              () => 'committed',
              (error: unknown) => error,
            );
        });
        release();
        const unit = await valid.then(
          () => 'fulfilled',
          (error: unknown) => error,
        );

        expect(nested).toBeInstanceOf(TransactionError);
        expect((nested as Error).message).toMatch(D24);
        expect((nested as Error).message).toContain(BATCH_OR_FLOW);
        expect(unit).toBeInstanceOf(Error);
        expect(await markerRows(queue, 'outer')).toBe(1);
        expect(await batchRows(queue, kept)).toBe(0);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it('refuses a nested transaction() started beside a batch through using(trx) while it is written, and the batch resolves with its jobs', async () => {
      const { queue, close } = await harness(kind);

      try {
        const kept = crypto.randomUUID();
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let nestedRan = false;
        let nested: unknown;
        let batch: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          const held = heldBatch(queue, trx, kept, open);

          held.refused.catch(() => {});
          await held.gate.reached;
          nested = await queue
            .connections!.transaction(async (inner: Transaction<any>) => {
              nestedRan = true;
              await insertMarker(inner, 'nested');
            })
            .then(
              () => 'committed',
              (error: unknown) => error,
            );
          release();
          batch = await held.valid.then(
            () => 'fulfilled',
            (error: unknown) => error,
          );
        });

        expect(nested).toBeInstanceOf(TransactionError);
        expect((nested as Error).message).toContain(BESIDE_UNIT);
        expect(nestedRan).toBe(false);
        expect(batch).toBe('fulfilled');
        expect(await batchRows(queue, kept)).toBe(1);
        expect(await queue.driver.size('kept')).toBe(1);
        expect(await markerRows(queue, 'nested')).toBe(0);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it('cannot lose the jobs of a batch through using(trx) to a nested transaction() that fails beside it', async () => {
      const { queue, close } = await harness(kind);

      try {
        const kept = crypto.randomUUID();
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let nested: unknown;
        let batch: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          const held = heldBatch(queue, trx, kept, open);

          held.refused.catch(() => {});
          await held.gate.reached;
          const failing = queue
            .connections!.transaction(async (inner: Transaction<any>) => {
              await insertMarker(inner, 'nested');
              throw new Error('nested fails');
            })
            .then(
              () => 'committed',
              (error: unknown) => error,
            );

          release();
          nested = await failing;
          batch = await held.valid.then(
            () => 'fulfilled',
            (error: unknown) => error,
          );
        });

        expect(nested).toBeInstanceOf(TransactionError);
        expect((nested as Error).message).toContain(BESIDE_UNIT);
        expect(batch).toBe('fulfilled');
        // Both halves are there, or neither: the batch row and its job.
        expect(await batchRows(queue, kept)).toBe(1);
        expect(await queue.driver.size('kept')).toBe(1);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it('refuses a batch through using(trx) that is started beside a running nested transaction(), and the nested one finishes as written', async () => {
      const { queue, close } = await harness(kind);

      try {
        const kept = crypto.randomUUID();
        const written = gate();
        const refused = gate();
        let batch: unknown;
        let nested: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          const running = queue
            .connections!.transaction(async (inner: Transaction<any>) => {
              await insertMarker(inner, 'nested');
              written.open();
              await refused.promise;
            })
            .then(
              () => 'committed',
              (error: unknown) => error,
            );

          await written.promise;
          batch = await validBatch((queue.driver as DatabaseQueueDriver).using(trx), kept).then(
            () => 'fulfilled',
            (error: unknown) => error,
          );
          refused.open();
          nested = await running;
        });

        expect(batch).toBeInstanceOf(TransactionError);
        expect((batch as Error).message).toContain(BESIDE_TRANSACTION);
        expect(nested).toBe('committed');
        expect(await batchRows(queue, kept)).toBe(0);
        expect(await queue.driver.size('kept')).toBe(0);
        expect(await markerRows(queue, 'nested')).toBe(1);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it.each(['batch', 'flow'] as const)(
      'refuses a %s through using(trx) that is started beside a running db.transaction(), whose rollback would have taken its jobs along',
      async (shape) => {
        const { queue, close } = await harness(kind);

        try {
          const kept = crypto.randomUUID();
          const written = gate();
          const refused = gate();
          let batch: unknown;
          let running: unknown;

          await queue.connections!.transaction(async (trx: Transaction<any>) => {
            const own = queue
              .connections!.get()
              .transaction()
              .execute(async (inner: Transaction<any>) => {
                await insertMarker(inner, 'db-transaction');
                written.open();
                await refused.promise;
                throw new Error('db.transaction() fails');
              })
              .then(
                () => 'committed',
                (error: unknown) => error,
              );

            await written.promise;
            batch = await (shape === 'flow' ? validFlow : validBatch)(
              (queue.driver as DatabaseQueueDriver).using(trx),
              kept,
            ).then(
              () => 'fulfilled',
              (error: unknown) => error,
            );
            refused.open();
            running = await own;
          });

          expect(batch).toBeInstanceOf(TransactionError);
          expect((batch as Error).message).toContain(BESIDE_DB_TRANSACTION);
          expect((running as Error).message).toBe('db.transaction() fails');
          expect(await batchRows(queue, kept)).toBe(0);
          expect(await queue.driver.size('kept')).toBe(0);
          expect(await markerRows(queue, 'db-transaction')).toBe(0);
          await followedBy(queue);
        } finally {
          await close();
        }
      },
    );

    it('refuses a batch through using(trx) that is started beside an open db.startTransaction() and not through its trx, and takes one through it', async () => {
      const { queue, close } = await harness(kind);

      try {
        const beside = crypto.randomUUID();
        const through = crypto.randomUUID();
        let refused: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          const started = await queue.connections!.get().startTransaction().execute();

          refused = await validBatch((queue.driver as DatabaseQueueDriver).using(trx), beside).then(
            () => 'fulfilled',
            (error: unknown) => error,
          );
          await validBatch((queue.driver as DatabaseQueueDriver).using(started as never), through);
          await started.commit().execute();
        });

        expect(refused).toBeInstanceOf(TransactionError);
        expect((refused as Error).message).toContain(BESIDE_DB_TRANSACTION);
        expect(await batchRows(queue, beside)).toBe(0);
        expect(await batchRows(queue, through)).toBe(1);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it('stores a batch through using(trx) that is started inside the callback of a running db.transaction(), once it and the transaction around it commit', async () => {
      const { queue, close } = await harness(kind);

      try {
        const kept = crypto.randomUUID();

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          await queue
            .connections!.get()
            .transaction()
            .execute(async (inner: Transaction<any>) => {
              await insertMarker(inner, 'db-transaction');
              await validBatch((queue.driver as DatabaseQueueDriver).using(trx), kept);
            });
        });

        expect(await batchRows(queue, kept)).toBe(1);
        expect(await queue.driver.size('kept')).toBe(1);
        expect(await markerRows(queue, 'db-transaction')).toBe(1);
        await followedBy(queue);
      } finally {
        await close();
      }
    });

    it("writes a batch through a transaction of no Marmeon driver in a savepoint of the queue's own, and a refused batch takes back only its own rows", async () => {
      const { queue, close } = await harness(kind);

      try {
        await refuseExplode(queue.connections!.get(), kind);
        const kept = crypto.randomUUID();
        const statements: string[] = [];
        let refusedOutcome: unknown;

        await queue
          .connections!.get()
          .transaction()
          .execute(async (own) => {
            const watched = own.withPlugin({
              transformQuery({ node }) {
                const raw = node as unknown as { kind: string; sqlFragments?: string[] };

                if (raw.kind === 'RawNode') statements.push((raw.sqlFragments ?? []).join('').trimStart());

                return node;
              },
              transformResult: async ({ result }) => result,
            });
            const foreign = foreignOf(watched);
            const driver = (queue.driver as DatabaseQueueDriver).using(foreign);

            refusedOutcome = await refusedBatch(driver).then(
              () => 'fulfilled',
              (error: unknown) => error,
            );
            await validBatch(driver, kept);
          });

        expect(refusedOutcome).toMatchObject({ message: expect.stringMatching(/refused/) });
        expect(statements.filter((text) => text.startsWith('savepoint ')).length).toBe(2);
        expect(statements.filter((text) => text.startsWith('rollback to savepoint ')).length).toBe(1);
        expect(statements.join('\n')).not.toContain('marmeon_savepoint');
        expect(await batchRows(queue, kept)).toBe(1);
        expect(await queue.driver.size('kept')).toBe(1);
        expect(await queue.driver.size('follow')).toBe(0);
      } finally {
        await close();
      }
    });

    const seeded = (uuid: string): FailedJob => ({
      uuid,
      connection: 'default',
      queue: 'q',
      job: 'J',
      payload: '{}',
      exception: 'boom',
      failedAt: 1,
    });
    const storeWrites = [
      ['records a failed job', (store, row, fresh) => store.record(seeded(fresh)), 'record'],
      ['forgets a failed job', (store, row) => store.forget(row.uuid), 'forget'],
      ['forgets a failed job that is unchanged', (store, row) => store.forgetIfUnchanged(row), 'forgetIfUnchanged'],
      ['flushes the failed jobs', (store) => store.flush(), 'flush'],
      ['prunes the failed jobs', (store) => store.prune(Date.now() + 60_000), 'prune'],
    ] as const satisfies readonly (readonly [
      string,
      (store: DatabaseFailedJobStore, row: FailedJob, fresh: string) => Promise<unknown>,
      string,
    ])[];

    describe.each(['using', 'ambient'] as const)('a batch %s is taken back', (unitSide) => {
      it.each(storeWrites)(
        `keeps the write of the failed-job store that %s without using() while a batch ${unitSide === 'using' ? 'through using(trx)' : 'without using()'} is taken back`,
        { timeout: 90_000 },
        async (_name, write, which) => {
          const { queue, close } = await harness(kind);

          try {
            const internal = await import('@marmeon/database/internal');
            const store = new DatabaseFailedJobStore(databaseQueueConnection(queue.connections!, 'default', kind, internal));
            const row = seeded(crypto.randomUUID());
            const fresh = crypto.randomUUID();

            // Seeds the row the writes below act on.
            await store.record(row);
            await refuseExplode(queue.connections!.get(), kind);
            let settledWhileOpen: boolean | undefined;
            let outcomes: PromiseSettledResult<unknown>[] = [];

            await queue.connections!.transaction(async (trx: Transaction<any>) => {
              let release!: () => void;
              const open = new Promise<void>((resolve) => (release = resolve));
              const { gate, driver } = await unitOf(unitSide, queue, trx, () => open);
              const unit = refusedBatch(driver);

              await Promise.race([
                gate.reached,
                unit.then(() => {
                  throw new Error('the unit ended before its first statement');
                }),
              ]);
              let settled = false;
              const started = write(store, row, fresh);

              void started.then(
                () => (settled = true),
                () => (settled = true),
              );
              await turns(trx, 50);
              settledWhileOpen = settled;
              release();
              outcomes = await Promise.allSettled([unit, started]);
            });
            expect(settledWhileOpen).toBe(false);
            expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
            expect((outcomes[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/refused/) });
            const result = (outcomes[1] as PromiseFulfilledResult<unknown>).value;

            if (which === 'record') expect(await store.find(fresh)).toBeDefined();
            else {
              expect(result).toBe(which === 'flush' || which === 'prune' ? 1 : true);
              expect(await store.find(row.uuid)).toBeUndefined();
            }
          } finally {
            await close();
          }
        },
      );
    });

    it.each([
      [
        'creates a valid batch without using() while a batch through using(trx) is taken back, and the transaction of the app commits',
        'using',
        'ambient',
      ],
      [
        'creates a valid batch through using(trx) while a batch without using() is taken back, and the transaction of the app commits',
        'ambient',
        'using',
      ],
    ] as const)('%s', { timeout: 90_000 }, async (_name, unitSide, validSide) => {
      const { h, queue, close } = await harness(kind);

      try {
        await refuseExplode(queue.connections!.get(), kind);
        const kept = crypto.randomUUID();
        let outcomes: PromiseSettledResult<unknown>[] = [];
        let inside: unknown;

        await queue.connections!.transaction(async (trx: Transaction<any>) => {
          let release!: () => void;
          const open = new Promise<void>((resolve) => (release = resolve));
          let unitSettled!: Promise<unknown>;
          const first = await unitOf(unitSide, queue, trx, () => open);
          // Pauses inside the savepoint of the other unit until that unit is over: it then opens its own, or fails.
          const second = await unitOf(validSide, queue, trx, () => unitSettled);
          const unit = refusedBatch(first.driver);

          unitSettled = unit.then(
            () => {},
            () => {},
          );
          await Promise.race([
            first.gate.reached,
            unit.then(() => {
              throw new Error('the unit ended before its first statement');
            }),
          ]);
          const valid = validBatch(second.driver, kept);

          await turns(trx, 50);
          release();
          outcomes = await Promise.allSettled([unit, valid]);
          inside = (await sql<{ n: number | string }>`select count(*) as n from job_batches where id = ${kept}`.execute(trx))
            .rows[0]!.n;
        });
        expect(outcomes[0]).toMatchObject({ status: 'rejected' });
        expect(outcomes[1], String((outcomes[1] as PromiseRejectedResult).reason)).toMatchObject({ status: 'fulfilled' });
        expect(Number(inside)).toBe(1);
        expect(await h.composition.find(kept)).toBeDefined();
        expect(await queue.driver.size('kept')).toBe(1);
      } finally {
        await close();
      }
    });

    it(
      'runs two batches without using() started together inside a transaction one after the other',
      { timeout: 90_000 },
      async () => {
        const { h, queue, close } = await harness(kind);

        try {
          const ids = [crypto.randomUUID(), crypto.randomUUID()];
          let outcomes: PromiseSettledResult<unknown>[] = [];
          const driver = await ambient(queue);

          await queue.connections!.transaction(async () => {
            outcomes = await Promise.allSettled(ids.map((id) => validBatch(driver, id)));
          });
          expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
          for (const id of ids) expect(await h.composition.find(id)).toBeDefined();
        } finally {
          await close();
        }
      },
    );

    it(
      'runs a dispatch without using() that a plugin starts inside a batch without using() at once',
      { timeout: 90_000 },
      async () => {
        const { h, queue, close } = await harness(kind);

        try {
          const inner = await ambient(queue);
          let outcome: string | undefined;
          let started = false;
          const plugin: Plugin = {
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              if (!started) {
                started = true;
                await inner.push('inner', '{}', 0);
              }

              return result;
            },
          };
          const driver = await ambient(queue, queue.connections!.get().withPlugin(plugin));

          await queue.connections!.transaction(async (trx: Transaction<any>) => {
            const unit = validBatch(driver, crypto.randomUUID());

            outcome = await Promise.race([unit.then(() => 'done'), turns(trx, 200).then(() => 'blocked')]);
          });
          expect(outcome).toBe('done');
          expect(await h.driver.size('inner')).toBe(1);
        } finally {
          await close();
        }
      },
    );

    it(
      'takes back a dispatch without using() that a plugin starts without await inside a batch without using() that the database refuses',
      { timeout: 90_000 },
      async () => {
        const { h, queue, close } = await harness(kind);

        try {
          await refuseExplode(queue.connections!.get(), kind);
          const inner = await ambient(queue);
          let started = false;
          let child: Promise<string> = Promise.resolve('never started');
          const plugin: Plugin = {
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              if (!started) {
                started = true;
                child = inner.push('inner', '{}', 0).then(
                  () => 'ran',
                  () => 'refused',
                );
              }

              return result;
            },
          };
          const driver = await ambient(queue, queue.connections!.get().withPlugin(plugin));
          let outcome: PromiseSettledResult<unknown> | undefined;
          let childOutcome: string | undefined;

          await queue.connections!.transaction(async () => {
            [outcome] = await Promise.allSettled([refusedBatch(driver)]);
            childOutcome = await child;
          });
          expect(outcome?.status).toBe('rejected');
          expect(started).toBe(true);
          // It ran inside the savepoint of the unit, which took it back; a write that waited behind the unit would be refused as a write of a finished savepoint.
          expect(childOutcome).toBe('ran');
          expect(await h.driver.size('inner')).toBe(0);
        } finally {
          await close();
        }
      },
    );

    it(
      'takes back a batch without using() that a plugin starts without await inside a refused batch, while the connection of the batch is still being looked up',
      { timeout: 90_000 },
      async () => {
        const { h, queue, close } = await harness(kind);

        try {
          // Refused by the queue, not by the database: on Postgres a statement after a refused one would be refused too.
          const taken = crypto.randomUUID();

          await validBatch(await ambient(queue), taken);
          const internal = await import('@marmeon/database/internal');
          const connection = {
            ...databaseQueueConnection(queue.connections!, 'default', kind, internal),
            keysChecked: async () => 'PRIMARY',
            compositionChecked: async () => {},
          };
          // The connection is known only some microtasks after the batch starts: by then the unit would have rolled its savepoint back.
          const slow = new DatabaseQueueDriver(
            async () => {
              for (let tick = 0; tick < 500; tick += 1) await Promise.resolve();

              return connection;
            },
            { retryAfterSeconds: RETRY_AFTER_SECONDS, clock: queue.clock },
          );
          const store = (await slow.composition())!;
          const id = crypto.randomUUID();
          let started = false;
          let child: Promise<string> = Promise.resolve('never started');
          const plugin: Plugin = {
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              if (!started) {
                started = true;
                child = store
                  .create(
                    [{ id, kind: 'batch', total: 1, allowFailures: false }],
                    [{ queue: 'inner', payload: '{}', delaySeconds: 0 }],
                  )
                  .then(
                    () => 'ran',
                    () => 'refused',
                  );
              }

              return result;
            },
          };
          const driver = await ambient(queue, queue.connections!.get().withPlugin(plugin));
          let outcome: PromiseSettledResult<unknown> | undefined;
          let childOutcome: string | undefined;

          await queue.connections!.transaction(async () => {
            [outcome] = await Promise.allSettled([validBatch(driver, taken)]);
            childOutcome = await child;
          });
          expect(outcome).toMatchObject({ status: 'rejected', reason: { message: `The batch ${taken} exists already.` } });
          expect(started).toBe(true);
          // It belongs to the unit it started in, which waited for it and took it back.
          expect(childOutcome).toBe('ran');
          expect(await h.composition.find(id)).toBeUndefined();
          expect(await h.driver.size('inner')).toBe(0);
        } finally {
          await close();
        }
      },
    );

    it(
      'does not hold a batch up for a batch that its plugin starts and that is refused before it takes its turn',
      { timeout: 90_000 },
      async () => {
        const { queue, close } = await harness(kind);

        try {
          const store = (await (await ambient(queue)).composition())!;
          const id = crypto.randomUUID();
          let child: Promise<string> = Promise.resolve('never started');
          const handle = atUnitStart(queue.connections!.get(), () => {
            // Twice the same id: refused before its first await on the connection.
            child = store
              .create(
                [
                  { id, kind: 'batch', total: 0, allowFailures: false },
                  { id, kind: 'batch', total: 0, allowFailures: false },
                ],
                [],
              )
              .then(
                () => 'ran',
                (error: Error) => error.message,
              );
          });
          const driver = await ambient(queue, handle);
          let state: string | undefined;

          await queue.connections!.transaction(async (trx: Transaction<any>) => {
            const unit = validBatch(driver, crypto.randomUUID());

            state = await Promise.race([unit.then(() => 'ended'), turns(trx, 200).then(() => 'blocked')]);
          });
          expect(state).toBe('ended');
          expect(await child).toBe(`The batch ${id} exists already.`);
        } finally {
          await close();
        }
      },
    );

    // SQLite has one connection, so a transaction of its own outside the app's is refused there before it starts.
    it.runIf(kind !== 'sqlite')(
      'does not hold a batch up for a batch that its plugin starts outside the transaction, in a transaction of its own',
      { timeout: 90_000 },
      async () => {
        const { queue, close } = await harness(kind);
        let release: (() => void) | undefined;

        try {
          const open = new Promise<void>((resolve) => (release = resolve));
          const gate = gatedAtUnitStart(queue.connections!.get(), () => open);
          const outside = (await (await ambient(queue, gate.handle)).composition())!;
          let child: Promise<void> | undefined;
          const handle = atUnitStart(queue.connections!.get(), () => {
            child = outsideTransaction(() =>
              outside.create([{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }], []),
            );
          });
          const driver = await ambient(queue, handle);
          let state: string | undefined;

          await queue.connections!.transaction(async (trx: Transaction<any>) => {
            const unit = validBatch(driver, crypto.randomUUID());

            state = await Promise.race([unit.then(() => 'ended'), turns(trx, 200).then(() => 'blocked')]);
            // The child started and is held inside its own transaction: without it the unit ends at once and proves nothing.
            await Promise.race([
              gate.reached,
              child!.then(() => {
                throw new Error('the child write ended before its first statement');
              }),
            ]);
            release?.();
            await Promise.all([unit, child]);
          });
          expect(state).toBe('ended');
        } finally {
          release?.();
          await close();
        }
      },
    );

    it.runIf(kind !== 'sqlite')(
      'does not make a dispatch without using() outside a transaction wait for a batch that is open in one',
      { timeout: 90_000 },
      async () => {
        const { queue, close } = await harness(kind);
        const secondConnections = otherConnections(queue);
        let release: (() => void) | undefined;

        try {
          const open = new Promise<void>((resolve) => (release = resolve));
          const reached = Promise.withResolvers<void>();
          let unit!: Promise<void>;
          const transaction = queue.connections!.transaction(async () => {
            const gate = gatedAtStatement(queue.connections!.get(), atBatchCheck, () => open);

            unit = validBatch(await ambient(queue, gate.handle), crypto.randomUUID());
            void gate.reached.then(reached.resolve);
            await unit;
          });

          await reached.promise;
          // The test body is no part of that call chain: its dispatch is an ordinary one.
          const outside = await ambient(queue);
          const answer = await Promise.race([
            outside.push('outside', '{}', 0).then(() => 'done'),
            turns(secondConnections.get(), 200).then(() => 'blocked'),
          ]);

          release?.();
          await transaction;
          expect(answer).toBe('done');
          expect(await queue.driver.size('outside')).toBe(1);
        } finally {
          release?.();
          if (secondConnections !== queue.connections) await secondConnections.destroy();
          await close();
        }
      },
    );
  });

  describe.each(derivedHandles)('a write of the queue that starts inside a running unit, through %s', (_name, derive) => {
    /** The result of `inner` while a unit it started from inside runs: it ran at once, or it is still waiting after 200 statements. */
    const inside = async (
      driver: DatabaseQueueDriver,
      trx: Connection<any>,
      schema: string,
      queueName: string,
      kept: { outcome?: string },
    ) => {
      const write = driver.using(derive(trx, schema)).push(queueName, '{}', 0);

      kept.outcome = await Promise.race([write.then(() => 'ran at once'), turns(trx, 200).then(() => 'waits for the unit')]);
    };

    it.each([
      ['keeps it with the unit that goes through', undefined],
      ['takes it back with the unit that the database refuses', 'explode'],
    ] as const)('runs at once and %s', { timeout: 90_000 }, async (_what, payload) => {
      const { queue, close } = await harness(kind);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        const kept: { outcome?: string } = {};
        let unitOutcome: PromiseSettledResult<unknown> | undefined;

        await refuseExplode(queue.connections!.get(), kind);
        await queue
          .connections!.get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            const schema = await currentSchema(trx, kind);
            const handle = atUnitStart(trx, () => inside(driver, trx, schema, 'inner', kept));
            const store = (await driver.using(handle).composition())!;

            [unitOutcome] = await Promise.allSettled([
              store.create(
                [
                  {
                    id: crypto.randomUUID(),
                    kind: 'batch',
                    total: 0,
                    allowFailures: false,
                    ...(payload === undefined ? {} : { finally: { queue: 'follow', payload } }),
                  },
                ],
                [],
              ),
            ]);
          });
        expect(kept.outcome).toBe('ran at once');
        expect(unitOutcome).toMatchObject({ status: payload === undefined ? 'fulfilled' : 'rejected' });
        expect(await driver.size('inner')).toBe(payload === undefined ? 1 : 0);
      } finally {
        await close();
      }
    });

    it.each([
      ['goes through', undefined],
      ['is refused', 'explode'],
    ] as const)(
      'ends a batch that a plugin starts without waiting for it inside the unit, before the savepoint of the unit that %s',
      { timeout: 90_000 },
      async (_what, payload) => {
        const { h, queue, close } = await harness(kind);

        try {
          const driver = queue.driver as DatabaseQueueDriver;
          const outer = crypto.randomUUID();
          const inner = crypto.randomUUID();
          let outcomes: PromiseSettledResult<unknown>[] = [];
          let rows: unknown;

          await refuseExplode(queue.connections!.get(), kind);
          await queue
            .connections!.get()
            .transaction()
            .execute(async (trx: Transaction<any>) => {
              const schema = await currentSchema(trx, kind);
              const childStore = (await driver.using(derive(trx, schema)).composition())!;
              let child: Promise<void> | undefined;
              // The plugin starts the batch and does not wait for it.
              const handle = atUnitStart(trx, () => {
                child = childStore.create(
                  [{ id: inner, kind: 'batch', total: 1, allowFailures: false }],
                  [{ queue: 'child', payload: '{}', delaySeconds: 0 }],
                );
                // Looked at when the unit is over.
                child.catch(() => {});
              });
              const store = (await driver.using(handle).composition())!;

              outcomes = await Promise.allSettled([
                store.create(
                  [
                    {
                      id: outer,
                      kind: 'batch',
                      total: 0,
                      allowFailures: false,
                      ...(payload === undefined ? {} : { finally: { queue: 'follow', payload } }),
                    },
                  ],
                  [],
                ),
              ]);
              outcomes.push(...(await Promise.allSettled([child])));
              // The transaction of the app is still usable.
              rows = (await sql<{ n: number | string }>`select count(*) as n from job_batches`.execute(trx)).rows[0]!.n;
            });
          expect(outcomes[0], String((outcomes[0] as PromiseRejectedResult).reason)).toMatchObject({
            status: payload === undefined ? 'fulfilled' : 'rejected',
          });
          // Postgres aborts the savepoint of the refused unit for the batch inside it too, so the batch fails there.
          if (payload === undefined || kind !== 'pgsql')
            expect(outcomes[1], String((outcomes[1] as PromiseRejectedResult).reason)).toMatchObject({ status: 'fulfilled' });
          expect(Number(rows)).toBe(payload === undefined ? 2 : 0);
          expect((await h.composition.find(inner)) !== undefined).toBe(payload === undefined);
          expect(await driver.size('child')).toBe(payload === undefined ? 1 : 0);
        } finally {
          await close();
        }
      },
    );

    it(
      'puts a write that starts in the context of a unit but runs after the unit ended in line again',
      { timeout: 90_000 },
      async () => {
        const { queue, close } = await harness(kind);

        try {
          const driver = queue.driver as DatabaseQueueDriver;
          let late: Promise<string> | undefined;
          let settledWhileOpen: boolean | undefined;

          await queue
            .connections!.get()
            .transaction()
            .execute(async (trx: Transaction<any>) => {
              const schema = await currentSchema(trx, kind);
              let go!: () => void;
              const mayStart = new Promise<void>((resolve) => (go = resolve));
              let release!: () => void;
              const open = new Promise<void>((resolve) => (release = resolve));
              let settled = false;
              // The timer is made inside the first unit: it carries that unit's context, and fires after that unit has ended.
              const handle = atUnitStart(trx, () => {
                setTimeout(() => {
                  void mayStart.then(() => {
                    late = driver.using(derive(trx, schema)).push('late', '{}', 0);
                    void late.then(
                      () => (settled = true),
                      () => (settled = true),
                    );
                  });
                }, 0);
              });

              await (await driver.using(handle).composition())!.create(
                [{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }],
                [],
              );
              // Timers of the same length fire in the order they were made: the one of the first unit is due before this one.
              await new Promise((resolve) => setTimeout(resolve, 0));
              // A second unit holds the connection open; the late write has to wait for it.
              const second = gatedAtUnitStart(trx, () => open);
              const unit = (await driver.using(second.handle).composition())!.create(
                [{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }],
                [],
              );

              await Promise.race([
                second.reached,
                unit.then(() => {
                  throw new Error('the unit ended before its first statement');
                }),
              ]);
              go();
              await turns(trx, 50);
              settledWhileOpen = settled;
              release();
              await Promise.all([unit, late]);
            });
          expect(settledWhileOpen).toBe(false);
          expect(await driver.size('late')).toBe(1);
        } finally {
          await close();
        }
      },
    );
  });

  it(
    'does not make the next transaction on the same connection wait for a write that never ended in the one before',
    { timeout: 90_000 },
    async () => {
      const { queue, close } = await harness(kind);
      // A pool of one connection: the next transaction is on the same one. SQLite has one connection anyway.
      const pool = kind === 'sqlite' ? undefined : databaseConnections(connectionOptions(queue.target as SharedTarget, 1));
      const own = pool === undefined ? undefined : openDriver(queue.target as SharedTarget, pool, { clock: queue.clock });
      const connections = pool ?? queue.connections!;
      let release!: () => void;
      const open = new Promise<void>((resolve) => (release = resolve));
      let unit: Promise<unknown> | undefined;

      try {
        const driver = (own?.driver ?? queue.driver) as DatabaseQueueDriver;
        let state: string | undefined;

        // The transaction ends while the unit still runs in its level: it rolls back and throws D24.
        const ended = connections
          .get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            const gate = gatedAtUnitStart(trx, () => open);

            // Stops after its first statement, and the transaction ends without it.
            unit = (await driver.using(gate.handle).composition())!
              .create([{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }], [])
              .catch(() => {});
            await Promise.race([
              gate.reached,
              unit.then(() => {
                throw new Error('the unit ended before its first statement');
              }),
            ]);
          });

        await expect(ended).rejects.toBeInstanceOf(TransactionError);
        await expect(ended).rejects.toThrow(/^\[marmeon:D24\].*a batch or flow of queue\.using\(trx\)/);
        await connections
          .get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            state = await Promise.race([
              driver
                .using(trx)
                .push('next', '{}', 0)
                .then(() => 'ran'),
              turns(trx, 300).then(() => 'still waiting after 300 statements'),
            ]);
          });
        expect(state).toBe('ran');
      } finally {
        release();
        await unit;
        await own?.close();
        await pool?.destroy();
        await close();
      }
    },
  );

  it('keeps what a plugin starts beside a batch that is refused, in the order it was started', { timeout: 90_000 }, async () => {
    const { queue, close } = await harness(kind);

    try {
      const driver = queue.driver as DatabaseQueueDriver;
      let outcomes: PromiseSettledResult<unknown>[] = [];

      await refuseExplode(queue.connections!.get(), kind);
      await queue
        .connections!.get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          const store = (await driver.using(trx).composition())!;
          const pusher = driver.using(trx);
          let refused: Promise<void> | undefined;
          let sibling: Promise<string> | undefined;
          // The plugin of an outer push starts a batch that is refused, and a push beside it, and waits for neither.
          const handle = atFirstStatement(trx, () => {
            refused = store.create(
              [
                {
                  id: crypto.randomUUID(),
                  kind: 'batch',
                  total: 0,
                  allowFailures: false,
                  finally: { queue: 'follow', payload: 'explode' },
                },
              ],
              [],
            );
            sibling = pusher.push('sibling', '{}', 0);
            refused.catch(() => {});
          });

          await driver.using(handle).push('outer', '{}', 0);
          outcomes = await Promise.allSettled([refused, sibling]);
        });
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
      expect(await driver.size('sibling')).toBe(1);
      expect(await driver.size('outer')).toBe(1);
    } finally {
      await close();
    }
  });

  it.runIf(kind !== 'sqlite')(
    'does not hold a unit up for a write that its plugin starts on a transaction of another connection, once that connection is known',
    { timeout: 90_000 },
    async () => {
      const { queue, close } = await harness(kind);
      const otherPool = otherConnections(queue);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let state: string | undefined;

        await queue
          .connections!.get()
          .transaction()
          .execute(async (first: Transaction<any>) => {
            await otherPool
              .get()
              .transaction()
              .execute(async (other: Transaction<any>) => {
                await sql`select 1`.execute(first);
                await sql`select 1`.execute(other);
                // The write of the plugin is a unit on the other transaction, and stops inside its savepoint.
                const gate = gatedAtUnitStart(other, () => open);
                const childStore = (await driver.using(gate.handle).composition())!;
                let child: Promise<void> | undefined;
                const handle = atUnitStart(first, () => {
                  child = childStore.create([{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }], []);
                });
                const unit = (await driver.using(handle).composition())!.create(
                  [{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }],
                  [],
                );

                state = await Promise.race([
                  unit.then(() => 'ended'),
                  turns(first, 200).then(() => 'waits for the write on the other transaction'),
                ]);
                // The write of the plugin started and is held inside its savepoint: without it the unit ends at once and proves nothing.
                await Promise.race([
                  gate.reached,
                  child!.then(() => {
                    throw new Error('the child write ended before its first statement');
                  }),
                ]);
                release();
                await Promise.all([unit, child]);
              });
          });
        expect(state).toBe('ended');
      } finally {
        await otherPool.destroy();
        await close();
      }
    },
  );

  it.runIf(kind !== 'sqlite')(
    'does not hold a unit up for a batch without using() that its plugin starts in the transaction of another connection, once that connection is known',
    { timeout: 90_000 },
    async () => {
      const { queue, close } = await harness(kind);
      const otherPool = otherConnections(queue);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        const internal = await import('@marmeon/database/internal');
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let state: string | undefined;

        await otherPool.transaction(async () => {
          await queue
            .connections!.get()
            .transaction()
            .execute(async (first: Transaction<any>) => {
              await sql`select 1`.execute(first);
              // The batch of the plugin joins the transaction of the other connection, and stops inside its savepoint.
              const gate = gatedAtUnitStart(otherPool.get(), () => open);
              const childStore = (await new DatabaseQueueDriver(
                {
                  ...databaseQueueConnection(otherPool, 'default', kind, internal),
                  keysChecked: async () => 'PRIMARY',
                  compositionChecked: async () => {},
                  db: gate.handle,
                },
                { retryAfterSeconds: RETRY_AFTER_SECONDS, clock: queue.clock },
              ).composition())!;
              let child: Promise<void> | undefined;
              const handle = atUnitStart(first, () => {
                child = childStore.create([{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }], []);
              });
              const unit = (await driver.using(handle).composition())!.create(
                [{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }],
                [],
              );

              state = await Promise.race([
                unit.then(() => 'ended'),
                turns(first, 200).then(() => 'waits for the write on the other transaction'),
              ]);
              await Promise.race([
                gate.reached,
                child!.then(() => {
                  throw new Error('the child write ended before its first statement');
                }),
              ]);
              release();
              await Promise.all([unit, child]);
            });
        });
        expect(state).toBe('ended');
      } finally {
        await otherPool.destroy();
        await close();
      }
    },
  );

  it.runIf(kind !== 'sqlite')(
    'does not make a transaction on another connection wait for a unit that is open',
    { timeout: 90_000 },
    async () => {
      const { queue, close } = await harness(kind);
      const otherPool = otherConnections(queue);

      try {
        const driver = queue.driver as DatabaseQueueDriver;
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        let result: string | undefined;

        await queue
          .connections!.get()
          .transaction()
          .execute(async (first: Transaction<any>) => {
            await otherPool
              .get()
              .transaction()
              .execute(async (other: Transaction<any>) => {
                await sql`select 1`.execute(first);
                await sql`select 1`.execute(other);
                const gate = gatedAtUnitStart(first, () => open);
                const unit = (await driver.using(gate.handle).composition())!.create(
                  [{ id: crypto.randomUUID(), kind: 'batch', total: 0, allowFailures: false }],
                  [],
                );

                await Promise.race([
                  gate.reached,
                  unit.then(() => {
                    throw new Error('the unit ended before its first statement');
                  }),
                ]);
                const done = driver.using(other).push('other', '{}', 0);

                result = await Promise.race([done.then(() => 'done'), turns(first, 200).then(() => 'blocked')]);
                release();
                await Promise.all([unit, done]);
              });
          });
        expect(result).toBe('done');
      } finally {
        await otherPool.destroy();
        await close();
      }
    },
  );

  it('offers no store while a table lacks one of its columns', async () => {
    const queue = await composingQueue(kind);

    try {
      await sql`alter table job_batch_members drop column "position"`.execute(queue.connections!.get());
      expect(await openDriver(queue.target as SharedTarget, queue.connections!).driver.composition?.()).toBeUndefined();
    } finally {
      await queue.close();
    }
  });

  describe('asking the connection whether the tables exist', () => {
    const open = (queue: Under, hasTables: () => Promise<boolean | { found: boolean; keep: boolean }>) =>
      new DatabaseQueueDriver(
        { db: queue.connections!.get(), driver: kind, hasTables },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

    it('does not keep an answer that may not stay, and asks again', async () => {
      const queue = await composingQueue(kind);

      try {
        // On MySQL the check of the shapes asks first, then the store: the first call asks twice.
        const answers =
          kind === 'mysql'
            ? [
                { found: true, keep: false },
                { found: true, keep: false },
                { found: true, keep: true },
              ]
            : [
                { found: true, keep: false },
                { found: true, keep: true },
              ];
        let asked = 0;
        const driver = open(queue, async () => answers[asked++]!);

        expect(await driver.composition()).toBeUndefined();
        expect(await driver.composition()).toBeDefined();
        expect(await driver.composition()).toBeDefined();
        expect(asked).toBe(answers.length);
      } finally {
        await queue.close();
      }
    });

    // MySQL: the first answer may not stay, and the check of the shapes skips the tables then; the "yes" that follows must not hand out the store or write before they were checked.
    it.runIf(kind === 'mysql')(
      'checks the shapes of the tables after a yes that follows an answer that did not stay: the store and a settlement refuse D6 while a table differs',
      async () => {
        const queue = await composingQueue(kind);
        const db = queue.connections!.get();

        try {
          await sql`alter table job_results add column extra int null`.execute(db);
          const answers = () => {
            const given = [
              { found: true, keep: false },
              { found: true, keep: true },
            ];
            let asked = 0;

            return async () => given[Math.min(asked++, given.length - 1)]!;
          };

          await expect(open(queue, answers()).composition()).rejects.toThrow(/^\[marmeon:D6\].*job_results/s);
          const id = crypto.randomUUID();

          await expect(
            open(queue, answers()).ack({ id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 }, undefined, {
              batch: { id, member: id, job: id, outcome: 'succeeded' },
            }),
          ).rejects.toThrow(/^\[marmeon:D6\].*job_results/s);
        } finally {
          await sql`alter table job_results drop column extra`.execute(db).catch(() => {});
          await queue.close();
        }
      },
    );

    it('keeps a yes or a no, but not a failed load', async () => {
      const queue = await composingQueue(kind);

      try {
        let asked = 0;
        let outage = true;
        const driver = open(queue, async () => {
          asked++;
          if (outage) throw new Error('database unreachable');

          return true;
        });

        await expect(driver.composition()).rejects.toThrow(/unreachable/);
        const id = crypto.randomUUID();

        await expect(
          driver.ack({ id: '1', queue: 'default', payload: '{}', attempts: 1, reservedAt: 0 }, undefined, {
            batch: { id, member: id, job: id, outcome: 'succeeded' },
          }),
        ).rejects.toThrow(/unreachable/);
        outage = false;
        asked = 0;
        expect(await driver.composition()).toBeDefined();
        expect(await driver.composition()).toBeDefined();
        expect(asked).toBe(1);
      } finally {
        await queue.close();
      }
    });

    it('counts a connection that says anything but yes as one without the tables', async () => {
      const queue = await composingQueue(kind);

      try {
        expect(
          await new DatabaseQueueDriver({ db: queue.connections!.get(), driver: kind }, { retryAfterSeconds: 90 }).composition(),
        ).toBeUndefined();
        expect(await open(queue, (async () => 'yes') as unknown as () => Promise<boolean>).composition()).toBeUndefined();
      } finally {
        await queue.close();
      }
    });
  });

  it('refuses a job name it cannot store, before anything is written', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const id = crypto.randomUUID();
      const member = (job: string) => ({ id: crypto.randomUUID(), job });

      await expect(
        h.composition.create(
          [{ id, kind: 'flow', total: 1, allowFailures: false, members: [member('a'.repeat(256))] }],
          [{ queue: 'created', payload: '{}', delaySeconds: 0 }],
        ),
      ).rejects.toThrow(/at most 255 characters/);
      expect(await h.composition.find(id)).toBeUndefined();
      expect(await driverSize(queue, 'created')).toBe(0);
      const longest = member('a'.repeat(255));

      await h.composition.create([{ id, kind: 'flow', total: 1, allowFailures: false, members: [longest] }], []);
      expect((await h.composition.find(id))?.members).toEqual([{ ...longest, state: 'pending' }]);
      // The name of the job of a result is checked before the claim ends.
      const batch = await h.create({ total: 1 });
      const job = await h.claim(batch.members[0]!);

      await expect(
        h.end(batch.id, batch.members[0]!, 'succeeded', job, {
          ...resultOf(batch.members[0]!, h.clock.now() + 1000, batch.id),
          job: 'a'.repeat(256),
        }),
      ).rejects.toThrow(/at most 255 characters/);
      expect(await h.composition.find(batch.id)).toMatchObject({ pendingJobs: 1 });
      expect((await h.reclaim(batch.members[0]!))?.attempts).toBe(2);
    } finally {
      await close();
    }
  });

  it('keeps a batch another release rewrote after the ids were read, and removes the others', async () => {
    const { h, queue, close } = await harness(kind);

    try {
      const rewritten = await h.create({ kind: 'flow', total: 1 });
      const other = await h.create({ kind: 'flow', total: 1 });
      const connections = queue.connections!;
      let hooked = 0;
      const driver = new DatabaseQueueDriver(
        {
          db: connections.get(),
          driver: kind,
          hasTables: async () => true,
          // The ids are read before the transaction begins: another release rewrites a batch in between.
          transaction: async (work) => {
            hooked++;
            await queue.markBatchFormat(rewritten.id, 2);

            return connections.transaction(() => work());
          },
          inTransaction: () => connections.inTransaction(),
        },
        { retryAfterSeconds: 90, clock: queue.clock },
      );
      const now = queue.clock.now() + 1000;

      expect(await (await driver.composition())!.prune({ now, unfinishedBefore: now })).toEqual({ batches: 1, results: 0 });
      // MySQL prunes the results in a transaction of its own as well (at READ COMMITTED).
      expect(hooked).toBe(kind === 'mysql' ? 2 : 1);
      expect(await h.composition.find(other.id)).toBeUndefined();
      expect(JSON.parse((await h.raw(rewritten.id))!)).toMatchObject({ v: 2 });
      expect(await countOf(queue, 'job_batch_members')).toBe(1);
    } finally {
      await close();
    }
  });

  it.each([
    ['unfinished', (before: number) => ({ unfinishedBefore: before })],
    ['cancelled', (before: number) => ({ cancelledBefore: before })],
    // The flow's parent ends at `before - 1000`: not before this `finishedBefore`, so the finished half of the test keeps it too.
    [
      'unfinished (finished ones asked for too)',
      (before: number) => ({ unfinishedBefore: before, finishedBefore: before - 1000 }),
    ],
  ] as const)(
    'keeps a %s batch that finished after the ids were read, and the results its parent reads',
    async (label, cutoff) => {
      const { h, queue, close } = await harness(kind);

      try {
        const flow = await h.create({ kind: 'flow', total: 1, allowFailures: label === 'unfinished' });
        const job = await h.claim(flow.members[0]!);

        if (label === 'cancelled') expect(await h.composition.cancel(flow.id)).toBe(true);
        const expiresAt = h.clock.now() + 10;
        const connections = queue.connections!;
        let hooked = 0;
        const driver = new DatabaseQueueDriver(
          {
            db: connections.get(),
            driver: kind,
            hasTables: async () => true,
            // The ids are read before the transaction begins: a worker ends the last member in between, and the flow finishes.
            transaction: async (work) => {
              // Once: a prune that reads ids with more than one statement opens a transaction for each of them.
              if (hooked++ === 0) {
                expect(await h.end(flow.id, flow.members[0]!, 'succeeded', job, resultOf(flow.members[0]!, expiresAt))).toBe(
                  true,
                );
                // A flow goes with its parent: this one ends in the same breath, so only `finishedBefore` can match it, from that time.
                expect(await h.driver.ack((await h.driver.reserve(['follow']))!, undefined, { parentOf: flow.id })).toBe(true);
              }

              return connections.transaction(() => work());
            },
            inTransaction: () => connections.inTransaction(),
          },
          { retryAfterSeconds: 90, clock: queue.clock },
        );
        const now = h.clock.now() + 1000;

        expect(await (await driver.composition())!.prune({ now, ...cutoff(now) })).toEqual({ batches: 0, results: 0 });
        expect(hooked).toBeGreaterThanOrEqual(1);
        // The flow finished after its cutoff and stays, with its member; its parent can still read the child's expired result.
        expect(await h.composition.find(flow.id)).toMatchObject({ pendingJobs: 0 });
        expect(await countOf(queue, 'job_batch_members')).toBe(1);
        expect(await countOf(queue, 'job_results')).toBe(1);
      } finally {
        await close();
      }
    },
  );

  it.runIf(kind !== 'sqlite')(
    'locks a batch before its members when it prunes, so a settlement that holds the batch cannot deadlock with it',
    async () => {
      const { h, queue, close } = await harness(kind);
      const holder = databaseConnections(connectionOptions(queue.target as SharedTarget));

      try {
        const { id, members } = await h.create({ kind: 'flow', total: 1 });
        const now = h.clock.now() + 1000;
        let pruning: Promise<{ batches: number; results: number }> | undefined;

        await holder
          .get()
          .transaction()
          .execute(async (trx) => {
            // What a settlement holds: the batch row, and next it wants the member row.
            await sql`select id from job_batches where id = ${id} for update`.execute(trx);
            pruning = h.composition.prune({ now, unfinishedBefore: now });
            await waitForLockWaiters(queue, 1);
            await sql`select member from job_batch_members where batch_id = ${id} and member = ${members[0]!} for update`.execute(
              trx,
            );
          });
        expect(await pruning).toEqual({ batches: 1, results: 0 });
        expect(await h.composition.find(id)).toBeUndefined();
      } finally {
        await holder.destroy();
        await close();
      }
    },
  );

  it.runIf(kind !== 'sqlite')(
    'judges a batch again after waiting for its lock, and keeps one a settlement finished meanwhile',
    async () => {
      const { h, queue, close } = await harness(kind);
      const holder = databaseConnections(connectionOptions(queue.target as SharedTarget));

      try {
        const { id } = await h.create({ total: 1 });
        const now = h.clock.now() + 1000;
        let pruning: Promise<{ batches: number; results: number }> | undefined;

        await holder
          .get()
          .transaction()
          .execute(async (trx) => {
            // A settlement holds the batch row while prune waits for it, and finishes the batch before it lets go.
            await sql`select id from job_batches where id = ${id} for update`.execute(trx);
            pruning = h.composition.prune({ now, unfinishedBefore: now });
            await waitForLockWaiters(queue, 1);
            // What a real settlement writes: the structure and the columns together, the batch finished with nothing open.
            const { rows } = await sql<{ options: string }>`select options from job_batches where id = ${id}`.execute(trx);
            const state = { ...JSON.parse(rows[0]!.options), pendingJobs: 0, finishedAt: h.clock.now() };

            await sql`update job_batches set pending_jobs = 0, finished_at = ${h.clock.now()}, options = ${JSON.stringify(state)} where id = ${id}`.execute(
              trx,
            );
          });
        expect(await pruning).toEqual({ batches: 0, results: 0 });
        expect(await h.composition.find(id)).toBeDefined();
      } finally {
        await holder.destroy();
        await close();
      }
    },
  );

  it.runIf(kind !== 'sqlite')(
    'settles two jobs of one member that wait for the same batch lock, in either order, and counts the member once',
    async () => {
      const { h, queue, close } = await harness(kind);
      const holder = databaseConnections(connectionOptions(queue.target as SharedTarget));

      try {
        const { id, members } = await h.create({ total: 2, allowFailures: true });
        const first = await h.claim(members[0]!);
        const second = await h.claimAgain(members[0]!);
        let ended: Promise<boolean[]> | undefined;

        await holder
          .get()
          .transaction()
          .execute(async (trx) => {
            await sql`select id from job_batches where id = ${id} for update`.execute(trx);
            ended = Promise.all([h.end(id, members[0]!, 'succeeded', first), h.end(id, members[0]!, 'failed', second)]);
            await waitForLockWaiters(queue, 2);
          });
        expect(await ended).toEqual([true, true]);
        expect(await h.composition.find(id)).toMatchObject({ pendingJobs: 1, failedJobs: 0, failedJobIds: [] });
        const follows = await h.follows();

        expect(follows.length).toBeLessThanOrEqual(1);
        expect(follows.filter((label) => label !== 'catch')).toEqual([]);
        const { rows } = await sql<{ state: string }>`select state from job_batch_members where batch_id = ${id}`.execute(
          queue.connections!.get(),
        );

        expect(rows.map((row) => row.state)).toEqual(['done']);
      } finally {
        await holder.destroy();
        await close();
      }
    },
  );
});

describe.each(queueKindsAndMysql)('the %s queue driver, reading a batch whose continuation is broken', (kind) => {
  // A batch that find reads as healthy but that no settlement can write would let a worker run its members and never count them.
  // The shared rows pin the reader every driver shares (memory and the database); only the redis rows prove the check of the Lua find script.
  const broken: readonly (readonly [string, 'queue' | 'payload' | 'priority', string | number | undefined])[] = [
    ['has no payload', 'payload', undefined],
    ['has a priority out of range', 'priority', 5000],
  ];

  describe.runIf(COMPOSES[kind])('that composes', () => {
    it.each(broken)('refuses a batch whose then %s', async (_name, part, value) => {
      const queue = await composingQueue(kind);

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();

        await composition.create(
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
          [{ id, kind: 'batch', total: 1, allowFailures: false, then: push('then') }],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        expect(await composition.find(id)).toMatchObject({ id });
        await queue.markContinuation(id, 'then', part, value);
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
        await refused(composition.state!(id));
        // A settlement of its member is refused the same way, for a newer release to count, and the claim stays held.
        const job = (await queue.driver.reserve(['member']))!;
        const member = crypto.randomUUID();

        await refused(queue.driver.ack(job, undefined, { batch: { id, member, outcome: 'succeeded', job: member } }));
        expect(await queue.driver.ack(job)).toBe(true);
      } finally {
        await queue.close();
      }
    });
  });

  // `state` is only the cheap read if its script leaves the keys that grow with the jobs alone: the failed hash, the order list and the members hash. A key of the wrong type makes any command on it fail,
  // so a read that never touches them still answers, and `find`, which reads them, does not — the same on every size of batch, with no count of commands that another test of the shared Redis could disturb.
  describe.runIf(COMPOSES[kind] && kind === 'redis')('reading the state of a batch', () => {
    it.each(['batch', 'flow'] as const)(
      'does not touch the failed hash, the order list or the members hash of a %s',
      async (batchKind) => {
        const queue = await composingQueue(kind);
        const redis = redisConnections(
          (queue.target as Extract<SharedTarget, { kind: 'redis' }>).url,
          (queue.target as Extract<SharedTarget, { kind: 'redis' }>).prefix,
        );

        try {
          const composition = (await queue.driver.composition?.())!;
          const id = crypto.randomUUID();
          const members = Array.from({ length: 3 }, () => crypto.randomUUID());
          const created =
            batchKind === 'batch'
              ? { id, kind: 'batch' as const, total: 3, allowFailures: true }
              : {
                  id,
                  kind: 'flow' as const,
                  total: 3,
                  allowFailures: true,
                  members: members.map((member) => ({ id: member, job: 'test.child' })),
                  parent: push('parent'),
                };

          await composition.create(
            [created],
            members.map((member) => ({ queue: 'member', payload: JSON.stringify({ member }), delaySeconds: 0 })),
          );
          expect(await composition.state!(id)).toMatchObject({ id, kind: batchKind, totalJobs: 3, pendingJobs: 3 });
          const hash = redis.get().key(`queues-batch:${id}`);

          for (const key of [`${hash}:failed`, `${hash}:order`, redis.get().key(`queues-batch-members:${id}`)])
            await redis
              .get()
              .command(['DEL', key])
              .then(() => redis.get().command(['SET', key, 'not a hash or a list']));
          // The keys that grow with the jobs are unreadable now: the state is still there, the whole batch is not.
          expect(await composition.state!(id)).toMatchObject({ id, kind: batchKind, totalJobs: 3, pendingJobs: 3 });
          await expect(composition.find(id)).rejects.toThrow();
        } finally {
          await redis.close();
          await queue.close();
        }
      },
    );

    it.each(['parentSettled', 'parentFailed'] as const)('refuses a flow whose %s is no time, as find does', async (field) => {
      const queue = await composingQueue(kind);
      const redis = redisConnections(
        (queue.target as Extract<SharedTarget, { kind: 'redis' }>).url,
        (queue.target as Extract<SharedTarget, { kind: 'redis' }>).prefix,
      );

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();
        const member = crypto.randomUUID();

        await composition.create(
          [
            {
              id,
              kind: 'flow',
              total: 1,
              allowFailures: false,
              members: [{ id: member, job: 'test.child' }],
              parent: push('parent'),
            },
          ],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        await redis.get().command(['HSET', redis.get().key(`queues-batch:${id}`), field, 'not-a-time']);
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
        await refused(composition.state!(id));
      } finally {
        await redis.close();
        await queue.close();
      }
    });
  });

  // The Lua scripts take only the text of an object with fields as a continuation's payload; the memory and database stores keep any text.
  describe.runIf(COMPOSES[kind] && kind === 'redis')('with a payload the scripts refuse', () => {
    const payloads = [
      ['is missing', undefined],
      ['is no object', 'x'],
      ['is an empty object', '{}'],
      ['is an object of spaces', '{ }'],
      ['is a list', '[1]'],
    ] as const;
    // `then` and `finally` are taken when the only member succeeds, `catch` when it fails.
    const names = [
      ['then', 'succeeded'],
      ['catch', 'failed'],
      ['finally', 'succeeded'],
    ] as const;
    const rows = names.flatMap(([name, outcome]) => payloads.map(([label, value]) => [name, outcome, label, value] as const));

    it.each(rows)('refuses a batch whose %s settles on %s and has a payload that %s', async (name, outcome, _label, value) => {
      const queue = await composingQueue(kind);

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();

        await composition.create(
          [
            {
              id,
              kind: 'batch',
              total: 1,
              allowFailures: false,
              // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
              then: push('then'),
              catch: push('catch'),
              finally: push('finally'),
            },
          ],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        await queue.markContinuation(id, name, 'payload', value);
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
        // The settlement that would queue it is refused with a BatchRefusedError, and the claim stays held.
        const member = crypto.randomUUID();

        await queue.driver.push('member', '{}', 0);
        const job = (await queue.driver.reserve(['member']))!;
        const settlement = { batch: { id, member, outcome, job: member } };

        await refused(outcome === 'failed' ? queue.driver.fail(job, settlement) : queue.driver.ack(job, undefined, settlement));
        // A plain ack succeeds only while the claim is still held.
        expect(await queue.driver.ack(job)).toBe(true);
      } finally {
        await queue.close();
      }
    });

    it('refuses a batch whose then has a payload and no queue, which the scripts only skip', async () => {
      const queue = await composingQueue(kind);

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();

        await composition.create(
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
          [{ id, kind: 'batch', total: 1, allowFailures: false, then: push('then') }],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        await queue.markContinuation(id, 'then', 'queue', undefined);
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
      } finally {
        await queue.close();
      }
    });

    it.each(payloads)('refuses a flow whose parent has a payload that %s', async (_label, value) => {
      const queue = await composingQueue(kind);

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();
        const member = crypto.randomUUID();

        await composition.create(
          [
            {
              id,
              kind: 'flow',
              total: 1,
              allowFailures: false,
              members: [{ id: member, job: 'test.child' }],
              parent: push('parent'),
            },
          ],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        await queue.markContinuation(id, 'parent', 'payload', value);
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
      } finally {
        await queue.close();
      }
    });
  });

  describe.runIf(COMPOSES[kind] && kind === 'redis')('with a queue name the driver cannot use', () => {
    it('refuses a batch whose then names a queue that collides with a key of the driver', async () => {
      const queue = await composingQueue(kind);

      try {
        const composition = (await queue.driver.composition?.())!;
        const id = crypto.randomUUID();

        await composition.create(
          // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
          [{ id, kind: 'batch', total: 1, allowFailures: false, then: push('then') }],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        await queue.markContinuation(id, 'then', 'queue', 'follow:delayed');
        await expect(composition.find(id)).rejects.toBeInstanceOf(QueueError);
      } finally {
        await queue.close();
      }
    });
  });
});
