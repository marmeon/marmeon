import { sql, type Connection } from '@marmeon/database';
import { tableHasColumn } from '@marmeon/database/internal';
import { describe, expect, it } from 'vitest';
import { connectionOptions, databaseConnections, databaseKinds, databaseKindsAndMysql, queueKinds, queueKindsAndMysql, queueUnderTest, type MysqlTarget, type QueueTarget, type QueueUnderTest, type SharedTarget } from '../__fixtures__/targets.ts';
import type { FailedJob, FailedJobStore, ReservedJob } from '../driver.ts';
import { MAX_DELAY_SECONDS, QueueError } from '../registry.ts';
import { MemoryQueueDriver } from './memory.ts';
import { claimAnyStatement, claimByIdStatement, claimSelectStatements, claimFallbackStatement, DatabaseQueueDriver, FAIR_CLAIM_INDEX, PICK_ATTEMPTS, pickAnyStatement, pickQueueStatement, PRIORITY_HEAD_INDEX } from './database.ts';

// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the contract suite, the settling and failed jobs of a `jobs` table without priority.
async function withQueue(kind: (typeof queueKindsAndMysql)[number], test: (queue: QueueUnderTest<QueueTarget | MysqlTarget>) => Promise<void>, options: { retryAfterSeconds?: number; priorities?: boolean } = {}): Promise<void> {
  const queue = await queueUnderTest(kind, options);
  try {
    await test(queue);
  } finally {
    await queue.close();
  }
}

/** Whether a driver orders by priority: `priorities()` of a driver without it is `undefined` (every driver of the suite orders). */
const ORDERS_BY_PRIORITY: Record<(typeof queueKindsAndMysql)[number], boolean | undefined> = { memory: true, sqlite: true, pgsql: true, redis: true, mysql: false };

/** What a driver that orders by priority does among jobs of one priority: `due` takes the one that became due first (an expired claim by its time too), `list` is redis — see `docs/queues.md#priorities`. */
const ORDER_WITHIN_PRIORITY: Record<(typeof queueKindsAndMysql)[number], 'due' | 'list'> = { memory: 'due', sqlite: 'due', pgsql: 'due', redis: 'list', mysql: 'due' };

/** The most values a statement binds, per database (the driver packs four to a row, five with the priority column). */
const PARAMETER_LIMIT = { sqlite: 32_766, pgsql: 65_535, mysql: 65_535 } as const;

/** A trigger that refuses a job with the payload `explode`. */
async function refuseExplode(db: Connection<any>, kind: 'sqlite' | 'pgsql' | 'mysql'): Promise<void> {
  if (kind === 'sqlite') {
    await sql`create trigger refuse before insert on jobs when new.payload = 'explode' begin select raise(abort, 'refused'); end`.execute(db);
  } else if (kind === 'mysql') {
    await sql.raw(`create trigger refuse before insert on jobs for each row begin if new.payload = 'explode' then signal sqlstate '45000' set message_text = 'refused'; end if; end`).execute(db);
  } else {
    await sql.raw(`create function refuse() returns trigger language plpgsql as $$ begin if new.payload = 'explode' then raise exception 'refused'; end if; return new; end $$`).execute(db);
    await sql`create trigger refuse before insert on jobs for each row execute function refuse()`.execute(db);
  }
}

// One suite, every driver: the contract a worker relies on.
describe.each(queueKindsAndMysql)('the %s queue driver', (kind) => {
  it('hands out jobs oldest first, counting the attempt at the claim', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      await driver.push('default', 'b', 0);
      const first = await driver.reserve(['default']);
      const second = await driver.reserve(['default']);
      expect([first?.payload, second?.payload]).toEqual(['a', 'b']);
      expect(first?.attempts).toBe(1);
      expect(await driver.reserve(['default'])).toBeUndefined();
      expect(await driver.size('default')).toBe(2);
    });
  });

  it('says whether it orders jobs by priority', async () => {
    await withQueue(kind, async ({ driver }) => {
      expect(await driver.priorities?.()).toBe(ORDERS_BY_PRIORITY[kind]);
    });
  });

  describe.runIf(ORDERS_BY_PRIORITY[kind] === true)('that orders by priority', () => {
    const labels = (jobs: (ReservedJob | undefined)[]) => jobs.map((job) => job?.payload);
    const reserveEach = async (driver: QueueUnderTest['driver'], count: number) => {
      const jobs: (ReservedJob | undefined)[] = [];
      for (let n = 0; n < count; n++) jobs.push(await driver.reserve(['default']));
      return jobs;
    };
    const reserveAll = async (driver: QueueUnderTest['driver']) => labels([await driver.reserve(['default']), await driver.reserve(['default']), await driver.reserve(['default']), await driver.reserve(['default'])]);

    it('hands out the lowest priority first, and among equals the oldest', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        // A millisecond between the pushes: what a driver may leave to chance is jobs that are due in the same one.
        clock.freeze();
        for (const [payload, priority] of [['a', 0], ['b', -2], ['c', 0], ['d', -2], ['e', 3], ['f', 3]] as const) {
          await driver.push('default', payload, 0, priority === 0 ? undefined : { priority });
          clock.travel({ milliseconds: 1 });
        }
        expect(labels(await reserveEach(driver, 6))).toEqual(['b', 'd', 'a', 'c', 'e', 'f']);
      });
    });

    it('takes the priority of the entries of pushMany', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.pushMany!([
          { queue: 'default', payload: 'a', delaySeconds: 0 },
          { queue: 'default', payload: 'b', delaySeconds: 0, priority: -3 },
          { queue: 'default', payload: 'c', delaySeconds: 0 },
          { queue: 'default', payload: 'd', delaySeconds: 0, priority: -2 },
        ]);
        expect(await reserveAll(driver)).toEqual(['b', 'd', 'a', 'c']);
      });
    });

    it('takes the priority of the entries ack(job, next) queues', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', 'seed', 0);
        const seed = await driver.reserve(['default']);
        await driver.ack(seed!, [
          { queue: 'default', payload: 'a', delaySeconds: 0 },
          { queue: 'default', payload: 'b', delaySeconds: 0, priority: -3 },
          { queue: 'default', payload: 'c', delaySeconds: 0 },
          { queue: 'default', payload: 'd', delaySeconds: 0, priority: -2 },
        ]);
        expect(await reserveAll(driver)).toEqual(['b', 'd', 'a', 'c']);
      });
    });
  });

  describe.runIf(ORDERS_BY_PRIORITY[kind] === true)('that orders by priority within a queue only', () => {
    // A delayed job keeps its priority in its record, which is where a driver may read it from when the job is due.
    const record = (label: string, priority?: number) => JSON.stringify({ label, ...(priority === undefined ? {} : { priority }) });
    const labelOf = (job: ReservedJob | undefined) => (job === undefined ? undefined : (JSON.parse(job.payload) as { label: string }).label);

    it('gives a queue by priority and still takes the queues in the order given', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', 'urgent', 0, { priority: -5 });
        await driver.push('mail', 'plain', 0);
        await driver.push('mail', 'late', 0, { priority: 5 });
        expect([(await driver.reserve(['mail', 'default']))?.payload, (await driver.reserve(['mail', 'default']))?.payload, (await driver.reserve(['mail', 'default']))?.payload]).toEqual(['plain', 'late', 'urgent']);
      });
    });

    it('leaves out the queues in except when it picks the heads', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('a', 'a1', 0, { priority: -5 });
        await driver.push('b', 'b1', 0);
        await driver.push('c', 'c1', 0);
        expect((await driver.reserveAny!(['a', 'b']))?.payload).toBe('c1');
        expect((await driver.reserveAny!(['a', 'b', 'c']))?.payload).toBeUndefined();
        expect((await driver.reserveAny!(['a']))?.payload).toBe('b1');
      });
    });

    it('keeps a delayed job of a better priority back until its time, and it blocks no job behind it', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', record('delayed urgent', -5), 30, { priority: -5 });
        await driver.push('default', record('now'), 0);
        await driver.push('mail', record('delayed mail', -5), 30, { priority: -5 });
        expect(labelOf(await driver.reserve(['default']))).toBe('now');
        expect(await driver.reserve(['default'])).toBeUndefined();
        expect(await driver.reserveAny!()).toBeUndefined();
        clock.travel({ seconds: 30 });
        expect(labelOf(await driver.reserveAny!())).toBe('delayed urgent');
        expect(labelOf(await driver.reserve(['mail']))).toBe('delayed mail');
      });
    });

    it('puts a due delayed job of a better priority before the jobs that wait', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', record('delayed urgent', -5), 5, { priority: -5 });
        await driver.push('default', record('delayed late', 9), 5, { priority: 9 });
        await driver.push('default', record('plain'), 0);
        clock.travel({ seconds: 6 });
        expect([labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default']))]).toEqual(['delayed urgent', 'plain', 'delayed late']);
      });
    });

    it('keeps the priority of a job that is released', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', record('urgent', -2), 0, { priority: -2 });
        await driver.push('default', record('plain'), 0);
        const urgent = (await driver.reserve(['default']))!;
        expect(labelOf(urgent)).toBe('urgent');
        expect(await driver.release(urgent, 0)).toBe(true);
        expect(labelOf(await driver.reserve(['default']))).toBe('urgent');
      });
    });
  });

  // Memory and the databases take the job that became due first among equal priorities, an expired claim competing by its priority and due time.
  describe.runIf(ORDERS_BY_PRIORITY[kind] === true && ORDER_WITHIN_PRIORITY[kind] === 'due')('that orders equal priorities by when the jobs became due', () => {
    it('lets an expired claim compete with its own priority in reserve — it does not come first', async () => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', 'lapsed low', 0, { priority: 5 });
          await driver.push('default', 'lapsed high', 0, { priority: -3 });
          expect((await driver.reserve(['default']))?.payload).toBe('lapsed high');
          expect((await driver.reserve(['default']))?.payload).toBe('lapsed low');
          clock.travel({ seconds: 11 });
          await driver.push('default', 'due', 0);
          // Both claims expired; the job that is due waits behind the one with the better priority only.
          expect((await driver.reserve(['default']))?.payload).toBe('lapsed high');
          expect((await driver.reserve(['default']))?.payload).toBe('due');
          expect((await driver.reserve(['default']))?.payload).toBe('lapsed low');
        },
        { retryAfterSeconds: 10 },
      );
    });

    it('gives an expired claim first in reserveAny, whatever its priority', async () => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', 'lapsed low', 0, { priority: 5 });
          expect((await driver.reserveAny!())?.payload).toBe('lapsed low');
          clock.travel({ seconds: 11 });
          await driver.push('mail', 'due high', 0, { priority: -5 });
          expect((await driver.reserveAny!())?.payload).toBe('lapsed low');
          expect((await driver.reserveAny!())?.payload).toBe('due high');
        },
        { retryAfterSeconds: 10 },
      );
    });

    it('lets every queue offer its head in reserveAny: the head that became due first goes out, whatever the numbers of other queues', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('a', 'a1 (p5, first due)', 0, { priority: 5 });
        clock.travel({ seconds: 1 });
        await driver.push('b', 'b1', 0);
        clock.travel({ seconds: 1 });
        await driver.push('a', 'a2 (p0, due last)', 0);
        clock.travel({ seconds: 1 });
        // a's head is a2, not the job that became due first; b's head became due before it.
        const order = [(await driver.reserveAny!())?.payload, (await driver.reserveAny!())?.payload, (await driver.reserveAny!())?.payload, (await driver.reserveAny!())?.payload];
        expect(order).toEqual(['b1', 'a2 (p0, due last)', 'a1 (p5, first due)', undefined]);
      });
    });

    it('orders equal priorities by when the jobs became due, then by arrival: a delayed job pushed first comes after a job that is due sooner', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'pushed first, due in 5 s', 5);
        await driver.push('default', 'pushed second, due now', 0);
        await driver.push('default', 'pushed third, due now', 0);
        await driver.push('default', 'urgent, due in 5 s', 5, { priority: -1 });
        clock.travel({ seconds: 6 });
        const order = [] as (string | undefined)[];
        for (let n = 0; n < 4; n++) order.push((await driver.reserve(['default']))?.payload);
        expect(order).toEqual(['urgent, due in 5 s', 'pushed second, due now', 'pushed third, due now', 'pushed first, due in 5 s']);
      });
    });

    it('lets expired claims compete by priority, then by when they became due — not by arrival', async () => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', 'arrived first, due late', 5);
          await driver.push('default', 'arrived second, due first', 0);
          await driver.push('default', 'urgent, arrived last', 5, { priority: -1 });
          clock.travel({ seconds: 6 });
          // All three are claimed (by priority, then due time), and their claims run out.
          const claimed = [(await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload];
          expect(claimed).toEqual(['urgent, arrived last', 'arrived second, due first', 'arrived first, due late']);
          clock.travel({ seconds: 20 });
          // The order of arrival (ids) is the reverse of the order of due time here: the claims that ran out follow the due time.
          const again = [(await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload];
          expect(again).toEqual(['urgent, arrived last', 'arrived second, due first', 'arrived first, due late']);
        },
        { retryAfterSeconds: 10 },
      );
    });
  });

  // Redis keeps priority 0 in a list (arrival order, due delayed jobs and expired claims at its end) and other priorities in a sorted set by due time.
  describe.runIf(ORDERS_BY_PRIORITY[kind] === true && ORDER_WITHIN_PRIORITY[kind] === 'list')('that keeps priority 0 in a list', () => {
    const record = (label: string, priority?: number) => JSON.stringify({ label, ...(priority === undefined ? {} : { priority }) });
    const labelOf = (job: ReservedJob | undefined) => (job === undefined ? undefined : (JSON.parse(job.payload) as { label: string }).label);

    it('takes the queues of reserveAny in turn, each by priority', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('a', 'a1 (p-5)', 0, { priority: -5 });
        await driver.push('a', 'a2 (p0)', 0);
        await driver.push('b', 'b1 (p0)', 0);
        await driver.push('b', 'b2 (p-1)', 0, { priority: -1 });
        const order = [] as (string | undefined)[];
        for (let n = 0; n < 5; n++) order.push((await driver.reserveAny!())?.payload);
        // a, then b, then a again — a priority orders the jobs of one queue and never moves a queue ahead of another.
        expect(order).toEqual(['a1 (p-5)', 'b2 (p-1)', 'a2 (p0)', 'b1 (p0)', undefined]);
      });
    });

    it.each([5, -3])('sends an expired claim of priority %i to the end of its priority', async (priority) => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', record('lapsed', priority), 0, { priority });
          expect(labelOf(await driver.reserve(['default']))).toBe('lapsed');
          clock.travel({ seconds: 5 });
          await driver.push('default', record('due later', priority), 0, { priority });
          clock.travel({ seconds: 6 });
          expect([labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default']))]).toEqual(['due later', 'lapsed']);
        },
        { retryAfterSeconds: 10 },
      );
    });

    it('sends an expired claim of priority 0 to the end of the list', async () => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', record('lapsed'), 0);
          expect(labelOf(await driver.reserve(['default']))).toBe('lapsed');
          clock.travel({ seconds: 5 });
          await driver.push('default', record('waiting'), 0);
          clock.travel({ seconds: 6 });
          expect([labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default']))]).toEqual(['waiting', 'lapsed']);
        },
        { retryAfterSeconds: 10 },
      );
    });

    it.each([
      [5, ['b plain', 'a plain', 'lapsed']],
      [-5, ['b plain', 'lapsed', 'a plain']],
    ] as const)('puts an expired claim of priority %i in its place in its own queue in reserveAny, not first', async (priority, expected) => {
      await withQueue(
        kind,
        async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('a', record('lapsed', priority), 0, { priority });
          await driver.push('b', record('b plain'), 0);
          expect(labelOf(await driver.reserveAny!())).toBe('lapsed');
          await driver.push('a', record('a plain'), 0);
          clock.travel({ seconds: 11 });
          // The turn is b's. In a, a positive priority comes after the list and a negative one before it.
          expect([labelOf(await driver.reserveAny!()), labelOf(await driver.reserveAny!()), labelOf(await driver.reserveAny!())]).toEqual(expected);
        },
        { retryAfterSeconds: 10 },
      );
    });

    it('puts a delayed job of priority 0 that came due behind the jobs in the list, at the next claim', async () => {
      await withQueue(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'delayed', 5);
        await driver.push('default', 'first', 0);
        clock.travel({ seconds: 6 });
        await driver.push('default', 'second', 0);
        expect([(await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload]).toEqual(['first', 'second', 'delayed']);
      });
    });
  });

  it('takes the queues in the order given', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'later', 0);
      await driver.push('mail', 'first', 0);
      expect((await driver.reserve(['mail', 'default']))?.payload).toBe('first');
      expect((await driver.reserve(['mail', 'default']))?.payload).toBe('later');
      expect(await driver.reserve(['other'])).toBeUndefined();
    });
  });

  it('keeps a delayed job back until its time (the queue clock)', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('default', 'later', 30);
      expect(await driver.reserve(['default'])).toBeUndefined();
      clock.travel({ seconds: 30 });
      expect((await driver.reserve(['default']))?.payload).toBe('later');
    });
  });

  it('acknowledges by removing the job', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.ack(job)).toBe(true);
      expect(await driver.size('default')).toBe(0);
      expect(await driver.ack(job)).toBe(false);
    });
  });

  it('releases a job back, with a delay, keeping the attempt', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.release(job, 10)).toBe(true);
      expect(await driver.reserve(['default'])).toBeUndefined();
      clock.travel({ seconds: 10 });
      const again = (await driver.reserve(['default']))!;
      expect(again.attempts).toBe(2);
      expect(await driver.fail(again)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('writes the time a released job can be claimed again into its record, when asked to', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('default', JSON.stringify({ v: 1, job: 'a', availableAt: 1 }), 0);
      const job = (await driver.reserve(['default']))!;
      const at = clock.now() + 10_000;
      expect(await driver.release(job, 10, { availableAt: at })).toBe(true);
      clock.travel({ seconds: 10 });
      const again = (await driver.reserve(['default']))!;
      expect(JSON.parse(again.payload)).toEqual({ v: 1, job: 'a', availableAt: at });
      // A payload that is no JSON object stays as it is.
      expect(await driver.fail(again)).toBe(true);
      await driver.push('default', 'plain', 0);
      const plain = (await driver.reserve(['default']))!;
      expect(await driver.release(plain, 0, { availableAt: at })).toBe(true);
      expect((await driver.reserve(['default']))!.payload).toBe('plain');
    });
  });

  it('writes the count of thrown errors into its record on release, and every other field stays as it is', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      const record = { v: 1, uuid: 'u1', job: 'a', data: { n: 1 }, tries: 5, backoff: [3], dispatchedAt: 7, exceptions: 1, chain: [{ v: 1, job: 'b' }] };
      await driver.push('default', JSON.stringify(record), 0);
      const first = (await driver.reserve(['default']))!;
      const at = clock.now() + 3000;
      expect(await driver.release(first, 3, { availableAt: at, exceptions: 2 })).toBe(true);
      clock.travel({ seconds: 3 });
      const second = (await driver.reserve(['default']))!;
      expect(second.attempts).toBe(2);
      expect(JSON.parse(second.payload)).toEqual({ ...record, exceptions: 2, availableAt: at });
      // Without it, a count already in the record stays.
      expect(await driver.release(second, 0, { availableAt: at })).toBe(true);
      expect(JSON.parse((await driver.reserve(['default']))!.payload)).toMatchObject({ exceptions: 2 });
    });
  });

  it('leaves a payload that is no JSON object as it is when released with a count of thrown errors', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'plain', 0);
      const plain = (await driver.reserve(['default']))!;
      expect(await driver.release(plain, 0, { exceptions: 1 })).toBe(true);
      expect((await driver.reserve(['default']))!.payload).toBe('plain');
    });
  });

  it('releases a job back with its attempt given back (refund) — the next claim is the same attempt', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.release(job, 5, { refund: true })).toBe(true);
      clock.travel({ seconds: 5 });
      const again = (await driver.reserve(['default']))!;
      expect(again.attempts).toBe(1);
      expect(await driver.ack(again)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('hands a claimed job out again after retryAfterSeconds (its worker died) — and the old claim can no longer touch it', async () => {
    await withQueue(
      kind,
      async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'a', 0);
        const lost = (await driver.reserve(['default']))!;
        clock.travel({ seconds: 59 });
        expect(await driver.reserve(['default'])).toBeUndefined();
        clock.travel({ seconds: 1 });
        const taken = (await driver.reserve(['default']))!;
        expect(taken.payload).toBe('a');
        expect(taken.attempts).toBe(2);
        // The first worker comes back late: its ack, release and fail change nothing.
        expect(await driver.release(lost, 0)).toBe(false);
        expect(await driver.ack(lost)).toBe(false);
        expect(await driver.fail(lost)).toBe(false);
        expect(await driver.size('default')).toBe(1);
        expect(await driver.ack(taken)).toBe(true);
      },
      { retryAfterSeconds: 60 },
    );
  });

  it('extend: a renewed claim holds another retryAfterSeconds from the renewal, not from the claim', async () => {
    await withQueue(
      kind,
      async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'a', 0);
        const job = (await driver.reserve(['default']))!;
        clock.travel({ seconds: 40 });
        expect(await driver.extend!(job)).toBe(true);
        // 59.999 s after the renewal (99.999 s after the claim) it is still held.
        clock.travel({ milliseconds: 59_999 });
        expect(await driver.reserve(['default'])).toBeUndefined();
        expect(await driver.extend!(job)).toBe(true);
        clock.travel({ milliseconds: 59_999 });
        expect(await driver.reserve(['default'])).toBeUndefined();
        clock.travel({ milliseconds: 1 });
        expect((await driver.reserve(['default']))?.attempts).toBe(2);
      },
      { retryAfterSeconds: 60 },
    );
  });

  it('extend: false once the claim expired and another worker took the job (the token rose) — and that claim is not touched', async () => {
    await withQueue(
      kind,
      async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'a', 0);
        const lost = (await driver.reserve(['default']))!;
        clock.travel({ seconds: 60 });
        const taken = (await driver.reserve(['default']))!;
        expect(taken.attempts).toBe(2);
        clock.travel({ seconds: 30 });
        expect(await driver.extend!(lost)).toBe(false);
        expect(await driver.size('default')).toBe(1);
        // The new holder's claim still runs out 60 s after its own start.
        clock.travel({ seconds: 30 });
        expect((await driver.reserve(['default']))?.attempts).toBe(3);
      },
      { retryAfterSeconds: 60 },
    );
  });

  it('extend: false after the claim was acknowledged, failed or released', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const acked = (await driver.reserve(['default']))!;
      expect(await driver.ack(acked)).toBe(true);
      expect(await driver.extend!(acked)).toBe(false);
      expect(await driver.size('default')).toBe(0);

      await driver.push('default', 'b', 0);
      const failed = (await driver.reserve(['default']))!;
      expect(await driver.fail(failed)).toBe(true);
      expect(await driver.extend!(failed)).toBe(false);
      expect(await driver.size('default')).toBe(0);

      await driver.push('default', 'c', 0);
      const released = (await driver.reserve(['default']))!;
      expect(await driver.release(released, 30)).toBe(true);
      expect(await driver.extend!(released)).toBe(false);
      expect(await driver.size('default')).toBe(1);
      // A released job is not claimed by the renewal: it stays delayed.
      expect(await driver.reserve(['default'])).toBeUndefined();

      // A refunded release gives the token back, yet the old claim cannot renew the job that is queued again.
      await driver.push('default', 'd', 0);
      const refunded = (await driver.reserve(['default']))!;
      expect(await driver.release(refunded, 0, { refund: true })).toBe(true);
      expect(await driver.extend!(refunded)).toBe(false);
      expect(await driver.size('default')).toBe(2);
    });
  });

  // Documents a limit of the drivers here (the token is `attempts`), not a promise: a custom driver may answer false, failing closed.
  it('extend: a refunded claim and the next claim carry the same token, so extend cannot tell them apart — a worker never renews a claim it released', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const first = (await driver.reserve(['default']))!;
      expect(await driver.release(first, 0, { refund: true })).toBe(true);
      const next = (await driver.reserve(['default']))!;
      expect(next.attempts).toBe(first.attempts);
      expect(await driver.extend!(first)).toBe(true);
      expect(await driver.extend!(next)).toBe(true);
    });
  });

  it('extend: false for a job id or a token that is not the claim', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.extend!({ ...job, id: '999999' })).toBe(false);
      expect(await driver.extend!({ ...job, attempts: job.attempts + 1 })).toBe(false);
      expect(await driver.size('default')).toBe(1);
      expect(await driver.extend!(job)).toBe(true);
    });
  });

  it('acknowledges and queues the next job of a chain in one step — only while the claim is its own', async () => {
    await withQueue(
      kind,
      async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'first', 0);
        const lost = (await driver.reserve(['default']))!;
        clock.travel({ seconds: 60 });
        const taken = (await driver.reserve(['default']))!;
        // The late worker's hand-off changes nothing: no second "next".
        expect(await driver.ack(lost, [{ queue: 'default', payload: 'next', delaySeconds: 0 }])).toBe(false);
        expect(await driver.size('default')).toBe(1);
        expect(await driver.ack(taken, [{ queue: 'later', payload: 'next', delaySeconds: 0 }, { queue: 'later', payload: 'delayed', delaySeconds: 30 }])).toBe(true);
        expect(await driver.size('default')).toBe(0);
        expect(await driver.size('later')).toBe(2);
        expect((await driver.reserve(['later']))?.payload).toBe('next');
        expect(await driver.reserve(['later'])).toBeUndefined();
        clock.travel({ seconds: 30 });
        expect((await driver.reserve(['later']))?.payload).toBe('delayed');
      },
      { retryAfterSeconds: 60 },
    );
  });

  it('counts waiting, delayed and running jobs, and lists its queues', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('mail', 'a', 0);
      await driver.push('mail', 'b', 60);
      await driver.push('default', 'c', 0);
      await driver.reserve(['mail']);
      expect(await driver.size('mail')).toBe(2);
      expect(await driver.queues()).toEqual(['default', 'mail']);
      // Split up (the devtools' queue view): one running, one delayed — and the default queue's one ready.
      expect(await driver.counts!('mail')).toEqual({ ready: 0, delayed: 1, reserved: 1 });
      expect(await driver.counts!('default')).toEqual({ ready: 1, delayed: 0, reserved: 0 });
      expect(await driver.counts!('nothing')).toEqual({ ready: 0, delayed: 0, reserved: 0 });
    });
  });

  it('clear: removes waiting, delayed and released jobs of one queue, keeps every claim — also an expired one — and counts them', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('mail', 'dead', 0);
      const dead = (await driver.reserve(['mail']))!;
      clock.travel({ seconds: 60 });
      await driver.push('mail', 'live', 0);
      const live = (await driver.reserve(['mail']))!;
      expect(live.payload).toBe('live');
      // Released while the first claim is still live, so each reserve takes the job just pushed.
      await driver.push('mail', 'released later', 0);
      await driver.release((await driver.reserve(['mail']))!, 60);
      await driver.push('mail', 'released now', 0);
      await driver.release((await driver.reserve(['mail']))!, 0);
      // 91 seconds after the first claim (retryAfterSeconds is 90), 31 after the second.
      clock.travel({ seconds: 31 });
      await driver.push('mail', 'waiting', 0);
      await driver.push('mail', 'later', 60);
      await driver.push('default', 'other', 0);
      await driver.push('default', 'other later', 60);
      // A release with no delay is ready on database and memory, and waits in redis' delayed set until the next claim moves it.
      const before = await driver.counts!('mail');
      expect({ waiting: before.ready + before.delayed, reserved: before.reserved }).toEqual({ waiting: 4, reserved: 2 });
      // released now, released later, waiting, later: four; both claims stay, the expired one too.
      expect(await driver.clear!('mail')).toBe(4);
      expect(await driver.counts!('mail')).toEqual({ ready: 0, delayed: 0, reserved: 2 });
      expect(await driver.size('default')).toBe(2);
      expect(await driver.clear!('mail')).toBe(0);
      expect(await driver.clear!('nothing')).toBe(0);
      expect(await driver.ack(dead)).toBe(true);
      expect(await driver.ack(live)).toBe(true);
      expect(await driver.size('mail')).toBe(0);
    });
  });

  it('clear: keeps a claim long expired, which the next reserve takes back', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.push('mail', 'dead', 0);
      await driver.reserve(['mail']);
      clock.travel({ seconds: 3600 });
      expect(await driver.clear!('mail')).toBe(0);
      const again = (await driver.reserve(['mail']))!;
      expect(again.payload).toBe('dead');
      expect(again.attempts).toBe(2);
    });
  });

  it.skipIf(ORDERS_BY_PRIORITY[kind] === false)('clear: removes the unclaimed jobs of every priority, waiting and delayed, and keeps the claimed ones of every priority', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      // A delayed job keeps its priority in its record (redis reads it there when the job is due).
      const record = (label: string, priority = 0) => JSON.stringify({ label, ...(priority === 0 ? {} : { priority }) });
      const push = (queue: string, label: string, delay: number, priority = 0) => driver.push(queue, record(label, priority), delay, priority === 0 ? undefined : { priority });
      await push('mail', 'claimed urgent', 0, -7);
      const urgent = (await driver.reserve(['mail']))!;
      await push('mail', 'claimed plain', 0);
      const plain = (await driver.reserve(['mail']))!;
      expect([urgent.payload, plain.payload].map((payload) => (JSON.parse(payload) as { label: string }).label)).toEqual(['claimed urgent', 'claimed plain']);
      await push('mail', 'plain', 0);
      await push('mail', 'urgent', 0, -3);
      await push('mail', 'late', 0, 4);
      await push('mail', 'delayed plain', 60);
      await push('mail', 'delayed urgent', 60, -2);
      await push('mail', 'delayed late', 60, 9);
      // Due, but not claimed yet: redis still holds it in the delayed set, the others count it as ready.
      await push('mail', 'due urgent', 5, -1);
      clock.travel({ seconds: 6 });
      await push('default', 'other urgent', 0, -3);
      await push('default', 'other late', 60, 4);
      expect(await driver.size('mail')).toBe(9);
      expect(await driver.clear!('mail')).toBe(7);
      expect(await driver.counts!('mail')).toEqual({ ready: 0, delayed: 0, reserved: 2 });
      expect(await driver.reserve(['mail'])).toBeUndefined();
      clock.travel({ seconds: 60 });
      expect(await driver.reserve(['mail'])).toBeUndefined();
      expect(await driver.size('default')).toBe(2);
      expect(await driver.ack(urgent)).toBe(true);
      expect(await driver.ack(plain)).toBe(true);
      expect(await driver.size('mail')).toBe(0);
    });
  });

  it('reserveAny: takes every queue fairly — a mail job behind a full default queue is not starved', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      for (const payload of ['a1', 'a2']) await driver.push('default', payload, 0);
      await driver.push('mail', 'mail', 0);
      for (const payload of ['b1', 'b2']) await driver.push('default', payload, 0);
      const order: string[] = [];
      for (let job = await driver.reserveAny!(); job; job = await driver.reserveAny!()) order.push(job.payload);
      // The database (and memory): the job that became due first, whatever its queue. Redis: the queues in turn.
      const expected = kind === 'redis' ? 'a1 mail a2 b1 b2' : 'a1 a2 mail b1 b2';
      expect(order.join(' '), `taken in this order: ${order.join(' ')}`).toBe(expected);
    });
  });

  it('reserveAny: leaves the queues it is told to — the * of --queue=mail,*', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('mail', 'mail', 0);
      await driver.push('default', 'default', 0);
      expect((await driver.reserveAny!(['mail']))?.payload).toBe('default');
      expect(await driver.reserveAny!(['mail'])).toBeUndefined();
      expect((await driver.reserveAny!())?.payload).toBe('mail');
    });
  });

  it('reserveAny: keeps a delayed job back and takes an expired claim (its worker died) again', async () => {
    await withQueue(
      kind,
      async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'later', 30);
        await driver.push('mail', 'lost', 0);
        expect((await driver.reserveAny!())?.payload).toBe('lost');
        expect(await driver.reserveAny!()).toBeUndefined();
        clock.travel({ seconds: 30 });
        await driver.push('reports', 'fresh', 0);
        clock.travel({ seconds: 30 });
        const taken: string[] = [];
        for (let job = await driver.reserveAny!(); job; job = await driver.reserveAny!()) taken.push(`${job.payload}#${job.attempts}`);
        // The database: an expired claim first, then by when a job became due. Redis: the queues in turn (after mail, whose job it took last).
        expect(taken.join(' ')).toBe(kind === 'redis' ? 'fresh#1 later#1 lost#2' : 'lost#2 later#1 fresh#1');
      },
      { retryAfterSeconds: 60 },
    );
  });

  it('reserveAny: takes a queue that appears after the worker started', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'first', 0);
      expect((await driver.reserveAny!())?.payload).toBe('first');
      expect(await driver.reserveAny!()).toBeUndefined();
      await driver.push('reports', 'new queue', 0);
      expect((await driver.reserveAny!())?.payload, 'a queue pushed to after the first claim').toBe('new queue');
    });
  });

  it('pushMany queues every job in order, the delayed ones when they are due', async () => {
    await withQueue(kind, async ({ driver, clock }) => {
      clock.freeze();
      await driver.pushMany!([
        { queue: 'default', payload: 'a', delaySeconds: 0 },
        { queue: 'mail', payload: 'b', delaySeconds: 0 },
        { queue: 'default', payload: 'later', delaySeconds: 60 },
        { queue: 'default', payload: 'c', delaySeconds: 0 },
      ]);
      expect(await driver.queues()).toEqual(['default', 'mail']);
      expect(await driver.size('default')).toBe(3);
      expect(await driver.size('mail')).toBe(1);
      if (driver.counts) expect(await driver.counts('default')).toEqual({ ready: 2, delayed: 1, reserved: 0 });
      expect((await driver.reserve(['default']))?.payload).toBe('a');
      expect((await driver.reserve(['default']))?.payload).toBe('c');
      expect(await driver.reserve(['default'])).toBeUndefined();
      clock.travel({ seconds: 61 });
      expect((await driver.reserve(['default']))?.payload).toBe('later');
      expect((await driver.reserve(['mail']))?.payload).toBe('b');
      await driver.pushMany!([]);
    });
  });

  it('keeps failed jobs, newest first; prunes, forgets and flushes them', async () => {
    await withQueue(kind, async ({ failed }) => {
      const base = { connection: 'database', queue: 'default', job: 'test.job', payload: '{}', exception: 'Error: boom' };
      await failed.record({ ...base, uuid: 'a', failedAt: 1000 });
      await failed.record({ ...base, uuid: 'b', failedAt: 2000 });
      await failed.record({ ...base, uuid: 'a', failedAt: 3000, exception: 'Error: again' });
      expect((await failed.all()).map((job) => job.uuid)).toEqual(['a', 'b']);
      expect((await failed.find('a'))?.exception).toBe('Error: again');
      expect(await failed.prune(2500)).toBe(1);
      expect(await failed.forget('a')).toBe(true);
      expect(await failed.forget('a')).toBe(false);
      await failed.record({ ...base, uuid: 'c', failedAt: 4000 });
      expect(await failed.flush()).toBe(1);
      expect(await failed.all()).toEqual([]);
    });
  });

  it('removes a failed job only while it is the one that was read: the same id with another failedAt, payload or exception stays', async () => {
    await withQueue(kind, async ({ failed }) => {
      const store = failed as FailedJobStore & { forgetIfUnchanged(job: FailedJob): Promise<boolean> };
      const read: FailedJob = { uuid: 'a', connection: 'database', queue: 'default', job: 'test.job', payload: '{"availableAt":1}', exception: 'Error: boom', failedAt: 1000 };
      await store.record(read);
      for (const written of [{ failedAt: 1001 }, { payload: '{"availableAt":2}' }, { exception: 'Error: again' }]) {
        await store.record({ ...read, ...written });
        expect(await store.forgetIfUnchanged(read)).toBe(false);
        expect(await store.find('a')).toEqual({ ...read, ...written });
      }
      await store.record(read);
      expect(await store.forgetIfUnchanged({ ...read, uuid: 'other' })).toBe(false);
      expect(await store.forgetIfUnchanged(read)).toBe(true);
      expect(await store.find('a')).toBeUndefined();
      expect(await store.forgetIfUnchanged(read)).toBe(false);
    });
  });
});

describe('the memory queue driver, asked to clear a long queue', () => {
  it('compacts in place, without spreading every entry into one call', async () => {
    const driver = new MemoryQueueDriver();
    for (let i = 0; i < 250_000; i++) await driver.push('b', 'x', 0);
    for (let i = 0; i < 5; i++) await driver.push('a', 'x', 0);
    expect(await driver.clear('a')).toBe(5);
    expect(await driver.size('b')).toBe(250_000);
  });
});

describe('the redis queue driver, asked to clear a queue named like a key of another queue', () => {
  it.skipIf(!queueKinds.includes('redis'))('refuses x:delayed and x:reserved, and touches nothing', async () => {
    await withQueue('redis', async ({ driver }) => {
      await driver.push('x', 'a', 60);
      await expect(driver.clear!('x:delayed')).rejects.toThrow(/ends in ":delayed"/);
      await expect(driver.clear!('x:reserved')).rejects.toThrow(/ends in ":reserved"/);
      expect(await driver.size('x')).toBe(1);
    });
  });
});

describe.each(queueKinds)('the %s queue driver, given a delay it cannot hold', (kind) => {
  const refused: [label: string, delay: number][] = [
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['one above the longest', MAX_DELAY_SECONDS + 1],
    ['the string "5"', '5' as unknown as number],
    ['an object without a prototype', Object.create(null) as number],
  ];

  it.each(refused)('refuses push with %s and queues nothing', async (_label, delay) => {
    await withQueue(kind, async ({ driver }) => {
      await expect(driver.push('default', 'a', delay)).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it.each(refused)('refuses pushMany with %s in the last entry and queues none', async (_label, delay) => {
    await withQueue(kind, async ({ driver }) => {
      await expect(
        driver.pushMany!([
          { queue: 'default', payload: 'ok', delaySeconds: 0 },
          { queue: 'default', payload: 'bad', delaySeconds: delay },
        ]),
      ).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it.each(refused)('refuses release with %s and keeps the claim', async (_label, delay) => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      await expect(driver.release(job, delay)).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(1);
      expect(await driver.ack(job)).toBe(true);
    });
  });

  it.each(refused)('refuses ack with a successor delayed by %s and keeps the claim', async (_label, delay) => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      await expect(driver.ack(job, [{ queue: 'default', payload: 'next', delaySeconds: delay }])).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(1);
      expect(await driver.ack(job)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('names a refused value by its type, never by its text', async () => {
    await withQueue(kind, async ({ driver }) => {
      const error = await driver.push('default', 'a', 'a\nsecret' as unknown as number).catch((thrown: unknown) => thrown as Error);
      expect((error as Error).message).toBe(`A delay must be a finite number of seconds up to ${MAX_DELAY_SECONDS}, not a value of type string.`);
    });
  });

  it('refuses an invalid delay on release and ack even when the claim is no longer held (a bug in the caller is loud)', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;
      expect(await driver.ack(job)).toBe(true);
      await expect(driver.release(job, Number.NaN)).rejects.toBeInstanceOf(QueueError);
      await expect(driver.ack(job, [{ queue: 'default', payload: 'next', delaySeconds: Number.NaN }])).rejects.toBeInstanceOf(QueueError);
    });
  });

  it('accepts the longest delay, and a negative one, even -1e20, which is due at once', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'far', MAX_DELAY_SECONDS);
      await driver.push('default', 'past', -5);
      await driver.push('default', 'long ago', -1e20);
      expect(await driver.size('default')).toBe(3);
      expect([(await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload]).toEqual(['past', 'long ago']);
      expect(await driver.reserve(['default'])).toBeUndefined();
    });
  });
});

describe.each(databaseKindsAndMysql)('the database queue driver on %s, in a transaction', (kind) => {
  it('queues a job dispatched in a transaction only with its commit — and not at all after a rollback', async () => {
    await withQueue(kind, async ({ driver, connections, target }) => {
      const db = connections!.get();
      const database = driver as DatabaseQueueDriver;
      // A second process's view: its own connections.
      const other = databaseConnections(connectionOptions(target as Exclude<typeof target, { kind: 'memory' }>));
      const outside = new DatabaseQueueDriver({ db: other.get(), driver: kind }, { retryAfterSeconds: 90 });
      try {
        await db
          .transaction()
          .execute(async (trx) => {
            await database.using(trx).push('default', 'rolled back', 0);
            throw new Error('rollback');
          })
          .catch(() => {});
        expect(await outside.size('default')).toBe(0);

        let seenBeforeCommit = -1;
        await db.transaction().execute(async (trx) => {
          await database.using(trx).push('default', 'committed', 0);
          // SQLite has one writer: the other connection reads the last committed state (WAL).
          seenBeforeCommit = await outside.size('default');
        });
        expect(seenBeforeCommit).toBe(0);
        expect((await outside.reserve(['default']))?.payload).toBe('committed');
      } finally {
        await other.destroy();
      }
    });
  });

  it('hands a chain on in one transaction: when queuing the next job fails, the job stays claimed (and runs again)', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      const db = connections!.get();
      // The next job cannot be inserted — a failure between the acknowledgement and the hand-off. (A driver on MySQL refuses a table with a trigger at its first use: it has made that check already.)
      await driver.size('default');
      await refuseExplode(db, kind);
      await driver.push('default', 'first', 0);
      const job = (await driver.reserve(['default']))!;
      await expect(driver.ack(job, [{ queue: 'default', payload: 'explode', delaySeconds: 0 }])).rejects.toThrow(/refused/);
      // Not acknowledged: still there, still claimed — after retryAfterSeconds it runs again and hands on then.
      const { rows } = await sql<{ payload: string; reserved_at: unknown }>`select payload, reserved_at from jobs`.execute(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.payload).toBe('first');
      expect(rows[0]!.reserved_at).not.toBeNull();
    });
  });

  it('refuses a successor with a bad delay before it acknowledges, inside the transaction of an app: the job stays claimed', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      const db = connections!.get();
      await driver.push('default', 'first', 0);
      const job = (await driver.reserve(['default']))!;
      await db.transaction().execute(async (trx) => {
        await expect((driver as DatabaseQueueDriver).using(trx).ack(job, [{ queue: 'default', payload: 'next', delaySeconds: Number.NaN }])).rejects.toBeInstanceOf(QueueError);
        const { rows } = await sql<{ payload: string; reserved_at: unknown }>`select payload, reserved_at from jobs`.execute(trx);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.payload).toBe('first');
        expect(rows[0]!.reserved_at).not.toBeNull();
      });
    });
  });

  it('pushMany writes a thousand jobs in as few statements as the parameter limit allows, and each can be claimed', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      let statements = 0;
      const counting = connections!.get().withPlugin({
        transformQuery: ({ node }) => (statements++, node),
        transformResult: async ({ result }) => result,
      });
      const driver = new DatabaseQueueDriver({ db: counting, driver: kind }, { retryAfterSeconds: 90, clock });
      // The first statement of a driver on MySQL checks the shape of its table: not one of pushMany's.
      await driver.size('default');
      const entries = Array.from({ length: 1200 }, (_, n) => ({ queue: 'default', payload: `job ${n}`, delaySeconds: 0 }));
      statements = 0;
      await driver.pushMany(entries);
      expect(statements, 'statements of pushMany(1200)').toBe(Math.ceil(1200 / Math.floor(PARAMETER_LIMIT[kind] / 4)));
      expect(await driver.size('default')).toBe(1200);
      const seen = new Set<string>();
      for (let job = await driver.reserve(['default']); job; job = await driver.reserve(['default'])) seen.add(job.payload);
      expect(seen.size).toBe(1200);
    });
  });

  describe('pushMany over more rows than one statement binds', () => {
    // Four values a row: enough rows for a second statement.
    const rows = Math.floor(PARAMETER_LIMIT[kind] / 4) + 10;
    const entries = (last = `job ${rows - 1}`) => Array.from({ length: rows }, (_, n) => ({ queue: 'default', payload: n === rows - 1 ? last : `job ${n}`, delaySeconds: 0 }));

    it('refuses a bad delay in the last entry before the first statement, inside the transaction of an app', async () => {
      await withQueue(kind, async ({ driver, connections }) => {
        const bad = entries().map((entry, n) => (n === rows - 1 ? { ...entry, delaySeconds: Number.NaN } : entry));
        await connections!.get().transaction().execute(async (trx) => {
          await expect((driver as DatabaseQueueDriver).using(trx).pushMany(bad)).rejects.toBeInstanceOf(QueueError);
          const { rows: counted } = await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(trx);
          expect(Number(counted[0]!.n)).toBe(0);
        });
      });
    });

    it('uses a second statement and leaves no job when the second fails — without a transaction', async () => {
      await withQueue(kind, async ({ connections, clock }) => {
        const db = connections!.get();
        const driver = new DatabaseQueueDriver({ db, driver: kind }, { retryAfterSeconds: 90, clock });
        await driver.size('default');
        await refuseExplode(db, kind);
        await expect(driver.pushMany(entries('explode'))).rejects.toThrow(/refused/);
        expect(await driver.size('default')).toBe(0);
        await driver.pushMany(entries());
        expect(await driver.size('default')).toBe(rows);
      });
    });

    it('leaves no job when the second statement fails, through the connection an app hands the driver (its own transaction())', async () => {
      await withQueue(kind, async ({ connections, clock }) => {
        const db = connections!.get();
        const driver = new DatabaseQueueDriver(
          { db, driver: kind, transaction: (work) => connections!.transaction(() => work()), inTransaction: () => connections!.inTransaction() },
          { retryAfterSeconds: 90, clock },
        );
        await driver.size('default');
        await refuseExplode(db, kind);
        await expect(driver.pushMany(entries('explode'))).rejects.toThrow(/refused/);
        expect(await driver.size('default')).toBe(0);
      });
    });

    it('is part of the transaction it writes into: a rollback leaves none', async () => {
      await withQueue(kind, async ({ driver, connections }) => {
        const db = connections!.get();
        const database = driver as DatabaseQueueDriver;
        await db
          .transaction()
          .execute(async (trx) => {
            await database.using(trx).pushMany(entries());
            expect(await database.using(trx).size('default')).toBe(rows);
            throw new Error('rollback');
          })
          .catch(() => {});
        expect(await database.size('default')).toBe(0);
        await db.transaction().execute((trx) => database.using(trx).pushMany(entries()));
        expect(await database.size('default')).toBe(rows);
      });
    });
  });

  it('reserveAny asks the database once per round, whatever the number of queues', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      let statements = 0;
      const counting = connections!.get().withPlugin({
        transformQuery: ({ node }) => (statements++, node),
        transformResult: async ({ result }) => result,
      });
      const driver = new DatabaseQueueDriver({ db: counting, driver: kind }, { retryAfterSeconds: 90, clock });
      for (const queue of ['default', 'mail', 'reports']) await driver.push(queue, 'later', 60);
      statements = 0;
      expect(await driver.reserveAny()).toBeUndefined();
      // MySQL has no `update … where id = (select …)` on the table it changes: a claim there is a locking select for an expired claim, one for a due job, and the write — an idle round is the two selects.
      expect(statements, 'statements of an idle round of reserveAny').toBe(kind === 'mysql' ? 2 : 1);
      statements = 0;
      expect(await driver.reserve(['default', 'mail', 'reports'])).toBeUndefined();
      expect(statements, 'statements of an idle round of reserve — one per queue').toBe(3);
    });
  });

  it('reserveAny claims through the index of the fair claim — no sort, no scan of every due job (EXPLAIN)', async () => {
    await withQueue(kind, async ({ connections, driver }) => {
      if (kind === 'mysql') {
        // Rows to plan for, and statistics that know them: on an empty table the optimizer reads nothing and may name no index.
        await driver.pushMany!(Array.from({ length: 300 }, (_, n) => ({ queue: n % 2 === 0 ? 'default' : 'mail', payload: `job ${n}`, delaySeconds: n % 3 })));
        await sql`analyze table jobs`.execute(connections!.get());
        const statements = [...claimSelectStatements(sql, { now: 2_000_000, expired: 1_000_000, except: [] }), ...claimSelectStatements(sql, { now: 2_000_000, expired: 1_000_000, except: ['mail'] })];
        expect(statements).toHaveLength(4);
        for (const statement of statements) {
          const { rows } = await sql<{ 'EXPLAIN': string }>`explain format=json ${statement}`.execute(connections!.get());
          const plan = JSON.stringify(JSON.parse(String(Object.values(rows[0]!)[0])));
          expect(plan, `walks ${FAIR_CLAIM_INDEX}: ${plan}`).toContain(`"key":"${FAIR_CLAIM_INDEX}"`);
          expect(plan, `no sort: ${plan}`).not.toContain('"using_filesort":true');
          expect(plan, `no full scan: ${plan}`).not.toContain('"access_type":"ALL"');
        }
        return;
      }
      const claim = claimAnyStatement(sql, kind, { now: 2_000_000, expired: 1_000_000, except: [] });
      const plan =
        kind === 'sqlite'
          ? (await sql<{ detail: string }>`explain query plan ${claim}`.execute(connections!.get())).rows.map((row) => row.detail).join(' | ')
          : await connections!
              .get()
              .transaction()
              .execute(async (trx) => {
                // An empty table is read whole by Postgres anyway: without sequential scans the plan shows which index it would walk.
                await sql`set local enable_seqscan = off`.execute(trx);
                return (await sql<{ 'QUERY PLAN': string }>`explain ${claim}`.execute(trx)).rows.map((row) => row['QUERY PLAN'].trim()).join(' | ');
              });
      expect(plan.split(FAIR_CLAIM_INDEX).length - 1, `both subqueries walk ${FAIR_CLAIM_INDEX}: ${plan}`).toBe(2);
      expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/TEMP B-TREE|Sort|SCAN jobs|Seq Scan/);
      // Postgres: each subquery locks the row it found, skipping rows other workers are claiming (FOR UPDATE SKIP LOCKED).
      if (kind === 'pgsql') expect(plan.split('LockRows').length - 1, `both subqueries lock their row: ${plan}`).toBe(2);
    });
  });

  it('stores times as whole milliseconds (node:sqlite binds numbers as REAL)', async () => {
    await withQueue(kind, async ({ driver, connections, clock }) => {
      clock.freeze(1_790_000_000_123);
      await driver.push('default', 'a', 1.5);
      const job = (await driver.reserve(['default'])) as ReservedJob | undefined;
      expect(job).toBeUndefined();
      const { rows } = await sql<{ available_at: unknown; typeof?: string }>`select available_at from jobs`.execute(connections!.get());
      expect(String(rows[0]!.available_at)).toBe('1790000001623');
    });
  });
});

/** The plan of `statement` as the database reports it — on Postgres without sequential scans, so an empty table shows the index it would walk. */
async function planOf(connections: NonNullable<QueueUnderTest['connections']>, kind: 'sqlite' | 'pgsql', statement: { compile: unknown }): Promise<string> {
  const claim = statement as ReturnType<typeof claimAnyStatement>;
  if (kind === 'sqlite') return (await sql<{ detail: string }>`explain query plan ${claim}`.execute(connections.get())).rows.map((row) => row.detail).join(' | ');
  return connections
    .get()
    .transaction()
    .execute(async (trx) => {
      await sql`set local enable_seqscan = off`.execute(trx);
      return (await sql<{ 'QUERY PLAN': string }>`explain ${claim}`.execute(trx)).rows.map((row) => row['QUERY PLAN'].trim()).join(' | ');
    });
}

describe.each(databaseKinds)('the database queue driver on %s, with a priority column', (kind) => {
  const open = (connections: NonNullable<QueueUnderTest['connections']>, clock?: QueueUnderTest['clock']) =>
    new DatabaseQueueDriver({ db: connections.get(), driver: kind, hasPriority: (through) => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer', through) }, { retryAfterSeconds: 90, ...(clock ? { clock } : {}) });

  it('stores the priority of a job, 0 when it has none', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      await driver.push('default', 'plain', 0);
      await driver.push('default', 'urgent', 0, { priority: -7 });
      await driver.pushMany!([{ queue: 'default', payload: 'many', delaySeconds: 0, priority: 9 }]);
      const { rows } = await sql<{ payload: string; priority: number | string }>`select payload, priority from jobs order by id`.execute(connections!.get());
      expect(rows.map((row) => [row.payload, Number(row.priority)])).toEqual([['plain', 0], ['urgent', -7], ['many', 9]]);
    });
  });

  it('refuses a priority that is not a whole number from -1000 to 1000 before any SQL', async () => {
    await withQueue(kind, async ({ driver }) => {
      for (const priority of [1.5, 1001, -1001, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(driver.push('default', 'a', 0, { priority })).rejects.toBeInstanceOf(QueueError);
        await expect(driver.pushMany!([{ queue: 'default', payload: 'a', delaySeconds: 0 }, { queue: 'default', payload: 'b', delaySeconds: 0, priority }])).rejects.toBeInstanceOf(QueueError);
      }
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('takes the priority of the entries ack(job, next) queues, and refuses a bad one before it acknowledges', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'seed', 0);
      const seed = (await driver.reserve(['default']))!;
      await expect(driver.ack(seed, [{ queue: 'default', payload: 'bad', delaySeconds: 0, priority: 5000 }])).rejects.toBeInstanceOf(QueueError);
      expect(await driver.counts?.('default')).toEqual({ ready: 0, delayed: 0, reserved: 1 });
      expect(await driver.ack(seed, [{ queue: 'default', payload: 'next', delaySeconds: 0, priority: -1 }])).toBe(true);
      expect((await driver.reserve(['default']))?.payload).toBe('next');
    });
  });

  it('writes pushMany in as few statements as five bound values a row allow', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      let statements = 0;
      const counting = connections!.get().withPlugin({
        transformQuery: ({ node }) => (statements++, node),
        transformResult: async ({ result }) => result,
      });
      const driver = new DatabaseQueueDriver({ db: counting, driver: kind, hasPriority: async () => true }, { retryAfterSeconds: 90, clock });
      const size = Math.floor(PARAMETER_LIMIT[kind] / 5);
      // One row more than a statement binds: a second statement, and the boundary row keeps its priority.
      const rows = size + 1;
      const entries = Array.from({ length: rows }, (_, n) => ({ queue: 'default', payload: `job ${n}`, delaySeconds: 0, ...(n === rows - 1 ? { priority: -3 } : {}) }));
      statements = 0;
      await driver.pushMany(entries);
      expect(statements, 'statements of pushMany').toBe(2);
      expect(await driver.size('default')).toBe(rows);
      expect((await driver.reserve(['default']))?.payload).toBe(`job ${rows - 1}`);
      expect((await driver.reserve(['default']))?.payload).toBe('job 0');
    });
  });

  it('leaves no job when the second statement of pushMany fails, and checks the priorities before the first', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      const db = connections!.get();
      await refuseExplode(db, kind);
      const driver = open(connections!, clock);
      const size = Math.floor(PARAMETER_LIMIT[kind] / 5);
      const entries = (last: string) => Array.from({ length: size + 5 }, (_, n) => ({ queue: 'default', payload: n === size + 4 ? last : `job ${n}`, delaySeconds: 0, priority: n % 3 }));
      await expect(driver.pushMany(entries('explode'))).rejects.toThrow(/refused/);
      expect(await driver.size('default')).toBe(0);
      const bad = entries('last').map((entry, n) => (n === size + 4 ? { ...entry, priority: 2000 } : entry));
      await expect(driver.pushMany(bad)).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(0);
    });
  });

  /** A table whose backlog is not due: many delayed jobs of one priority, a few due ones of others, in two queues. */
  const withBacklog = async (driver: QueueUnderTest['driver'], connections: NonNullable<QueueUnderTest['connections']>, backlog = 100_000) => {
    await driver.pushMany!(Array.from({ length: backlog }, () => ({ queue: 'a', payload: 'x', delaySeconds: 3600, priority: 0 })));
    // Due jobs enough that a plan which reads a queue's due jobs and filters by priority costs more than the seek on priority.
    await driver.pushMany!(Array.from({ length: 50_000 }, () => ({ queue: 'a', payload: 'x', delaySeconds: 0, priority: 5 })));
    // …and an urgent one behind them in due time: a plan that reads a queue's due jobs in that order and filters by priority reads all of them first.
    await driver.pushMany!([
      { queue: 'a', payload: 'urgent', delaySeconds: 0, priority: -3 },
      { queue: 'a', payload: 'due 5', delaySeconds: 0, priority: 5 },
      { queue: 'b', payload: 'due 7', delaySeconds: 0, priority: 7 },
      { queue: 'b', payload: 'later 9', delaySeconds: 60, priority: -9 },
    ]);
    if (kind === 'pgsql') await sql`analyze jobs`.execute(connections.get());
  };
  const NOW = Date.now() + 1000;
  /** Postgres: the pages the plan touched — a node's count includes its children's (a seek reads a few pages; a scan of the 20000 delayed jobs about a hundred). */
  const pages = (root: any): number => (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0);
  /** Postgres: the index conditions of every index node of the head index. */
  const headConditions = (node: any): string[] => [...(node['Index Name'] === PRIORITY_HEAD_INDEX && node['Index Cond'] ? [String(node['Index Cond'])] : []), ...(node.Plans ?? []).flatMap((child: any) => headConditions(child))];
  const analyzed = (connections: NonNullable<QueueUnderTest['connections']>, statement: unknown) =>
    connections
      .get()
      .transaction()
      .execute(async (trx) => {
        await sql`set local enable_seqscan = off`.execute(trx);
        const { rows } = await sql<{ 'QUERY PLAN': any }>`explain (analyze, buffers, format json) ${statement as ReturnType<typeof claimAnyStatement>}`.execute(trx);
        const plan = rows[0]!['QUERY PLAN'];
        return (typeof plan === 'string' ? JSON.parse(plan) : plan)[0].Plan;
      });

  const HEAD = PRIORITY_HEAD_INDEX;
  const OLD = 'jobs_queue_reserved_at_available_at_index';
  const seeks = (plan: string[]) => {
    const counts: Record<string, number> = {};
    for (const line of plan.filter((detail) => detail.startsWith('SEARCH jobs'))) {
      const seek = line.replace('SEARCH jobs ', '').replace('USING COVERING INDEX ', 'USING INDEX ').replace('USING INDEX ', '');
      counts[seek] = (counts[seek] ?? 0) + 1;
    }
    return counts;
  };
  // Every seek of a pick, counted: the only seeks that are not bounded on every column they could use are the minimum of the queues, the next
  // queue, the first priority and the next one (each one row), and the ranges of the claims that ran out. A seek that lost a bound shows here.
  const ANY = {
    'jobs_reserved_at_available_at_id_index (reserved_at<?)': 1,
    [HEAD]: 1,
    [`${HEAD} (queue>?)`]: 1,
    [`${OLD} (queue=? AND reserved_at=?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=? AND priority>?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=? AND priority=?)`]: 2,
    'USING INTEGER PRIMARY KEY (rowid=?)': 2,
  };
  const RESERVE = {
    [`${OLD} (queue=? AND reserved_at=?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=? AND priority>?)`]: 2,
    [`${HEAD} (queue=? AND reserved_at=? AND priority=?)`]: 2,
    'USING INTEGER PRIMARY KEY (rowid=?)': 2,
    [`${HEAD} (queue=? AND reserved_at<?)`]: 17,
  };

  it.each([
    ['reserve', (now: number, expired: number) => pickQueueStatement(sql, kind, { queue: 'a', now, expired }), RESERVE],
    ['reserveAny', (now: number, expired: number) => pickAnyStatement(sql, kind, { now, expired, except: [] }), ANY],
    ['reserveAny with except', (now: number, expired: number) => pickAnyStatement(sql, kind, { now, expired, except: ['z'] }), ANY],
  ])('picks for %s through seeks — no sort, no scan, and none of the delayed jobs read, however many there are (EXPLAIN)', async (_name, statement, expected) => {
    await withQueue(kind, async ({ driver, connections }) => {
      await withBacklog(driver, connections!);
      // Postgres plans the NULL lane of a column that cannot be NULL as an empty result under a sort of nothing: that is no sort of jobs.
      const plan = (await planOf(connections!, kind, statement(NOW, 1_000_000))).replace(/->\s+Sort\s+\(cost=[^)]*rows=0 width=0\) \| Sort Key: [^|]*\| ->\s+Result\s+\(cost=0\.00\.\.0\.00 rows=0 width=0\) \| One-Time Filter: false/g, '');
      // Postgres may walk the older index for one head and sort a single row (`Incremental Sort` under a `Limit`): the pages below bound that work.
      expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(kind === 'sqlite' ? /TEMP B-TREE|Sort|SCAN jobs/ : /->\s+Sort\s|Seq Scan/);
      if (kind === 'sqlite') {
        const rows = (await sql<{ detail: string }>`explain query plan ${statement(NOW, 1_000_000)}`.execute(connections!.get())).rows.map((row) => row.detail);
        const found = seeks(rows);
        // The planner may read the first expired range through either index of its table.
        for (const key of Object.keys(found)) if (key.startsWith('jobs_reserved_at_available_at_id_index')) found['jobs_reserved_at_available_at_id_index (reserved_at<?)'] = found[key]!;
        expect(found, `the seeks of the plan: ${rows.join(' | ')}`).toEqual(expected);
        return;
      }
      const root = await analyzed(connections!, statement(NOW, 1_000_000));
      expect(pages(root), `pages read while 100000 delayed and 50000 due jobs wait: ${JSON.stringify(root).slice(0, 2000)}`).toBeLessThan(80);
      // The head seek is a seek of the head index that bounds the priority; no older index can answer it in order, so no plan reads a queue's due or delayed jobs for it.
      const heads = headConditions(root);
      expect(heads.some((cond) => /priority (=|IS NULL|>=)/.test(cond)), `a seek of the head index that bounds the priority: ${heads.join(' ; ')}`).toBe(true);
    });
  });

  it('claims one picked job on Postgres with the whole condition on the locking level (EXPLAIN)', async () => {
    await withQueue(kind, async ({ connections }) => {
      if (kind !== 'pgsql') return;
      const plan = await planOf(connections!, kind, claimByIdStatement(sql, { id: 1, now: 2_000_000, expired: 1_000_000 }));
      expect(plan.split('LockRows').length - 1, `the subquery locks its row: ${plan}`).toBe(1);
      expect(plan, `the row by its key: ${plan}`).not.toMatch(/Seq Scan/);
    });
  });

  it('picks the right jobs through the seeks: the head of each queue by priority, with a backlog of delayed jobs', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      const driver = open(connections!, clock);
      await withBacklog(driver, connections!, 3000);
      // Queue a: its head is the urgent job, behind thousands of due jobs of priority 5 and delayed ones of 0. Queue b: priority -9 is delayed, so 7.
      expect((await driver.reserveAny())?.payload).toBe('urgent');
      expect((await driver.reserve(['b']))?.payload).toBe('due 7');
      clock.travel({ seconds: 61 });
      expect((await driver.reserve(['b']))?.payload).toBe('later 9');
    });
  });

  it('takes the new job of a small number ahead of a large backlog of big numbers in the same queue', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      const driver = open(connections!, clock);
      await driver.pushMany(Array.from({ length: 3000 }, (_, n) => ({ queue: 'a', payload: `old ${n}`, delaySeconds: 0, priority: 500 })));
      await driver.push('a', 'new', 0, { priority: -1 });
      expect((await driver.reserveAny())?.payload).toBe('new');
      expect((await driver.reserveAny())?.payload).toBe('old 0');
      expect((await driver.reserve(['a']))?.payload).toBe('old 1');
    });
  });

  it('never hands one job to two workers, and no claim comes back empty while a job waits: as many claims as jobs, all of them find one', async () => {
    await withQueue(kind, async ({ driver, target }) => {
      const queues = ['a', 'b', 'c'];
      const workerCount = 8;
      const perWorker = 12;
      await driver.pushMany!(Array.from({ length: workerCount * perWorker }, (_, n) => ({ queue: queues[n % 3]!, payload: `job ${n}`, delaySeconds: 0, ...(n % 4 === 0 ? { priority: (n % 7) - 3 } : {}) })));
      const workers = Array.from({ length: workerCount }, () => {
        const connections = databaseConnections(connectionOptions(target as SharedTarget));
        return { connections, driver: open(connections) };
      });
      try {
        // Exactly as many claims as there are jobs: at any moment the claims in flight of the others hold fewer jobs than are left,
        // so every claim has a free job to find, whatever the workers chose before. A claim that comes back empty is a lost job.
        const taken = await Promise.all(
          workers.map(async ({ driver: worker }, index) => {
            const mine: (string | undefined)[] = [];
            for (let claim = 0; claim < perWorker; claim += 1) mine.push((await (index % 2 === 0 ? worker.reserveAny() : worker.reserve(queues)))?.id);
            return mine;
          }),
        );
        const ids = taken.flat();
        expect(ids.filter((id) => id === undefined), 'claims that found no job while jobs waited').toEqual([]);
        expect(new Set(ids).size, 'a job was claimed twice').toBe(ids.length);
        expect(ids).toHaveLength(workerCount * perWorker);
        const { rows } = await sql<{ attempts: number | string }>`select attempts from jobs`.execute(workers[0]!.connections.get());
        expect(rows.every((row) => Number(row.attempts) === 1)).toBe(true);
      } finally {
        await Promise.all(workers.map(({ connections }) => connections.destroy()));
      }
    });
  });

  it('knows the column inside a transaction too: using(trx) takes the answer of the outer driver, and writes the priority', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      const database = driver as DatabaseQueueDriver;
      await connections!
        .get()
        .transaction()
        .execute(async (trx) => {
          const inside = database.using(trx);
          expect(await inside.priorities()).toBe(true);
          await inside.push('default', 'plain', 0);
          await inside.push('default', 'urgent', 0, { priority: -1 });
          expect((await inside.reserve(['default']))?.payload).toBe('urgent');
        });
    });
  });

  describe.runIf(kind === 'pgsql')('while another worker holds a job locked in a transaction that has not ended', () => {
    // The statements of two workers overlap: the first claim holds its row, the second must take what is left, and never wait or loop.
    const hold = async (connections: NonNullable<QueueUnderTest['connections']>, clock: QueueUnderTest['clock'], during: () => Promise<void>) => {
      const now = clock.now();
      await connections
        .get()
        .transaction()
        .execute(async (trx) => {
          const picked = (await pickAnyStatement(sql, kind, { now, expired: now - 90_000, except: [] }).execute(trx)).rows[0]!.id!;
          expect((await claimByIdStatement(sql, { id: picked, now, expired: now - 90_000 }).execute(trx)).rows).toHaveLength(1);
          await during();
        });
    };

    it('takes the head of another queue, which its claim did not lock', async () => {
      await withQueue(kind, async ({ connections, clock, target }) => {
        clock.freeze();
        const first = open(connections!, clock);
        await first.push('a', 'head of a', 0);
        clock.travel({ seconds: 1 });
        await first.push('b', 'head of b', 0);
        clock.travel({ seconds: 1 });
        await first.push('a', 'second of a', 0);
        const other = databaseConnections(connectionOptions(target as SharedTarget));
        try {
          const second = open(other, clock);
          await hold(connections!, clock, async () => {
            expect((await second.reserveAny())?.payload).toBe('head of b');
          });
        } finally {
          await other.destroy();
        }
      });
    });

    it('finds nothing, in a bounded number of statements, when the only job is the one that is locked', async () => {
      await withQueue(kind, async ({ connections, clock, target }) => {
        clock.freeze();
        const first = open(connections!, clock);
        await first.push('a', 'only job', 0);
        const other = databaseConnections(connectionOptions(target as SharedTarget));
        try {
          let statements = 0;
          const counting = other.get().withPlugin({
            transformQuery: ({ node }) => (statements++, node),
            transformResult: async ({ result }) => result,
          });
          const second = new DatabaseQueueDriver({ db: counting, driver: kind, hasPriority: async () => true }, { retryAfterSeconds: 90, clock });
          await hold(connections!, clock, async () => {
            statements = 0;
            expect(await second.reserveAny()).toBeUndefined();
            expect(await second.reserve(['a'])).toBeUndefined();
            expect(statements, 'statements of two claims that find only a locked job').toBeLessThanOrEqual(2 * 8);
          });
        } finally {
          await other.destroy();
        }
      });
    });

    it('still finds the job behind more locked jobs than it picks again for: the fallback claim chooses and locks one itself', async () => {
      await withQueue(kind, async ({ connections, clock, target }) => {
        clock.freeze();
        const first = open(connections!, clock);
        // As many jobs are held as a claim picks again, two more wait behind them.
        for (const label of [...Array.from({ length: PICK_ATTEMPTS }, (_, index) => `held ${index + 1}`), 'free 1', 'free 2']) {
          await first.push('a', label, 0);
          clock.travel({ seconds: 1 });
        }
        const other = databaseConnections(connectionOptions(target as SharedTarget));
        try {
          const second = open(other, clock);
          const now = clock.now();
          await connections!
            .get()
            .transaction()
            .execute(async (trx) => {
              for (let held = 0; held < PICK_ATTEMPTS; held += 1) {
                const id = (await pickAnyStatement(sql, kind, { now, expired: now - 90_000, except: [] }).execute(trx)).rows[0]!.id!;
                expect((await claimByIdStatement(sql, { id, now, expired: now - 90_000 }).execute(trx)).rows).toHaveLength(1);
              }
              const taken = [(await second.reserveAny())?.payload, (await second.reserve(['a']))?.payload];
              expect(taken.sort(), 'both claims found a free job').toEqual(['free 1', 'free 2']);
            });
        } finally {
          await other.destroy();
        }
      });
    });

    it('takes a job it excluded after another worker let it go without claiming it', async () => {
      await withQueue(kind, async ({ connections, clock, target }) => {
        clock.freeze();
        const first = open(connections!, clock);
        await first.push('a', 'only job', 0);
        const other = databaseConnections(connectionOptions(target as SharedTarget));
        try {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => (release = resolve));
          let locked!: () => void;
          const holding = new Promise<void>((resolve) => (locked = resolve));
          // Another worker holds the row locked, and ends without taking it.
          const lock = connections!
            .get()
            .transaction()
            .execute(async (trx) => {
              await sql`select id from jobs for update`.execute(trx);
              locked();
              await gate;
            });
          await holding;
          let statements = 0;
          const letting = other.get().withPlugin({
            transformQuery: ({ node }) => (statements++, node),
            // The result of the claim that found the job locked: the other worker lets go before this one picks again.
            transformResult: async ({ result }) => {
              if (statements === 2) {
                release();
                await lock;
              }
              return result;
            },
          });
          const second = new DatabaseQueueDriver({ db: letting, driver: kind, hasPriority: async () => true }, { retryAfterSeconds: 90, clock });
          expect((await second.reserveAny())?.payload).toBe('only job');
        } finally {
          await other.destroy();
        }
      });
    });

    it('claims by one statement that locks one row, through the index of the first migration, when the picks lost (EXPLAIN)', async () => {
      await withQueue(kind, async ({ driver, connections }) => {
        await withBacklog(driver, connections!);
        for (const queue of [undefined, 'a']) {
          const plan = await planOf(connections!, kind, claimFallbackStatement(sql, { ...(queue === undefined ? {} : { queue }), now: NOW, expired: 1_000_000 }));
          expect(plan.split('LockRows').length - 1, `both subqueries lock one row: ${plan}`).toBe(2);
          expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/Sort|Seq Scan/);
        }
        const plan = await planOf(connections!, kind, claimFallbackStatement(sql, { queue: 'a', now: NOW, expired: 1_000_000 }));
        expect(plan, `the queue's due job through the index of the first migration: ${plan}`).toContain('jobs_queue_reserved_at_available_at_index');
      });
    });

    it('takes the next job of the queue when the head is locked, in reserveAny and in reserve', async () => {
      await withQueue(kind, async ({ connections, clock, target }) => {
        clock.freeze();
        const first = open(connections!, clock);
        await first.push('a', 'head', 0);
        clock.travel({ seconds: 1 });
        await first.push('a', 'next', 0);
        clock.travel({ seconds: 1 });
        await first.push('a', 'last', 0);
        const other = databaseConnections(connectionOptions(target as SharedTarget));
        try {
          const second = open(other, clock);
          // The claim holds `head`; the other worker takes the job behind it, both ways.
          await hold(connections!, clock, async () => {
            expect((await second.reserveAny())?.payload).toBe('next');
            expect((await second.reserve(['a']))?.payload).toBe('last');
            expect(await second.reserve(['a'])).toBeUndefined();
          });
        } finally {
          await other.destroy();
        }
      });
    });
  });

  it('loads the column through the transaction the driver writes into: a query of the pool would wait for its lock', { timeout: 10_000 }, async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      await connections!
        .get()
        .transaction()
        .execute(async (trx) => {
          // A schema change in the transaction makes the metadata stale: the next load has to go through the transaction.
          await sql`create table scratch_notes (id integer)`.execute(trx);
          // It answers instead of waiting: the load went through the transaction. Taken during a schema change, the answer counts as no.
          expect(await (driver as DatabaseQueueDriver).using(trx).priorities()).toBe(false);
        });
    });
  });

  describe('with a nullable column priority of the app\'s own', () => {
    // The column an app made itself may allow NULL: such a job is claimed, after every job that has a number.
    const nullable = async (test: (driver: DatabaseQueueDriver, insert: (queue: string, payload: string, priority: number | null, reservedAt?: number, delaySeconds?: number) => Promise<void>) => Promise<void>) => {
      const queue = await queueUnderTest(kind, { priorities: false });
      try {
        await sql`alter table jobs add column priority integer`.execute(queue.connections!.get());
        const driver = open(queue.connections!, queue.clock);
        const insert = async (name: string, payload: string, priority: number | null, reservedAt?: number, delaySeconds = 0) => {
          const now = queue.clock.now();
          await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at, priority)
            values (${name}, ${payload}, ${reservedAt === undefined ? 0 : 1}, ${reservedAt === undefined ? null : sql`cast(${reservedAt} as bigint)`}, cast(${now + delaySeconds * 1000} as bigint), cast(${now} as bigint), ${priority})`.execute(queue.connections!.get());
        };
        expect(await driver.priorities()).toBe(true);
        await test(driver, insert);
      } finally {
        await queue.close();
      }
    };

    it('claims a job with NULL, after the jobs that have a number, in reserve and reserveAny', async () => {
      await nullable(async (driver, insert) => {
        await insert('a', 'null job', null);
        await insert('a', 'numbered 3', 3);
        await insert('b', 'only null', null);
        expect([(await driver.reserve(['a']))?.payload, (await driver.reserve(['a']))?.payload, (await driver.reserve(['a']))?.payload]).toEqual(['numbered 3', 'null job', undefined]);
        expect((await driver.reserveAny())?.payload).toBe('only null');
        expect(await driver.reserveAny()).toBeUndefined();
      });
    });

    it('claims the due NULL job of a queue whose numbered job is not due yet, and a due number before a due NULL job', async () => {
      await nullable(async (driver, insert) => {
        await insert('a', 'numbered 5, not due', 5, undefined, 60);
        await insert('a', 'null, due', null);
        await insert('b', 'numbered 1, not due', 1, undefined, 60);
        await insert('b', 'null, due', null);
        expect((await driver.reserve(['a']))?.payload).toBe('null, due');
        expect((await driver.reserveAny())?.payload).toBe('null, due');
        expect(await driver.reserveAny()).toBeUndefined();
        await insert('c', 'null, due first', null);
        await insert('c', 'numbered 9, due', 9);
        expect((await driver.reserveAny())?.payload).toBe('numbered 9, due');
        expect((await driver.reserveAny())?.payload).toBe('null, due first');
      });
    });

    it('takes a queue that holds only NULL jobs, and an expired claim with NULL, which competes after the numbers', async () => {
      await nullable(async (driver, insert) => {
        await insert('a', 'expired null claim', null, 1);
        await insert('a', 'due 9', 9);
        await insert('only-null', 'null', null);
        expect((await driver.reserve(['a']))?.payload).toBe('due 9');
        expect((await driver.reserve(['a']))?.payload).toBe('expired null claim');
        expect((await driver.reserveAny())?.payload).toBe('null');
        expect(await driver.reserveAny()).toBeUndefined();
      });
    });
  });

  it('does not remember a column a transaction added and rolled back: the answer is taken again afterwards', async () => {
    await withQueue(
      kind,
      async ({ driver, connections }) => {
        const database = driver as DatabaseQueueDriver;
        const seen: { inside?: boolean; pushed?: unknown } = {};
        // The app's own transaction (`connections.transaction()`), as a dispatch inside it runs: the driver's queries join it.
        await connections!
          .transaction(async () => {
            await sql`alter table jobs add column priority integer not null default 0`.execute(connections!.get());
            seen.inside = await database.priorities();
            seen.pushed = await database.push('default', 'prioritised', 0, { priority: 3 }).catch((error: unknown) => error);
            throw new Error('rollback');
          })
          .catch(() => {});
        // An answer the transaction's own column would give cannot be kept, so it counts as no column: a remembered `true` would fail every
        // claim and dispatch of this process after the rollback.
        expect(seen.inside, 'the answer inside a transaction that changes the schema').toBe(false);
        expect(seen.pushed).toBeInstanceOf(QueueError);
        expect(await database.priorities()).toBe(false);
        await database.push('default', 'plain', 0);
        expect((await database.reserveAny())?.payload).toBe('plain');
        await expect(database.push('default', 'again', 0, { priority: 1 })).rejects.toBeInstanceOf(QueueError);
      },
      { priorities: false },
    );
  });

  it('gives every caller that shares an answer that cannot be kept the answer no, so a claim outside the transaction runs without the column', async () => {
    await withQueue(
      kind,
      async ({ connections, clock }) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        // The question is pending while a claim starts; its answer says the column exists but may not stay.
        const driver = new DatabaseQueueDriver(
          {
            db: connections!.get(),
            driver: kind,
            hasPriority: async () => {
              await gate;
              return { found: true, keep: false };
            },
          },
          { retryAfterSeconds: 90, clock },
        );
        const asking = driver.priorities();
        await driver.pushMany([]);
        const claiming = driver.reserveAny().then((job) => job?.payload);
        const pushing = driver.push('default', 'plain', 0);
        release();
        expect(await asking).toBe(false);
        await pushing;
        // The claim ran without the column — on an error ('no such column') it would reject — and took the job if the push came first.
        const early = await claiming;
        expect([undefined, 'plain']).toContain(early);
        expect((await driver.reserveAny())?.payload).toBe(early === undefined ? 'plain' : undefined);
        await expect(driver.push('default', 'prioritised', 0, { priority: 1 })).rejects.toBeInstanceOf(QueueError);
      },
      { priorities: false },
    );
  });

  it('asks the connection once and keeps a yes or a no — but not a failed load', async () => {
    await withQueue(kind, async ({ connections }) => {
      const db = connections!.get();
      let asked = 0;
      let outage = true;
      const driver = new DatabaseQueueDriver(
        {
          db,
          driver: kind,
          hasPriority: async () => {
            asked++;
            if (outage) throw new Error('database unreachable');
            return true;
          },
        },
        { retryAfterSeconds: 90 },
      );
      await expect(driver.priorities()).rejects.toThrow(/unreachable/);
      await expect(driver.push('default', 'a', 0)).rejects.toThrow(/unreachable/);
      outage = false;
      asked = 0;
      expect(await driver.priorities()).toBe(true);
      await driver.push('default', 'a', 0, { priority: 1 });
      await driver.reserveAny();
      await driver.reserve(['default']);
      expect(asked, 'questions to the connection once the answer is known').toBe(1);
    });
  });

  it('claims and writes in the order of a table without priorities through a driver that does not know the column', async () => {
    await withQueue(kind, async ({ connections, clock }) => {
      const unaware = new DatabaseQueueDriver({ db: connections!.get(), driver: kind }, { retryAfterSeconds: 90, clock });
      const aware = open(connections!, clock);
      await aware.push('default', 'first', 0, { priority: 5 });
      await unaware.push('default', 'second', 0);
      await unaware.push('mail', 'other', 0);
      // The unaware one claims by arrival, the aware one by priority; both on the same rows.
      expect((await unaware.reserve(['default']))?.payload).toBe('first');
      expect((await aware.reserve(['default']))?.payload).toBe('second');
      expect((await unaware.reserveAny())?.payload).toBe('other');
    });
  });
});

describe.each(databaseKindsAndMysql)('the database queue driver on %s, with the jobs table of before the priority column', (kind) => {
  it('claims by arrival, says it does not order by priority, and its readiness columns are unchanged', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      expect(await driver.priorities?.()).toBe(false);
      await driver.push('default', 'a', 0);
      await driver.push('mail', 'b', 0);
      await driver.push('default', 'c', 0);
      expect((await driver.reserve(['default']))?.payload).toBe('a');
      expect((await driver.reserveAny!())?.payload).toBe('b');
      expect((await driver.reserveAny!())?.payload).toBe('c');
      const { rows } = await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(connections!.get());
      expect(Number(rows[0]!.n)).toBe(3);
    }, { priorities: false });
  });
});
