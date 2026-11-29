import { sql, type Connection } from '@marmeon/database';
import { tableHasColumn } from '@marmeon/database/internal';
import { describe, expect, it } from 'vitest';
import { connectionOptions, databaseConnections, databaseKinds, queueKinds, queueUnderTest, type QueueUnderTest, type SharedTarget } from '../__fixtures__/targets.ts';
import type { ReservedJob } from '../driver.ts';
import { MAX_DELAY_SECONDS, QueueError } from '../registry.ts';
import { claimAnyStatement, claimQueueStatement, DatabaseQueueDriver, FAIR_CLAIM_INDEX, PRIORITY_HEAD_INDEX, PRIORITY_QUEUE_INDEX } from './database.ts';

async function withQueue(kind: (typeof queueKinds)[number], test: (queue: QueueUnderTest) => Promise<void>, options: { retryAfterSeconds?: number; priorities?: boolean } = {}): Promise<void> {
  const queue = await queueUnderTest(kind, options);
  try {
    await test(queue);
  } finally {
    await queue.close();
  }
}

/** Whether a driver orders by priority: `priorities()` of a driver without it is `undefined`. */
const ORDERS_BY_PRIORITY: Record<(typeof queueKinds)[number], boolean | undefined> = { memory: true, sqlite: true, pgsql: true, redis: undefined };

/** The most values a statement binds, per database (the driver packs four to a row, five with the priority column). */
const PARAMETER_LIMIT = { sqlite: 32_766, pgsql: 65_535 } as const;

/** A trigger that refuses a job with the payload `explode`. */
async function refuseExplode(db: Connection<any>, kind: 'sqlite' | 'pgsql'): Promise<void> {
  if (kind === 'sqlite') {
    await sql`create trigger refuse before insert on jobs when new.payload = 'explode' begin select raise(abort, 'refused'); end`.execute(db);
  } else {
    await sql.raw(`create function refuse() returns trigger language plpgsql as $$ begin if new.payload = 'explode' then raise exception 'refused'; end if; return new; end $$`).execute(db);
    await sql`create trigger refuse before insert on jobs for each row execute function refuse()`.execute(db);
  }
}

// One suite, every driver: the contract a worker relies on.
describe.each(queueKinds)('the %s queue driver', (kind) => {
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
    const reserveAll = async (driver: QueueUnderTest['driver']) => labels([await driver.reserve(['default']), await driver.reserve(['default']), await driver.reserve(['default']), await driver.reserve(['default'])]);

    it('hands out the lowest priority first, and among equals the oldest', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', 'a', 0);
        await driver.push('default', 'b', 0, { priority: -2 });
        await driver.push('default', 'c', 0);
        await driver.push('default', 'd', 0, { priority: -2 });
        expect(await reserveAll(driver)).toEqual(['b', 'd', 'a', 'c']);
      });
    });

    it('takes the priority of the entries of pushMany', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.pushMany!([
          { queue: 'default', payload: 'a', delaySeconds: 0 },
          { queue: 'default', payload: 'b', delaySeconds: 0, priority: -2 },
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
          { queue: 'default', payload: 'b', delaySeconds: 0, priority: -2 },
          { queue: 'default', payload: 'c', delaySeconds: 0 },
          { queue: 'default', payload: 'd', delaySeconds: 0, priority: -2 },
        ]);
        expect(await reserveAll(driver)).toEqual(['b', 'd', 'a', 'c']);
      });
    });
  });

  describe.runIf(ORDERS_BY_PRIORITY[kind] === true)('that orders by priority within a queue only', () => {
    it('gives a queue by priority and still takes the queues in the order given', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', 'urgent', 0, { priority: -5 });
        await driver.push('mail', 'plain', 0);
        await driver.push('mail', 'late', 0, { priority: 5 });
        expect([(await driver.reserve(['mail', 'default']))?.payload, (await driver.reserve(['mail', 'default']))?.payload, (await driver.reserve(['mail', 'default']))?.payload]).toEqual(['plain', 'late', 'urgent']);
      });
    });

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
        await driver.push('default', 'delayed urgent', 30, { priority: -5 });
        await driver.push('default', 'now', 0);
        await driver.push('mail', 'delayed mail', 30, { priority: -5 });
        expect((await driver.reserve(['default']))?.payload).toBe('now');
        expect(await driver.reserve(['default'])).toBeUndefined();
        expect(await driver.reserveAny!()).toBeUndefined();
        clock.travel({ seconds: 30 });
        expect((await driver.reserveAny!())?.payload).toBe('delayed urgent');
        expect((await driver.reserve(['mail']))?.payload).toBe('delayed mail');
      });
    });

    it('keeps the priority of a job that is released', async () => {
      await withQueue(kind, async ({ driver }) => {
        await driver.push('default', 'urgent', 0, { priority: -2 });
        await driver.push('default', 'plain', 0);
        const urgent = (await driver.reserve(['default']))!;
        expect(urgent.payload).toBe('urgent');
        expect(await driver.release(urgent, 0)).toBe(true);
        expect((await driver.reserve(['default']))?.payload).toBe('urgent');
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

describe.each(databaseKinds)('the database queue driver on %s, in a transaction', (kind) => {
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
      // The next job cannot be inserted — a failure between the acknowledgement and the hand-off.
      if (kind === 'sqlite') {
        await sql`create trigger refuse before insert on jobs when new.payload = 'explode' begin select raise(abort, 'refused'); end`.execute(db);
      } else {
        await sql.raw(`create function refuse() returns trigger language plpgsql as $$ begin if new.payload = 'explode' then raise exception 'refused'; end if; return new; end $$`).execute(db);
        await sql`create trigger refuse before insert on jobs for each row execute function refuse()`.execute(db);
      }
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
        await refuseExplode(db, kind);
        const driver = new DatabaseQueueDriver({ db, driver: kind }, { retryAfterSeconds: 90, clock });
        await expect(driver.pushMany(entries('explode'))).rejects.toThrow(/refused/);
        expect(await driver.size('default')).toBe(0);
        await driver.pushMany(entries());
        expect(await driver.size('default')).toBe(rows);
      });
    });

    it('leaves no job when the second statement fails, through the connection an app hands the driver (its own transaction())', async () => {
      await withQueue(kind, async ({ connections, clock }) => {
        const db = connections!.get();
        await refuseExplode(db, kind);
        const driver = new DatabaseQueueDriver(
          { db, driver: kind, transaction: (work) => connections!.transaction(() => work()), inTransaction: () => connections!.inTransaction() },
          { retryAfterSeconds: 90, clock },
        );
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
      expect(statements, 'statements of an idle round of reserveAny').toBe(1);
      statements = 0;
      expect(await driver.reserve(['default', 'mail', 'reports'])).toBeUndefined();
      expect(statements, 'statements of an idle round of reserve — one per queue').toBe(3);
    });
  });

  it('reserveAny claims through the index of the fair claim — no sort, no scan of every due job (EXPLAIN)', async () => {
    await withQueue(kind, async ({ connections }) => {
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
    new DatabaseQueueDriver({ db: connections.get(), driver: kind, hasPriority: () => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer') }, { retryAfterSeconds: 90, ...(clock ? { clock } : {}) });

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

  it('claims a queue through the priority index — no sort, no scan of every job (EXPLAIN)', async () => {
    await withQueue(kind, async ({ connections }) => {
      const plan = await planOf(connections!, kind, claimQueueStatement(sql, kind, { queue: 'default', now: 2_000_000, expired: 1_000_000 }));
      expect(plan, `walks ${PRIORITY_QUEUE_INDEX}: ${plan}`).toContain(PRIORITY_QUEUE_INDEX);
      expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/TEMP B-TREE|Sort|SCAN jobs|Seq Scan/);
      if (kind === 'pgsql') expect(plan.split('LockRows').length - 1, `the subquery locks its row: ${plan}`).toBe(1);
    });
  });

  it('claims through the indexes in reserveAny, whatever the backlog — one seek per queue, no sort of the due jobs (EXPLAIN)', async () => {
    await withQueue(kind, async ({ driver, connections }) => {
      // A backlog the statement must not read: many jobs of large numbers in two queues, a few of small ones behind them.
      const backlog = Array.from({ length: 2000 }, (_, n) => ({ queue: n % 2 === 0 ? 'a' : 'b', payload: 'x', delaySeconds: 0, priority: 900 + (n % 50) }));
      await driver.pushMany!(backlog);
      if (kind === 'pgsql') await sql`analyze jobs`.execute(connections!.get());
      for (const except of [[], ['z']]) {
        const plan = await planOf(connections!, kind, claimAnyStatement(sql, kind, { now: 2_000_000_000_000, expired: 1_000_000, except, priority: true }));
        expect(plan.split(FAIR_CLAIM_INDEX).length - 1, `the expired claims walk ${FAIR_CLAIM_INDEX}: ${plan}`).toBe(1);
        expect(plan, `the heads walk ${PRIORITY_HEAD_INDEX}: ${plan}`).toContain(PRIORITY_HEAD_INDEX);
        expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/TEMP B-TREE|Sort|SCAN jobs|Seq Scan/);
        if (kind === 'pgsql') expect(plan.split('LockRows').length - 1, `both subqueries lock their row: ${plan}`).toBe(2);
      }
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

  it('never hands one job to two workers: concurrent claims of separate connections take every job once', async () => {
    await withQueue(kind, async ({ driver, target }) => {
      const queues = ['a', 'b', 'c'];
      await driver.pushMany!(Array.from({ length: 90 }, (_, n) => ({ queue: queues[n % 3]!, payload: `job ${n}`, delaySeconds: 0, ...(n % 4 === 0 ? { priority: (n % 7) - 3 } : {}) })));
      const workers = Array.from({ length: 6 }, () => {
        const connections = databaseConnections(connectionOptions(target as SharedTarget));
        return { connections, driver: open(connections) };
      });
      try {
        const taken = await Promise.all(
          workers.map(async ({ driver: worker }, index) => {
            const mine: string[] = [];
            // Half the workers claim per queue, half across all queues.
            for (let job = await (index % 2 === 0 ? worker.reserveAny() : worker.reserve(queues)); job; job = await (index % 2 === 0 ? worker.reserveAny() : worker.reserve(queues))) mine.push(job.id);
            return mine;
          }),
        );
        const ids = taken.flat();
        expect(new Set(ids).size, 'a job was claimed twice').toBe(ids.length);
        expect(ids).toHaveLength(90);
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

describe.each(databaseKinds)('the database queue driver on %s, with the jobs table of before the priority column', (kind) => {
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
