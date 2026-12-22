import { sql, type Connection } from '@marmeon/database';
import { tableHasColumn } from '@marmeon/database/internal';
import { describe, expect, it } from 'vitest';
import {
  connectionOptions,
  databaseConnections,
  databaseKindsAndMysql,
  openDriver,
  queueKinds,
  queueKindsAndMysql,
  queueUnderTest,
  type MysqlTarget,
  type QueueTarget,
  type QueueUnderTest,
  type SharedTarget,
} from '../__fixtures__/targets.ts';
import type { FailedJob, FailedJobStore, ReservedJob } from '../driver.ts';
import { MAX_DELAY_SECONDS, QueueError } from '../registry.ts';
import { MemoryQueueDriver } from './memory.ts';
import {
  beyondHeadsStatement,
  claimAnyStatement,
  claimByIdStatement,
  claimSelectStatements,
  claimFallbackStatement,
  DatabaseQueueDriver,
  expiredAnyStatement,
  expiredCandidateStatement,
  FAIR_CLAIM_INDEX,
  laneHeadStatement,
  lockPickedStatement,
  nextPriorityStatement,
  PICK_ATTEMPTS,
  type PickBounds,
  pickAnyStatement,
  pickQueueStatement,
  PRIORITY_HEAD_INDEX,
  QUEUE_DUE_INDEX,
  queueDueStatement,
  queueHeadsStatement,
  queueLevelStatement,
} from './database.ts';
import type { Transaction } from '@marmeon/database';

// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the contract suite, the settling and failed jobs of a `jobs` table (without the priority column unless a suite asks for it).
async function withQueue(
  kind: (typeof queueKindsAndMysql)[number],
  test: (queue: QueueUnderTest<QueueTarget | MysqlTarget>) => Promise<void>,
  options: { retryAfterSeconds?: number; priorities?: boolean } = {},
): Promise<void> {
  const queue = await queueUnderTest(kind, options);

  try {
    await test(queue);
  } finally {
    await queue.close();
  }
}

/** `withQueue` with a jobs table that has the column `priority`: on MySQL the default table has none. */
const withColumn: typeof withQueue = (kind, test, options = {}) => withQueue(kind, test, { priorities: true, ...options });

/** What `priorities()` answers: `undefined` for a driver without it (every driver of the suite has it), and `false` for MySQL, whose default table here has no column `priority`. */
const ORDERS_BY_PRIORITY: Record<(typeof queueKindsAndMysql)[number], boolean | undefined> = {
  memory: true,
  sqlite: true,
  pgsql: true,
  redis: true,
  mysql: false,
};

/** Whether a driver orders by priority once its table has the column: every driver does. */
const ORDERS_WITH_COLUMN: Record<(typeof queueKindsAndMysql)[number], boolean> = {
  memory: true,
  sqlite: true,
  pgsql: true,
  redis: true,
  mysql: true,
};

/** What a driver that orders by priority does among jobs of one priority: `due` takes the one that became due first (an expired claim by its time too), `list` is redis — see `docs/queues.md#priorities`. */
const ORDER_WITHIN_PRIORITY: Record<(typeof queueKindsAndMysql)[number], 'due' | 'list'> = {
  memory: 'due',
  sqlite: 'due',
  pgsql: 'due',
  redis: 'list',
  mysql: 'due',
};

/** The most values a statement binds, per database (the driver packs four to a row, five with the priority column). */
const PARAMETER_LIMIT = { sqlite: 32_766, pgsql: 65_535, mysql: 65_535 } as const;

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
 * Every table access in an `EXPLAIN FORMAT=TRADITIONAL` plan, whether any step sorts, and whether a loose index scan runs. MySQL 9 defaults `explain_format` to TREE, and its
 * `FORMAT=JSON` has a new schema without `key` and `using_filesort` that omits the tables the optimizer folds into constants while it plans; the traditional format is the same on 8.4 and 9.
 */
const accesses = (
  plan: readonly Record<string, unknown>[],
): { tables: { table: string; access: string; key: string | undefined }[]; sorts: boolean; groupBy: boolean } => {
  const extra = (row: Record<string, unknown>) => String(row.Extra ?? '');

  return {
    tables: plan
      .filter((row) => typeof row.table === 'string')
      .map((row) => ({
        table: String(row.table),
        access: String(row.type),
        key: typeof row.key === 'string' ? row.key : undefined,
      })),
    sorts: plan.some((row) => extra(row).includes('Using filesort')),
    groupBy: plan.some((row) => extra(row).includes('Using index for group-by')),
  };
};

const explainRows = async (connections: NonNullable<QueueUnderTest['connections']>, statement: unknown) =>
  (
    await sql<Record<string, unknown>>`explain format=traditional ${statement as ReturnType<typeof claimAnyStatement>}`.execute(
      connections.get(),
    )
  ).rows;

/** A table of jobs without the column `priority` for the EXPLAIN tests of the claims on MySQL; `queue` is the queue `reserve` asks for. */
type ClaimSeeding = {
  label: string;
  jobs: number;
  queueOf: (n: number) => string;
  delayed: (n: number) => number;
  due: number;
  expired: boolean;
  queue?: string;
};

// With a third of the rows delayed MySQL picks the index by itself; with every row due it plans a scan and a sort, which locks every matched row until the claim ends.
const FAIR_SEEDINGS: readonly ClaimSeeding[] = [
  {
    label: 'a third of 300 jobs delayed',
    jobs: 300,
    queueOf: (n) => (n % 2 === 0 ? 'default' : 'mail'),
    delayed: (n) => n % 3,
    due: 1_500,
    expired: false,
  },
  {
    label: 'every one of 100 jobs due',
    jobs: 100,
    queueOf: (n) => (n % 2 === 0 ? 'default' : 'mail'),
    delayed: () => 0,
    due: 1_000,
    expired: false,
  },
  {
    label: 'every one of 100 jobs expired',
    jobs: 100,
    queueOf: (n) => (n % 2 === 0 ? 'default' : 'mail'),
    delayed: () => 0,
    due: 1_000,
    expired: true,
  },
];

/**
 * Fills `jobs` afresh with `seeding`, and answers the reads' own time, in milliseconds after the push: the jobs the seeding delays are not due yet, and the rest are.
 * Rows to plan for, and statistics that know them: on an empty table the optimizer reads nothing and may name no index.
 */
async function seedClaims(
  driver: QueueUnderTest['driver'],
  connections: NonNullable<QueueUnderTest['connections']>,
  clock: QueueUnderTest['clock'],
  { jobs, queueOf, delayed, due, expired }: ClaimSeeding,
): Promise<number> {
  await sql`truncate table jobs`.execute(connections.get());
  clock.freeze();
  await driver.pushMany!(
    Array.from({ length: jobs }, (_, n) => ({ queue: queueOf(n), payload: `job ${n}`, delaySeconds: delayed(n) })),
  );
  if (expired) await sql`update jobs set reserved_at = 1000 + id`.execute(connections.get());
  await sql`analyze table jobs`.execute(connections.get());

  return clock.now() + due;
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

  describe.runIf(ORDERS_WITH_COLUMN[kind])('that orders by priority', () => {
    const labels = (jobs: (ReservedJob | undefined)[]) => jobs.map((job) => job?.payload);
    const reserveEach = async (driver: QueueUnderTest['driver'], count: number) => {
      const jobs: (ReservedJob | undefined)[] = [];

      for (let n = 0; n < count; n++) jobs.push(await driver.reserve(['default']));

      return jobs;
    };
    const reserveAll = async (driver: QueueUnderTest['driver']) =>
      labels([
        await driver.reserve(['default']),
        await driver.reserve(['default']),
        await driver.reserve(['default']),
        await driver.reserve(['default']),
      ]);

    it('hands out the lowest priority first, and among equals the oldest', async () => {
      await withColumn(kind, async ({ driver, clock }) => {
        // A millisecond between the pushes: what a driver may leave to chance is jobs that are due in the same one.
        clock.freeze();
        for (const [payload, priority] of [
          ['a', 0],
          ['b', -2],
          ['c', 0],
          ['d', -2],
          ['e', 3],
          ['f', 3],
        ] as const) {
          await driver.push('default', payload, 0, priority === 0 ? undefined : { priority });
          clock.travel({ milliseconds: 1 });
        }

        expect(labels(await reserveEach(driver, 6))).toEqual(['b', 'd', 'a', 'c', 'e', 'f']);
      });
    });

    it('takes the priority of the entries of pushMany', async () => {
      await withColumn(kind, async ({ driver }) => {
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
      await withColumn(kind, async ({ driver }) => {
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

  describe.runIf(ORDERS_WITH_COLUMN[kind])('that orders by priority within a queue only', () => {
    // A delayed job keeps its priority in its record, which is where a driver may read it from when the job is due.
    const record = (label: string, priority?: number) =>
      JSON.stringify({ label, ...(priority === undefined ? {} : { priority }) });
    const labelOf = (job: ReservedJob | undefined) =>
      job === undefined ? undefined : (JSON.parse(job.payload) as { label: string }).label;

    it('gives a queue by priority and still takes the queues in the order given', async () => {
      await withColumn(kind, async ({ driver }) => {
        await driver.push('default', 'urgent', 0, { priority: -5 });
        await driver.push('mail', 'plain', 0);
        await driver.push('mail', 'late', 0, { priority: 5 });
        expect([
          (await driver.reserve(['mail', 'default']))?.payload,
          (await driver.reserve(['mail', 'default']))?.payload,
          (await driver.reserve(['mail', 'default']))?.payload,
        ]).toEqual(['plain', 'late', 'urgent']);
      });
    });

    it('leaves out the queues in except when it picks the heads', async () => {
      await withColumn(kind, async ({ driver }) => {
        await driver.push('a', 'a1', 0, { priority: -5 });
        await driver.push('b', 'b1', 0);
        await driver.push('c', 'c1', 0);
        expect((await driver.reserveAny!(['a', 'b']))?.payload).toBe('c1');
        expect((await driver.reserveAny!(['a', 'b', 'c']))?.payload).toBeUndefined();
        expect((await driver.reserveAny!(['a']))?.payload).toBe('b1');
      });
    });

    it('keeps a delayed job of a better priority back until its time, and it blocks no job behind it', async () => {
      await withColumn(kind, async ({ driver, clock }) => {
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
      await withColumn(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', record('delayed urgent', -5), 5, { priority: -5 });
        await driver.push('default', record('delayed late', 9), 5, { priority: 9 });
        await driver.push('default', record('plain'), 0);
        clock.travel({ seconds: 6 });
        expect([
          labelOf(await driver.reserve(['default'])),
          labelOf(await driver.reserve(['default'])),
          labelOf(await driver.reserve(['default'])),
        ]).toEqual(['delayed urgent', 'plain', 'delayed late']);
      });
    });

    it('keeps the priority of a job that is released', async () => {
      await withColumn(kind, async ({ driver }) => {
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
  describe.runIf(ORDERS_WITH_COLUMN[kind] && ORDER_WITHIN_PRIORITY[kind] === 'due')(
    'that orders equal priorities by when the jobs became due',
    () => {
      it('lets an expired claim compete with its own priority in reserve — it does not come first', async () => {
        await withColumn(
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
        await withColumn(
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
        await withColumn(kind, async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('a', 'a1 (p5, first due)', 0, { priority: 5 });
          clock.travel({ seconds: 1 });
          await driver.push('b', 'b1', 0);
          clock.travel({ seconds: 1 });
          await driver.push('a', 'a2 (p0, due last)', 0);
          clock.travel({ seconds: 1 });
          // a's head is a2, not the job that became due first; b's head became due before it.
          const order = [
            (await driver.reserveAny!())?.payload,
            (await driver.reserveAny!())?.payload,
            (await driver.reserveAny!())?.payload,
            (await driver.reserveAny!())?.payload,
          ];

          expect(order).toEqual(['b1', 'a2 (p0, due last)', 'a1 (p5, first due)', undefined]);
        });
      });

      it('orders equal priorities by when the jobs became due, then by arrival: a delayed job pushed first comes after a job that is due sooner', async () => {
        await withColumn(kind, async ({ driver, clock }) => {
          clock.freeze();
          await driver.push('default', 'pushed first, due in 5 s', 5);
          await driver.push('default', 'pushed second, due now', 0);
          await driver.push('default', 'pushed third, due now', 0);
          await driver.push('default', 'urgent, due in 5 s', 5, { priority: -1 });
          clock.travel({ seconds: 6 });
          const order = [] as (string | undefined)[];

          for (let n = 0; n < 4; n++) order.push((await driver.reserve(['default']))?.payload);
          expect(order).toEqual([
            'urgent, due in 5 s',
            'pushed second, due now',
            'pushed third, due now',
            'pushed first, due in 5 s',
          ]);
        });
      });

      it('lets expired claims compete by priority, then by when they became due — not by arrival', async () => {
        await withColumn(
          kind,
          async ({ driver, clock }) => {
            clock.freeze();
            await driver.push('default', 'arrived first, due late', 5);
            await driver.push('default', 'arrived second, due first', 0);
            await driver.push('default', 'urgent, arrived last', 5, { priority: -1 });
            clock.travel({ seconds: 6 });
            // All three are claimed (by priority, then due time), and their claims run out.
            const claimed = [
              (await driver.reserve(['default']))?.payload,
              (await driver.reserve(['default']))?.payload,
              (await driver.reserve(['default']))?.payload,
            ];

            expect(claimed).toEqual(['urgent, arrived last', 'arrived second, due first', 'arrived first, due late']);
            clock.travel({ seconds: 20 });
            // The order of arrival (ids) is the reverse of the order of due time here: the claims that ran out follow the due time.
            const again = [
              (await driver.reserve(['default']))?.payload,
              (await driver.reserve(['default']))?.payload,
              (await driver.reserve(['default']))?.payload,
            ];

            expect(again).toEqual(['urgent, arrived last', 'arrived second, due first', 'arrived first, due late']);
          },
          { retryAfterSeconds: 10 },
        );
      });
    },
  );

  // Redis keeps priority 0 in a list (arrival order, due delayed jobs and expired claims at its end) and other priorities in a sorted set by due time.
  describe.runIf(ORDERS_WITH_COLUMN[kind] && ORDER_WITHIN_PRIORITY[kind] === 'list')('that keeps priority 0 in a list', () => {
    const record = (label: string, priority?: number) =>
      JSON.stringify({ label, ...(priority === undefined ? {} : { priority }) });
    const labelOf = (job: ReservedJob | undefined) =>
      job === undefined ? undefined : (JSON.parse(job.payload) as { label: string }).label;

    it('takes the queues of reserveAny in turn, each by priority', async () => {
      await withColumn(kind, async ({ driver }) => {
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
          expect([labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default']))]).toEqual([
            'due later',
            'lapsed',
          ]);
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
          expect([labelOf(await driver.reserve(['default'])), labelOf(await driver.reserve(['default']))]).toEqual([
            'waiting',
            'lapsed',
          ]);
        },
        { retryAfterSeconds: 10 },
      );
    });

    it.each([
      [5, ['b plain', 'a plain', 'lapsed']],
      [-5, ['b plain', 'lapsed', 'a plain']],
    ] as const)(
      'puts an expired claim of priority %i in its place in its own queue in reserveAny, not first',
      async (priority, expected) => {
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
            expect([
              labelOf(await driver.reserveAny!()),
              labelOf(await driver.reserveAny!()),
              labelOf(await driver.reserveAny!()),
            ]).toEqual(expected);
          },
          { retryAfterSeconds: 10 },
        );
      },
    );

    it('puts a delayed job of priority 0 that came due behind the jobs in the list, at the next claim', async () => {
      await withColumn(kind, async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('default', 'delayed', 5);
        await driver.push('default', 'first', 0);
        clock.travel({ seconds: 6 });
        await driver.push('default', 'second', 0);
        expect([
          (await driver.reserve(['default']))?.payload,
          (await driver.reserve(['default']))?.payload,
          (await driver.reserve(['default']))?.payload,
        ]).toEqual(['first', 'second', 'delayed']);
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
      const record = {
        v: 1,
        uuid: 'u1',
        job: 'a',
        data: { n: 1 },
        tries: 5,
        backoff: [3],
        dispatchedAt: 7,
        exceptions: 1,
        chain: [{ v: 1, job: 'b' }],
      };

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
        expect(
          await driver.ack(taken, [
            { queue: 'later', payload: 'next', delaySeconds: 0 },
            { queue: 'later', payload: 'delayed', delaySeconds: 30 },
          ]),
        ).toBe(true);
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

  it('clear: removes the unclaimed jobs of every priority, waiting and delayed, and keeps the claimed ones of every priority', async () => {
    await withColumn(kind, async ({ driver, clock }) => {
      clock.freeze();
      // A delayed job keeps its priority in its record (redis reads it there when the job is due).
      const record = (label: string, priority = 0) => JSON.stringify({ label, ...(priority === 0 ? {} : { priority }) });
      const push = (queue: string, label: string, delay: number, priority = 0) =>
        driver.push(queue, record(label, priority), delay, priority === 0 ? undefined : { priority });

      await push('mail', 'claimed urgent', 0, -7);
      const urgent = (await driver.reserve(['mail']))!;

      await push('mail', 'claimed plain', 0);
      const plain = (await driver.reserve(['mail']))!;

      expect([urgent.payload, plain.payload].map((payload) => (JSON.parse(payload) as { label: string }).label)).toEqual([
        'claimed urgent',
        'claimed plain',
      ]);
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

        for (let job = await driver.reserveAny!(); job; job = await driver.reserveAny!())
          taken.push(`${job.payload}#${job.attempts}`);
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
      const read: FailedJob = {
        uuid: 'a',
        connection: 'database',
        queue: 'default',
        job: 'test.job',
        payload: '{"availableAt":1}',
        exception: 'Error: boom',
        failedAt: 1000,
      };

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

      await expect(driver.ack(job, [{ queue: 'default', payload: 'next', delaySeconds: delay }])).rejects.toBeInstanceOf(
        QueueError,
      );
      expect(await driver.size('default')).toBe(1);
      expect(await driver.ack(job)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    });
  });

  it('names a refused value by its type, never by its text', async () => {
    await withQueue(kind, async ({ driver }) => {
      const error = await driver
        .push('default', 'a', 'a\nsecret' as unknown as number)
        .catch((thrown: unknown) => thrown as Error);

      expect((error as Error).message).toBe(
        `A delay must be a finite number of seconds up to ${MAX_DELAY_SECONDS}, not a value of type string.`,
      );
    });
  });

  it('refuses an invalid delay on release and ack even when the claim is no longer held (a bug in the caller is loud)', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'a', 0);
      const job = (await driver.reserve(['default']))!;

      expect(await driver.ack(job)).toBe(true);
      await expect(driver.release(job, Number.NaN)).rejects.toBeInstanceOf(QueueError);
      await expect(driver.ack(job, [{ queue: 'default', payload: 'next', delaySeconds: Number.NaN }])).rejects.toBeInstanceOf(
        QueueError,
      );
    });
  });

  it('accepts the longest delay, and a negative one, even -1e20, which is due at once', async () => {
    await withQueue(kind, async ({ driver }) => {
      await driver.push('default', 'far', MAX_DELAY_SECONDS);
      await driver.push('default', 'past', -5);
      await driver.push('default', 'long ago', -1e20);
      expect(await driver.size('default')).toBe(3);
      expect([(await driver.reserve(['default']))?.payload, (await driver.reserve(['default']))?.payload]).toEqual([
        'past',
        'long ago',
      ]);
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
          .execute(async (trx: Transaction<any>) => {
            await database.using(trx).push('default', 'rolled back', 0);
            throw new Error('rollback');
          })
          .catch(() => {});
        expect(await outside.size('default')).toBe(0);

        let seenBeforeCommit = -1;

        await db.transaction().execute(async (trx: Transaction<any>) => {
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

      await db.transaction().execute(async (trx: Transaction<any>) => {
        await expect(
          (driver as DatabaseQueueDriver).using(trx).ack(job, [{ queue: 'default', payload: 'next', delaySeconds: Number.NaN }]),
        ).rejects.toBeInstanceOf(QueueError);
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
    const entries = (last = `job ${rows - 1}`) =>
      Array.from({ length: rows }, (_, n) => ({
        queue: 'default',
        payload: n === rows - 1 ? last : `job ${n}`,
        delaySeconds: 0,
      }));

    it('refuses a bad delay in the last entry before the first statement, inside the transaction of an app', async () => {
      await withQueue(kind, async ({ driver, connections }) => {
        const bad = entries().map((entry, n) => (n === rows - 1 ? { ...entry, delaySeconds: Number.NaN } : entry));

        await connections!
          .get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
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
          {
            db,
            driver: kind,
            transaction: (work) => connections!.transaction(() => work()),
            inTransaction: () => connections!.inTransaction(),
          },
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
          .execute(async (trx: Transaction<any>) => {
            await database.using(trx).pushMany(entries());
            expect(await database.using(trx).size('default')).toBe(rows);
            throw new Error('rollback');
          })
          .catch(() => {});
        expect(await database.size('default')).toBe(0);
        await db.transaction().execute((trx: Transaction<any>) => database.using(trx).pushMany(entries()));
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
    await withQueue(kind, async ({ connections, driver, clock }) => {
      if (kind === 'mysql') {
        for (const seeding of FAIR_SEEDINGS) {
          const now = await seedClaims(driver, connections!, clock, seeding);
          const statements = [
            ...claimSelectStatements(sql, { now, expired: now - 90_000, except: [] }),
            ...claimSelectStatements(sql, { now, expired: now - 90_000, except: ['mail'] }),
          ];
          const { label } = seeding;

          expect(statements).toHaveLength(4);
          for (const statement of statements) {
            const { tables, sorts } = accesses(await explainRows(connections!, statement));
            const plan = JSON.stringify(tables);

            expect(
              tables.some(({ table, key }) => table === 'jobs' && key === FAIR_CLAIM_INDEX),
              `${label}: walks ${FAIR_CLAIM_INDEX}: ${plan}`,
            ).toBe(true);
            expect(sorts, `${label}: no sort: ${plan}`).toBe(false);
            expect(
              tables.map(({ access }) => access),
              `${label}: no full scan: ${plan}`,
            ).not.toContain('ALL');
          }
        }

        return;
      }

      const claim = claimAnyStatement(sql, kind, { now: 2_000_000, expired: 1_000_000, except: [] });
      const plan =
        kind === 'sqlite'
          ? (await sql<{ detail: string }>`explain query plan ${claim}`.execute(connections!.get())).rows
              .map((row) => row.detail)
              .join(' | ')
          : await connections!
              .get()
              .transaction()
              .execute(async (trx) => {
                // An empty table is read whole by Postgres anyway: without sequential scans the plan shows which index it would walk.
                await sql`set local enable_seqscan = off`.execute(trx);

                return (await sql<{ 'QUERY PLAN': string }>`explain ${claim}`.execute(trx)).rows
                  .map((row) => row['QUERY PLAN'].trim())
                  .join(' | ');
              });

      expect(plan.split(FAIR_CLAIM_INDEX).length - 1, `both subqueries walk ${FAIR_CLAIM_INDEX}: ${plan}`).toBe(2);
      expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/TEMP B-TREE|Sort|SCAN jobs|Seq Scan/);
      // Postgres: each subquery locks the row it found, skipping rows other workers are claiming (FOR UPDATE SKIP LOCKED).
      if (kind === 'pgsql') expect(plan.split('LockRows').length - 1, `both subqueries lock their row: ${plan}`).toBe(2);
    });
  });

  it.runIf(kind === 'mysql')(
    "reserve's locking reads walk the index of the first migration in order — no sort, no scan (EXPLAIN)",
    async () => {
      await withQueue(kind, async ({ connections, driver, clock }) => {
        const seedings: ClaimSeeding[] = [
          ...FAIR_SEEDINGS,
          {
            label: 'a small queue behind 290 jobs of another',
            jobs: 300,
            queueOf: (n) => (n < 290 ? 'bulk' : 'rare'),
            delayed: () => 0,
            due: 1_000,
            expired: false,
            queue: 'rare',
          },
          // Every row of the table matches the expired read: without the hint MySQL plans a scan and a sort.
          {
            label: 'every one of 100 jobs of a single queue expired',
            jobs: 100,
            queueOf: () => 'default',
            delayed: () => 0,
            due: 1_000,
            expired: true,
          },
        ];

        for (const seeding of seedings) {
          const now = await seedClaims(driver, connections!, clock, seeding);
          const statements = claimSelectStatements(sql, { now, expired: now - 90_000, queue: seeding.queue ?? 'default' });
          const { label } = seeding;

          expect(statements, `${label}: an expired claim, then a due job`).toHaveLength(2);
          for (const statement of statements) {
            const { tables, sorts } = accesses(await explainRows(connections!, statement));
            const plan = JSON.stringify(tables);

            expect(
              tables.length > 0 && tables.every(({ table, key }) => table === 'jobs' && key === QUEUE_DUE_INDEX),
              `${label}: walks ${QUEUE_DUE_INDEX}: ${plan}`,
            ).toBe(true);
            expect(sorts, `${label}: no sort: ${plan}`).toBe(false);
            expect(
              tables.map(({ access }) => access),
              `${label}: no full scan: ${plan}`,
            ).not.toContain('ALL');
          }
        }
      });
    },
  );

  it('stores times as whole milliseconds (node:sqlite binds numbers as REAL)', async () => {
    await withQueue(kind, async ({ driver, connections, clock }) => {
      clock.freeze(1_790_000_000_123);
      await driver.push('default', 'a', 1.5);
      const job = (await driver.reserve(['default'])) as ReservedJob | undefined;

      expect(job).toBeUndefined();
      const { rows } = await sql<{ available_at: unknown; typeof?: string }>`select available_at from jobs`.execute(
        connections!.get(),
      );

      expect(String(rows[0]!.available_at)).toBe('1790000001623');
    });
  });
});

/** The plan of `statement` as the database reports it — on Postgres without sequential scans, so an empty table shows the index it would walk. */
async function planOf(
  connections: NonNullable<QueueUnderTest['connections']>,
  kind: 'sqlite' | 'pgsql',
  statement: { compile: unknown },
): Promise<string> {
  const claim = statement as ReturnType<typeof claimAnyStatement>;

  if (kind === 'sqlite')
    return (await sql<{ detail: string }>`explain query plan ${claim}`.execute(connections.get())).rows
      .map((row) => row.detail)
      .join(' | ');

  return connections
    .get()
    .transaction()
    .execute(async (trx) => {
      await sql`set local enable_seqscan = off`.execute(trx);

      return (await sql<{ 'QUERY PLAN': string }>`explain ${claim}`.execute(trx)).rows
        .map((row) => row['QUERY PLAN'].trim())
        .join(' | ');
    });
}

describe.each(databaseKindsAndMysql)('the database queue driver on %s, with a priority column', (kind) => {
  const open = (connections: NonNullable<QueueUnderTest['connections']>, clock?: QueueUnderTest['clock']) =>
    new DatabaseQueueDriver(
      {
        db: connections.get(),
        driver: kind,
        hasPriority: (through) => tableHasColumn(connections, 'default', 'jobs', 'priority', 'integer', through),
      },
      { retryAfterSeconds: 90, ...(clock ? { clock } : {}) },
    );

  it('stores the priority of a job, 0 when it has none', async () => {
    await withColumn(kind, async ({ driver, connections }) => {
      await driver.push('default', 'plain', 0);
      await driver.push('default', 'urgent', 0, { priority: -7 });
      await driver.pushMany!([{ queue: 'default', payload: 'many', delaySeconds: 0, priority: 9 }]);
      const { rows } = await sql<{
        payload: string;
        priority: number | string;
      }>`select payload, priority from jobs order by id`.execute(connections!.get());

      expect(rows.map((row) => [row.payload, Number(row.priority)])).toEqual([
        ['plain', 0],
        ['urgent', -7],
        ['many', 9],
      ]);
    });
  });

  it('refuses a priority that is not a whole number from -1000 to 1000 before any SQL', async () => {
    await withColumn(kind, async ({ driver }) => {
      for (const priority of [1.5, 1001, -1001, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(driver.push('default', 'a', 0, { priority })).rejects.toBeInstanceOf(QueueError);
        await expect(
          driver.pushMany!([
            { queue: 'default', payload: 'a', delaySeconds: 0 },
            { queue: 'default', payload: 'b', delaySeconds: 0, priority },
          ]),
        ).rejects.toBeInstanceOf(QueueError);
      }

      expect(await driver.size('default')).toBe(0);
    });
  });

  it('takes the priority of the entries ack(job, next) queues, and refuses a bad one before it acknowledges', async () => {
    await withColumn(kind, async ({ driver }) => {
      await driver.push('default', 'seed', 0);
      const seed = (await driver.reserve(['default']))!;

      await expect(
        driver.ack(seed, [{ queue: 'default', payload: 'bad', delaySeconds: 0, priority: 5000 }]),
      ).rejects.toBeInstanceOf(QueueError);
      expect(await driver.counts?.('default')).toEqual({ ready: 0, delayed: 0, reserved: 1 });
      expect(await driver.ack(seed, [{ queue: 'default', payload: 'next', delaySeconds: 0, priority: -1 }])).toBe(true);
      expect((await driver.reserve(['default']))?.payload).toBe('next');
    });
  });

  it('writes pushMany in as few statements as five bound values a row allow', async () => {
    await withColumn(kind, async ({ connections, clock }) => {
      let statements = 0;
      const counting = connections!.get().withPlugin({
        transformQuery: ({ node }) => (statements++, node),
        transformResult: async ({ result }) => result,
      });
      const driver = new DatabaseQueueDriver(
        { db: counting, driver: kind, hasPriority: async () => true },
        { retryAfterSeconds: 90, clock },
      );
      const size = Math.floor(PARAMETER_LIMIT[kind] / 5);
      // One row more than a statement binds: a second statement, and the boundary row keeps its priority.
      const rows = size + 1;
      const entries = Array.from({ length: rows }, (_, n) => ({
        queue: 'default',
        payload: `job ${n}`,
        delaySeconds: 0,
        ...(n === rows - 1 ? { priority: -3 } : {}),
      }));

      // The first use of a MySQL driver checks the shape of `jobs`: that is no statement of the push.
      await driver.size('default');
      statements = 0;
      await driver.pushMany(entries);
      expect(statements, 'statements of pushMany').toBe(2);
      expect(await driver.size('default')).toBe(rows);
      expect((await driver.reserve(['default']))?.payload).toBe(`job ${rows - 1}`);
      expect((await driver.reserve(['default']))?.payload).toBe('job 0');
    });
  });

  it('leaves no job when the second statement of pushMany fails, and checks the priorities before the first', async () => {
    await withColumn(kind, async ({ connections, clock }) => {
      const db = connections!.get();

      // A trigger would fail the shape check of MySQL, which checks nothing about a constraint.
      if (kind === 'mysql') await sql.raw("alter table jobs add constraint refused check (payload <> 'explode')").execute(db);
      else await refuseExplode(db, kind);
      const driver = open(connections!, clock);
      const size = Math.floor(PARAMETER_LIMIT[kind] / 5);
      const entries = (last: string) =>
        Array.from({ length: size + 5 }, (_, n) => ({
          queue: 'default',
          payload: n === size + 4 ? last : `job ${n}`,
          delaySeconds: 0,
          priority: n % 3,
        }));

      await expect(driver.pushMany(entries('explode'))).rejects.toThrow(/refused/);
      expect(await driver.size('default')).toBe(0);
      const bad = entries('last').map((entry, n) => (n === size + 4 ? { ...entry, priority: 2000 } : entry));

      await expect(driver.pushMany(bad)).rejects.toBeInstanceOf(QueueError);
      expect(await driver.size('default')).toBe(0);
    });
  });

  /** A table whose backlog is not due: many delayed jobs of one priority, a few due ones of others, in two queues. */
  const withBacklog = async (
    driver: QueueUnderTest['driver'],
    connections: NonNullable<QueueUnderTest['connections']>,
    backlog = 100_000,
  ) => {
    await driver.pushMany!(
      Array.from({ length: backlog }, () => ({ queue: 'a', payload: 'x', delaySeconds: 3600, priority: 0 })),
    );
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
  const headConditions = (node: any): string[] => [
    ...(node['Index Name'] === PRIORITY_HEAD_INDEX && node['Index Cond'] ? [String(node['Index Cond'])] : []),
    ...(node.Plans ?? []).flatMap((child: any) => headConditions(child)),
  ];
  const analyzed = (connections: NonNullable<QueueUnderTest['connections']>, statement: unknown) =>
    connections
      .get()
      .transaction()
      .execute(async (trx) => {
        await sql`set local enable_seqscan = off`.execute(trx);
        const { rows } = await sql<{
          'QUERY PLAN': any;
        }>`explain (analyze, buffers, format json) ${statement as ReturnType<typeof claimAnyStatement>}`.execute(trx);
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

  // Postgres and SQLite plans; the MySQL plans are checked in the describe of the statements of the priority column.
  (kind === 'mysql' ? it.skip : it).each([
    [
      'reserve',
      (now: number, expired: number) => pickQueueStatement(sql, kind as 'pgsql' | 'sqlite', { queue: 'a', now, expired }),
      RESERVE,
    ],
    [
      'reserveAny',
      (now: number, expired: number) => pickAnyStatement(sql, kind as 'pgsql' | 'sqlite', { now, expired, except: [] }),
      ANY,
    ],
    [
      'reserveAny with except',
      (now: number, expired: number) => pickAnyStatement(sql, kind as 'pgsql' | 'sqlite', { now, expired, except: ['z'] }),
      ANY,
    ],
  ])(
    'picks for %s through seeks — no sort, no scan, and none of the delayed jobs read, however many there are (EXPLAIN)',
    async (_name, statement, expected) => {
      await withColumn(kind, async ({ driver, connections }) => {
        await withBacklog(driver, connections!);
        // Postgres plans the NULL lane of a column that cannot be NULL as an empty result under a sort of nothing: that is no sort of jobs.
        const plan = (await planOf(connections!, kind as 'pgsql' | 'sqlite', statement(NOW, 1_000_000))).replace(
          /->\s+Sort\s+\(cost=[^)]*rows=0 width=0\) \| Sort Key: [^|]*\| ->\s+Result\s+\(cost=0\.00\.\.0\.00 rows=0 width=0\) \| One-Time Filter: false/g,
          '',
        );

        // Postgres may walk the older index for one head and sort a single row (`Incremental Sort` under a `Limit`): the pages below bound that work.
        expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(
          kind === 'sqlite' ? /TEMP B-TREE|Sort|SCAN jobs/ : /->\s+Sort\s|Seq Scan/,
        );
        if (kind === 'sqlite') {
          const rows = (
            await sql<{ detail: string }>`explain query plan ${statement(NOW, 1_000_000)}`.execute(connections!.get())
          ).rows.map((row) => row.detail);
          const found = seeks(rows);

          // The planner may read the first expired range through either index of its table.
          for (const key of Object.keys(found))
            if (key.startsWith('jobs_reserved_at_available_at_id_index'))
              found['jobs_reserved_at_available_at_id_index (reserved_at<?)'] = found[key]!;
          expect(found, `the seeks of the plan: ${rows.join(' | ')}`).toEqual(expected);

          return;
        }

        const root = await analyzed(connections!, statement(NOW, 1_000_000));

        expect(
          pages(root),
          `pages read while 100000 delayed and 50000 due jobs wait: ${JSON.stringify(root).slice(0, 2000)}`,
        ).toBeLessThan(80);
        // The head seek is a seek of the head index that bounds the priority; no older index can answer it in order, so no plan reads a queue's due or delayed jobs for it.
        const heads = headConditions(root);

        expect(
          heads.some((cond) => /priority (=|IS NULL|>=)/.test(cond)),
          `a seek of the head index that bounds the priority: ${heads.join(' ; ')}`,
        ).toBe(true);
      });
    },
  );

  it('claims one picked job on Postgres with the whole condition on the locking level (EXPLAIN)', async () => {
    await withColumn(kind, async ({ connections }) => {
      if (kind !== 'pgsql') return;
      const plan = await planOf(connections!, kind, claimByIdStatement(sql, { id: 1, now: 2_000_000, expired: 1_000_000 }));

      expect(plan.split('LockRows').length - 1, `the subquery locks its row: ${plan}`).toBe(1);
      expect(plan, `the row by its key: ${plan}`).not.toMatch(/Seq Scan/);
    });
  });

  it('picks the right jobs through the seeks: the head of each queue by priority, with a backlog of delayed jobs', async () => {
    await withColumn(kind, async ({ connections, clock }) => {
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
    await withColumn(kind, async ({ connections, clock }) => {
      const driver = open(connections!, clock);

      await driver.pushMany(
        Array.from({ length: 3000 }, (_, n) => ({ queue: 'a', payload: `old ${n}`, delaySeconds: 0, priority: 500 })),
      );
      await driver.push('a', 'new', 0, { priority: -1 });
      expect((await driver.reserveAny())?.payload).toBe('new');
      expect((await driver.reserveAny())?.payload).toBe('old 0');
      expect((await driver.reserve(['a']))?.payload).toBe('old 1');
    });
  });

  it('never hands one job to two workers, and no claim comes back empty while a job waits: as many claims as jobs, all of them find one', async () => {
    await withColumn(kind, async ({ driver, target }) => {
      const queues = ['a', 'b', 'c'];
      const workerCount = 8;
      const perWorker = 12;

      await driver.pushMany!(
        Array.from({ length: workerCount * perWorker }, (_, n) => ({
          queue: queues[n % 3]!,
          payload: `job ${n}`,
          delaySeconds: 0,
          ...(n % 4 === 0 ? { priority: (n % 7) - 3 } : {}),
        })),
      );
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

            for (let claim = 0; claim < perWorker; claim += 1)
              mine.push((await (index % 2 === 0 ? worker.reserveAny() : worker.reserve(queues)))?.id);

            return mine;
          }),
        );
        const ids = taken.flat();

        expect(
          ids.filter((id) => id === undefined),
          'claims that found no job while jobs waited',
        ).toEqual([]);
        expect(new Set(ids).size, 'a job was claimed twice').toBe(ids.length);
        expect(ids).toHaveLength(workerCount * perWorker);
        const { rows } = await sql<{ attempts: number | string }>`select attempts from jobs`.execute(
          workers[0]!.connections.get(),
        );

        expect(rows.every((row) => Number(row.attempts) === 1)).toBe(true);
      } finally {
        await Promise.all(workers.map(({ connections }) => connections.destroy()));
      }
    });
  });

  it('knows the column inside a transaction too: using(trx) takes the answer of the outer driver, and writes the priority', async () => {
    await withColumn(kind, async ({ driver, connections }) => {
      const database = driver as DatabaseQueueDriver;

      const begin = connections!.get().transaction();

      // A claim on MySQL joins only a transaction begun at READ COMMITTED; the other databases take what they are given.
      await (kind === 'mysql' ? begin.setIsolationLevel('read committed') : begin).execute(async (trx: Transaction<any>) => {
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
    const hold = async (
      connections: NonNullable<QueueUnderTest['connections']>,
      clock: QueueUnderTest['clock'],
      during: () => Promise<void>,
    ) => {
      const now = clock.now();

      await connections
        .get()
        .transaction()
        .execute(async (trx) => {
          const picked = (
            await pickAnyStatement(sql, kind as 'pgsql' | 'sqlite', { now, expired: now - 90_000, except: [] }).execute(trx)
          ).rows[0]!.id!;

          expect((await claimByIdStatement(sql, { id: picked, now, expired: now - 90_000 }).execute(trx)).rows).toHaveLength(1);
          await during();
        });
    };

    it('takes the head of another queue, which its claim did not lock', async () => {
      await withColumn(kind, async ({ connections, clock, target }) => {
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
      await withColumn(kind, async ({ connections, clock, target }) => {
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
          const second = new DatabaseQueueDriver(
            { db: counting, driver: kind, hasPriority: async () => true },
            { retryAfterSeconds: 90, clock },
          );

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
      await withColumn(kind, async ({ connections, clock, target }) => {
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
                const id = (
                  await pickAnyStatement(sql, kind as 'pgsql' | 'sqlite', { now, expired: now - 90_000, except: [] }).execute(trx)
                ).rows[0]!.id!;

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
      await withColumn(kind, async ({ connections, clock, target }) => {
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
          const second = new DatabaseQueueDriver(
            { db: letting, driver: kind, hasPriority: async () => true },
            { retryAfterSeconds: 90, clock },
          );

          expect((await second.reserveAny())?.payload).toBe('only job');
        } finally {
          await other.destroy();
        }
      });
    });

    it('claims by one statement that locks one row, through the index of the first migration, when the picks lost (EXPLAIN)', async () => {
      await withColumn(kind, async ({ driver, connections }) => {
        await withBacklog(driver, connections!);
        for (const queue of [undefined, 'a']) {
          const plan = await planOf(
            connections!,
            'pgsql',
            claimFallbackStatement(sql, { ...(queue === undefined ? {} : { queue }), now: NOW, expired: 1_000_000 }),
          );

          expect(plan.split('LockRows').length - 1, `both subqueries lock one row: ${plan}`).toBe(2);
          expect(plan, `no sort and no full scan: ${plan}`).not.toMatch(/Sort|Seq Scan/);
        }

        const plan = await planOf(
          connections!,
          'pgsql',
          claimFallbackStatement(sql, { queue: 'a', now: NOW, expired: 1_000_000 }),
        );

        expect(plan, `the queue's due job through the index of the first migration: ${plan}`).toContain(
          'jobs_queue_reserved_at_available_at_index',
        );
      });
    });

    it('takes the next job of the queue when the head is locked, in reserveAny and in reserve', async () => {
      await withColumn(kind, async ({ connections, clock, target }) => {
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

  // MySQL ends a transaction at a schema change: it cannot add a column inside one, or roll one back.
  it.skipIf(kind === 'mysql')(
    'loads the column through the transaction the driver writes into: a query of the pool would wait for its lock',
    { timeout: 10_000 },
    async () => {
      await withColumn(kind, async ({ driver, connections }) => {
        await connections!
          .get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            // A schema change in the transaction makes the metadata stale: the next load has to go through the transaction.
            await sql`create table scratch_notes (id integer)`.execute(trx);
            // It answers instead of waiting: the load went through the transaction. Taken during a schema change, the answer counts as no.
            expect(await (driver as DatabaseQueueDriver).using(trx).priorities()).toBe(false);
          });
      });
    },
  );

  describe.runIf(kind !== 'mysql')("with a nullable column priority of the app's own", () => {
    // The column an app made itself may allow NULL: such a job is claimed, after every job that has a number.
    const nullable = async (
      test: (
        driver: DatabaseQueueDriver,
        insert: (
          queue: string,
          payload: string,
          priority: number | null,
          reservedAt?: number,
          delaySeconds?: number,
        ) => Promise<void>,
      ) => Promise<void>,
    ) => {
      const queue = await queueUnderTest(kind, { priorities: false });

      try {
        await sql`alter table jobs add column priority integer`.execute(queue.connections!.get());
        const driver = open(queue.connections!, queue.clock);
        const insert = async (name: string, payload: string, priority: number | null, reservedAt?: number, delaySeconds = 0) => {
          const now = queue.clock.now();

          await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at, priority)
            values (${name}, ${payload}, ${reservedAt === undefined ? 0 : 1}, ${reservedAt === undefined ? null : sql`cast(${reservedAt} as bigint)`}, cast(${now + delaySeconds * 1000} as bigint), cast(${now} as bigint), ${priority})`.execute(
            queue.connections!.get(),
          );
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
        expect([
          (await driver.reserve(['a']))?.payload,
          (await driver.reserve(['a']))?.payload,
          (await driver.reserve(['a']))?.payload,
        ]).toEqual(['numbered 3', 'null job', undefined]);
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

  it.skipIf(kind === 'mysql')(
    'does not remember a column a transaction added and rolled back: the answer is taken again afterwards',
    async () => {
      await withColumn(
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
    },
  );

  it('gives every caller that shares an answer that cannot be kept the answer no, so a claim outside the transaction runs without the column', async () => {
    await withColumn(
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
    await withColumn(kind, async ({ connections }) => {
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
    await withColumn(kind, async ({ connections, clock }) => {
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

describe.each(databaseKindsAndMysql)(
  'the database queue driver on %s, with the jobs table of before the priority column',
  (kind) => {
    it('claims by arrival, says it does not order by priority, and its readiness columns are unchanged', async () => {
      await withQueue(
        kind,
        async ({ driver, connections }) => {
          expect(await driver.priorities?.()).toBe(false);
          await driver.push('default', 'a', 0);
          await driver.push('mail', 'b', 0);
          await driver.push('default', 'c', 0);
          expect((await driver.reserve(['default']))?.payload).toBe('a');
          expect((await driver.reserveAny!())?.payload).toBe('b');
          expect((await driver.reserveAny!())?.payload).toBe('c');
          const { rows } = await sql<{ n: number | string }>`select count(*) as n from jobs`.execute(connections!.get());

          expect(Number(rows[0]!.n)).toBe(3);
        },
        { priorities: false },
      );
    });
  },
);

describe.runIf(queueKindsAndMysql.includes('mysql'))(
  'the database queue driver on mysql, with the statements of the priority column',
  () => {
    const NOW = 2_000_000;
    const EXPIRED = 1_000_000;
    /** After every job of the table is due: the lock of a job by its key is then planned for a row that matches. */
    const LATER = 9_000_000_000_000_000;

    /** A driver over `db` that skips the shape check, for a table the app changed: `jobs` with a `priority` that allows NULL. */
    const nullable = async (
      test: (
        driver: DatabaseQueueDriver,
        insert: (queue: string, payload: string, priority: number | null, reservedAt?: number) => Promise<void>,
      ) => Promise<void>,
    ) => {
      await withColumn('mysql', async ({ connections, clock }) => {
        const db = connections!.get();

        await sql`alter table jobs modify priority int null`.execute(db);
        const driver = new DatabaseQueueDriver(
          { db, driver: 'mysql', hasPriority: async () => true, keysChecked: async () => 'PRIMARY' },
          { retryAfterSeconds: 90, clock },
        );
        const insert = async (queue: string, payload: string, priority: number | null, reservedAt?: number) => {
          const now = clock.now();

          await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at, priority)
          values (${queue}, ${payload}, ${reservedAt === undefined ? 0 : 1}, ${reservedAt === undefined ? null : sql`cast(${reservedAt} as signed)`}, cast(${now} as signed), cast(${now} as signed), ${priority})`.execute(
            db,
          );
        };

        await test(driver, insert);
      });
    };

    it('claims a job with NULL after the jobs that have a number, in reserve and reserveAny', async () => {
      await nullable(async (driver, insert) => {
        await insert('a', 'null first', null);
        await insert('a', 'high number', 900);
        await insert('b', 'null of b', null);
        await insert('a', 'low number', -5);
        expect([
          (await driver.reserve(['a']))?.payload,
          (await driver.reserve(['a']))?.payload,
          (await driver.reserve(['a']))?.payload,
          await driver.reserve(['a']),
        ]).toEqual(['low number', 'high number', 'null first', undefined]);
        expect((await driver.reserveAny!())?.payload).toBe('null of b');
      });
    });

    it('takes the due NULL job of a queue whose numbered job is not due yet, and an expired claim with NULL after the numbers', async () => {
      await nullable(async (driver, insert) => {
        await driver.push('a', 'numbered, later', 60, { priority: -9 });
        await insert('a', 'null, due', null);
        expect((await driver.reserve(['a']))?.payload).toBe('null, due');
        await insert('c', 'null, expired', null, 1);
        await insert('c', 'number, expired', 5, 1);
        await insert('c', 'null, due', null);
        await insert('c', 'number, due', 7);
        expect([
          (await driver.reserve(['c']))?.payload,
          (await driver.reserve(['c']))?.payload,
          (await driver.reserve(['c']))?.payload,
          (await driver.reserve(['c']))?.payload,
        ]).toEqual(['number, expired', 'number, due', 'null, expired', 'null, due']);
      });
    });

    it('hands every job to one of several workers on connections of their own, with priorities, and counts the attempt once', async () => {
      await withColumn('mysql', async ({ driver, target, connections, clock }) => {
        const jobs = 60;

        await driver.pushMany!(
          Array.from({ length: jobs }, (_, n) => ({
            queue: n % 3 === 0 ? 'mail' : 'default',
            payload: `job ${n}`,
            delaySeconds: 0,
            priority: (n % 5) - 2,
          })),
        );
        const workers = Array.from({ length: 6 }, (_, n) => {
          const own = databaseConnections(connectionOptions(target as MysqlTarget, 3));

          return { own, queue: openDriver(target as MysqlTarget, own, { clock }).driver, any: n % 2 === 0 };
        });

        try {
          const claimed = await Promise.all(
            workers.map(async ({ queue, any }) => {
              const mine: ReservedJob[] = [];

              // A claim that finds nothing while a job waits is a defect: a worker stops only when two rounds in a row find none.
              for (let idle = 0; idle < 2;) {
                const job = any ? await queue.reserveAny!() : await queue.reserve(['default', 'mail']);

                if (job) {
                  mine.push(job);
                  idle = 0;
                } else idle += 1;
              }

              return mine;
            }),
          );
          const ids = claimed.flat().map((job) => job.id);

          expect(ids).toHaveLength(jobs);
          expect(new Set(ids).size, 'every job is claimed by one worker only').toBe(jobs);
          expect(claimed.flat().every((job) => job.attempts === 1)).toBe(true);
          const { rows } = await sql<{
            n: number | string;
            reserved: number | string;
          }>`select count(*) as n, sum(attempts) as reserved from jobs where reserved_at is not null and attempts = 1`.execute(
            connections!.get(),
          );

          expect([Number(rows[0]!.n), Number(rows[0]!.reserved)]).toEqual([jobs, jobs]);
        } finally {
          for (const { own } of workers) await own.destroy();
        }
      });
    }, 60_000);

    it('never gives the same job twice inside one transaction of the app, with priorities', async () => {
      await withColumn('mysql', async ({ connections, clock }) => {
        const db = connections!.get<any>();
        const database = new DatabaseQueueDriver(
          {
            db,
            driver: 'mysql',
            inTransaction: () => connections!.inTransaction(),
            transaction: (work, options) => connections!.transaction(() => work(), options),
            isolationLevel: () => 'read committed',
            hasPriority: async () => true,
          },
          { retryAfterSeconds: 90, clock },
        );

        await database.push('q', 'a', 0, { priority: 3 });
        await database.push('q', 'b', 0, { priority: -3 });
        const claimed = (jobs: (ReservedJob | undefined)[]) => jobs.flatMap((job) => (job === undefined ? [] : [job.id])).sort();
        const settled = async (label: string, jobs: (ReservedJob | undefined)[]) => {
          expect.soft(claimed(jobs), label).toHaveLength(2);
          expect.soft(new Set(claimed(jobs)).size, label).toBe(2);
          const { rows } = await sql<{
            attempts: number;
            reserved_at: unknown;
          }>`select attempts, reserved_at from jobs order by id`.execute(db);

          expect
            .soft(
              rows.map((row) => [row.attempts, row.reserved_at !== null]),
              label,
            )
            .toEqual([
              [1, true],
              [1, true],
            ]);
          await sql`update jobs set reserved_at = null, attempts = 0`.execute(db);
        };

        await settled(
          'connections.transaction',
          await connections!.transaction(() => Promise.all([database.reserve(['q']), database.reserve(['q'])]), {
            isolationLevel: 'read committed',
          }),
        );
        await settled(
          'using(trx)',
          await db
            .transaction()
            .setIsolationLevel('read committed')
            .execute((trx: Connection<any>) =>
              Promise.all([database.using(trx).reserve(['q']), database.using(trx).reserve(['q'])]),
            ),
        );
        await settled(
          'reserveAny',
          await connections!.transaction(
            () => Promise.all([database.reserveAny(), database.reserveAny(), database.reserveAny()]),
            { isolationLevel: 'read committed' },
          ),
        );
      });
    });

    it('never gives the same expired claim twice inside one transaction of the app, with priorities, and counts the second attempt', async () => {
      await withColumn('mysql', async ({ connections, clock }) => {
        clock.freeze();
        const db = connections!.get<any>();
        const database = new DatabaseQueueDriver(
          {
            db,
            driver: 'mysql',
            inTransaction: () => connections!.inTransaction(),
            transaction: (work, options) => connections!.transaction(() => work(), options),
            isolationLevel: () => 'read committed',
            hasPriority: async () => true,
          },
          { retryAfterSeconds: 90, clock },
        );

        await database.push('q', 'a', 0, { priority: 3 });
        await database.push('q', 'b', 0, { priority: -3 });
        expect(await database.reserve(['q'])).toBeDefined();
        expect(await database.reserve(['q'])).toBeDefined();
        clock.travel({ seconds: 91 });
        for (const take of [
          () => Promise.all([database.reserve(['q']), database.reserve(['q'])]),
          () => Promise.all([database.reserveAny(), database.reserveAny()]),
        ]) {
          const jobs = (await connections!.transaction(take, { isolationLevel: 'read committed' })).flatMap((job) =>
            job === undefined ? [] : [job],
          );

          expect(jobs.map((job) => job.id).sort(), 'two claims, two jobs').toHaveLength(2);
          expect(new Set(jobs.map((job) => job.id)).size).toBe(2);
          const { rows } = await sql<{ attempts: number }>`select attempts from jobs order by id`.execute(db);

          expect(rows.map((row) => Number(row.attempts))).toEqual([2, 2]);
          await sql`update jobs set reserved_at = 1, attempts = 1`.execute(db);
        }
      });
    });

    it('keeps queues called Mail, mail, a and "a " apart, with priorities: each job once, each queue its own', async () => {
      await withColumn('mysql', async ({ driver }) => {
        const queues = ['Mail', 'mail', 'a', 'a '];

        for (const [n, queue] of queues.entries()) {
          await driver.push(queue, `${queue}|late`, 0, { priority: 5 - n });
          await driver.push(queue, `${queue}|early`, 0, { priority: -5 + n });
        }

        for (const queue of queues) {
          expect([(await driver.reserve([queue]))?.payload, (await driver.reserve([queue]))?.payload]).toEqual([
            `${queue}|early`,
            `${queue}|late`,
          ]);
          expect(await driver.reserve([queue])).toBeUndefined();
        }

        expect(await driver.reserveAny!()).toBeUndefined();
      });
      await withColumn('mysql', async ({ driver }) => {
        const queues = ['Mail', 'mail', 'a', 'a '];

        for (const [n, queue] of queues.entries())
          for (const priority of [n, -n]) await driver.push(queue, `${queue}|${priority}`, 0, { priority });
        const seen: string[] = [];

        for (let job = await driver.reserveAny!(); job; job = await driver.reserveAny!()) seen.push(job.payload);
        expect(seen.sort()).toEqual(queues.flatMap((queue, n) => [`${queue}|${n}`, `${queue}|${-n}`]).sort());
      });
    });

    it('hands one worker 60 jobs in the order of (priority, available_at, id), with reserve and with reserveAny', async () => {
      for (const how of ['reserve', 'reserveAny'] as const) {
        await withColumn('mysql', async ({ driver, clock, connections }) => {
          clock.freeze();
          for (let n = 0; n < 60; n += 1) {
            await driver.push('q', `job ${n}`, (n * 7) % 5, { priority: ((n * 13) % 7) - 3 });
            if (n % 4 === 0) clock.travel({ seconds: 1 });
          }

          clock.travel({ seconds: 30 });
          const expected = (
            await sql<{ id: number | string }>`select id from jobs order by priority, available_at, id`.execute(
              connections!.get(),
            )
          ).rows.map((row) => String(row.id));
          const taken: string[] = [];

          for (
            let job = how === 'reserve' ? await driver.reserve(['q']) : await driver.reserveAny!();
            job;
            job = how === 'reserve' ? await driver.reserve(['q']) : await driver.reserveAny!()
          )
            taken.push(job.id);
          expect(taken, how).toEqual(expected);
        });
      }
    });

    it('skips the job another worker holds locked and takes the next one, in reserve and reserveAny', async () => {
      await withColumn('mysql', async ({ driver, connections }) => {
        await driver.push('q', 'urgent', 0, { priority: -5 });
        await driver.push('q', 'next', 0, { priority: 1 });
        await driver.push('other', 'elsewhere', 0, { priority: 9 });
        const db = connections!.get<any>();
        const holder = await db.transaction().execute(async (trx: Connection<any>) => {
          const urgent = (await sql<{ id: number | string }>`select id from jobs where payload = 'urgent'`.execute(trx)).rows[0]!
            .id;

          await sql`select id from jobs where id = ${urgent} for update`.execute(trx);
          const [one, any] = [await driver.reserve(['q']), await driver.reserveAny!()];

          return [one?.payload, any?.payload];
        });

        expect(holder[0]).toBe('next');
        expect(holder[1]).toBe('elsewhere');
        expect((await driver.reserveAny!())?.payload).toBe('urgent');
      });
    });

    /** Every row the engine read (`Handler_read_*`) while `run` ran on one connection of its own. */
    const reads = (
      connections: NonNullable<QueueUnderTest['connections']>,
      prepare: (db: Connection<any>) => Promise<() => Promise<unknown>>,
    ) =>
      connections
        .get<any>()
        .connection()
        .execute(async (db: Connection<any>) => {
          // With index condition pushdown the engine filters inside the index and counts no read for a row it drops: the rows a plan visits are then counted by `Handler_read_next`.
          await sql`set session optimizer_switch = 'index_condition_pushdown=off'`.execute(db);
          // What `prepare` does (the first use of a driver checks the shape of the table) is no part of the claim.
          const run = await prepare(db);

          // Counted as the difference of two readings: `flush status` would also reset counters of the whole server, which other runs read.
          const handlerReads = async () =>
            (
              await sql<{ Variable_name: string; Value: string }>`show session status like 'Handler_read%'`.execute(db)
            ).rows.reduce((sum, row) => sum + Number(row.Value), 0);
          const before = await handlerReads();

          await run();

          return (await handlerReads()) - before;
        });
    const READS = 60;

    it('claims from a queue by seeks: the reads of reserve do not grow with the delayed jobs ahead of a due one', async () => {
      await withColumn('mysql', async ({ driver, connections, clock }) => {
        await driver.pushMany!(
          Array.from({ length: 100_000 }, () => ({ queue: 'a', payload: 'later', delaySeconds: 3600, priority: -5 })),
        );
        await driver.push('a', 'due', 0, { priority: 5 });
        await driver.pushMany!(
          Array.from({ length: 5 }, (_, n) => ({ queue: 'b', payload: `b ${n}`, delaySeconds: 0, priority: n })),
        );
        await sql`analyze table jobs`.execute(connections!.get());
        let claimed: string | undefined;
        const read = await reads(connections!, async (db) => {
          const queue = new DatabaseQueueDriver(
            { db, driver: 'mysql', hasPriority: async () => true },
            { retryAfterSeconds: 90, clock },
          );

          await queue.size('a');

          return async () => void (claimed = (await queue.reserve(['a']))?.payload);
        });

        expect(claimed).toBe('due');
        expect(read, 'rows read by one claim while 100000 delayed jobs of a better priority wait').toBeLessThan(READS);
      });
    }, 120_000);

    it('claims for reserveAny by seeks: the reads do not grow with the number of jobs, nor with the delayed ones', async () => {
      const measure = async (jobs: number) => {
        let read = 0;

        await withColumn('mysql', async ({ driver, connections, clock }) => {
          const per = jobs / 3;

          await driver.pushMany!(
            ['a', 'b', 'c'].flatMap((queue) =>
              Array.from({ length: per }, (_, n) => ({
                queue,
                payload: `${queue} ${n}`,
                delaySeconds: n === 0 ? 0 : 3600,
                priority: n === 0 ? 3 : -1,
              })),
            ),
          );
          await sql`analyze table jobs`.execute(connections!.get());
          read = await reads(connections!, async (db) => {
            const queue = new DatabaseQueueDriver(
              { db, driver: 'mysql', hasPriority: async () => true },
              { retryAfterSeconds: 90, clock },
            );

            await queue.size('a');

            return async () => expect((await queue.reserveAny())?.payload).toMatch(/ 0$/);
          });
        });

        return read;
      };
      const small = await measure(3_000);
      const large = await measure(12_000);

      expect(small, 'rows read for 3 queues of 1000 jobs').toBeLessThan(READS * 3);
      expect(Math.abs(large - small), `rows read for 3 queues of 1000 jobs: ${small}, of 4000: ${large}`).toBeLessThan(READS);
    }, 120_000);

    it('reads only the queue that goes beyond the bound by its ordered range read: a flooded queue does not make reserveAny read the backlog of another', async () => {
      await withColumn('mysql', async ({ driver, connections, clock }) => {
        await driver.pushMany!(
          Array.from({ length: 100_000 }, () => ({ queue: 'bulk', payload: 'later', delaySeconds: 3600, priority: -5 })),
        );
        await driver.push('bulk', 'bulk due', 0, { priority: 0 });
        // 17 priorities without a due job in one queue: one more than the walk of a queue allows.
        await driver.pushMany!(
          Array.from({ length: 17 }, (_, n) => ({ queue: 'flood', payload: 'later', delaySeconds: 3600, priority: n - 20 })),
        );
        await driver.push('flood', 'flood due', 0, { priority: 5 });
        await sql`analyze table jobs`.execute(connections!.get());
        let claimed: string | undefined;
        const read = await reads(connections!, async (db) => {
          const queue = new DatabaseQueueDriver(
            { db, driver: 'mysql', hasPriority: async () => true },
            { retryAfterSeconds: 90, clock },
          );

          await queue.size('bulk');

          return async () => void (claimed = (await queue.reserveAny())?.payload);
        });

        expect(claimed).toBe('bulk due');
        expect(read, 'rows read by reserveAny: the bulk queue by seeks, the flooded one by its statement').toBeLessThan(1_000);
      });
    }, 120_000);

    /** The statements one `reserveAny` sends and the rows it reads, on the jobs `fill` pushes. */
    const pollWith = async (
      fill: (driver: QueueUnderTest['driver'], clock: QueueUnderTest['clock']) => Promise<void>,
      pickBounds?: PickBounds,
      except: readonly string[] = [],
      only?: string,
    ) => {
      let result = { statements: 0, read: 0, claimed: undefined as string | undefined, single: false };

      await withColumn('mysql', async ({ driver, connections, clock }) => {
        await fill(driver, clock);
        await sql`analyze table jobs`.execute(connections!.get());
        let statements = 0;
        let single = false;
        let claimed: string | undefined;
        const read = await reads(connections!, async (db) => {
          // The beyond-bound statement is the one that names the lane of NULL as `nul`.
          const counted = db.withPlugin({
            transformQuery: ({ node }) => (statements++, (single ||= JSON.stringify(node).includes(' as nul')), node),
            transformResult: async ({ result }) => result,
          });
          const queue = new DatabaseQueueDriver(
            { db: counted as Connection<any>, driver: 'mysql', hasPriority: async () => true },
            { retryAfterSeconds: 90, clock, ...(pickBounds === undefined ? {} : { pickBounds }) },
          );

          await queue.size('queue 000');

          return async () => {
            statements = 0;
            single = false;
            claimed = (only === undefined ? await queue.reserveAny(except) : await queue.reserve([only]))?.payload;
          };
        });

        result = { statements, read, claimed, single };
      });

      return result;
    };

    /** The statements one `reserveAny` sends on `jobs` with `queues` queues of one job each, and the rows it reads. */
    const poll = (queues: number, dueEvery: number) =>
      pollWith((driver) =>
        driver.pushMany!(
          Array.from({ length: queues }, (_, n) => ({
            queue: `queue ${String(n).padStart(3, '0')}`,
            payload: `job ${n}`,
            delaySeconds: n % dueEvery === 0 ? 0 : 3600,
            priority: n % 5,
          })),
        ),
      );

    /** `queues` queues that each have a delayed job at priority -1 (`later` of them) and a due one at 0: the walk has to pass the better priority. */
    const behind =
      (queues: number, later = 1) =>
      (driver: QueueUnderTest['driver']) =>
        driver.pushMany!(
          Array.from({ length: queues }, (_, n) => `queue ${String(n).padStart(3, '0')}`).flatMap((queue) => [
            ...Array.from({ length: later }, () => ({ queue, payload: `${queue} later`, delaySeconds: 3600, priority: -1 })),
            { queue, payload: `${queue} due`, delaySeconds: 0, priority: 0 },
          ]),
        );

    it('does not send queues to the beyond-bound read because other queues have better priorities with nothing due', async () => {
      const mixed = await pollWith(async (driver) => {
        await driver.pushMany!(
          Array.from({ length: 100_000 }, () => ({ queue: 'bulk', payload: 'later', delaySeconds: 3600, priority: -5 })),
        );
        await driver.push('bulk', 'bulk due', 0, { priority: 0 });
        await behind(70)(driver);
      });

      expect(mixed.claimed).toBe('bulk due');
      expect(mixed.statements, 'statements for bulk and 70 queues behind a better priority').toBeLessThanOrEqual(20);
      expect(mixed.read, 'rows read: the queues by seeks, none of the 100000 delayed jobs').toBeLessThan(2_000);
      const many = await pollWith(behind(200));

      expect(many.statements, 'statements for 200 queues behind a better priority').toBeLessThanOrEqual(20);
    }, 180_000);

    /** `queues` queues that each have `later` delayed jobs at distinct priorities below 0, and one due job at 0. */
    const deep = (queues: number, later: number) => (driver: QueueUnderTest['driver']) =>
      driver.pushMany!(
        Array.from({ length: queues }, (_, n) => `queue ${String(n).padStart(3, '0')}`).flatMap((queue) => [
          ...Array.from({ length: later }, (_, p) => ({
            queue,
            payload: `${queue} later`,
            delaySeconds: 3600,
            priority: p - later,
          })),
          { queue, payload: `${queue} due`, delaySeconds: 0, priority: 0 },
        ]),
      );

    it('picks 300 queues that are all beyond the bound of priorities with a constant number of statements for each hundred', async () => {
      const many = await pollWith(deep(300, 17));

      expect(many.claimed).toBe('queue 000 due');
      // The expired claim, the heads, 15 levels of 3 statements each (300 queues at 100 a statement), the one statement for all of them, the head, the lock and the write.
      expect(many.statements, 'statements for 300 queues beyond the bound').toBeLessThanOrEqual(60);
      expect(many.single, 'the beyond-bound statement runs above the bound').toBe(true);
    }, 180_000);

    it('crosses the size of a level statement: more queues than it answers for take more statements, and the same job', async () => {
      const whole = await pollWith(behind(7));
      const chunked = await pollWith(behind(7), { priorities: 16, levelQueues: 2 });

      expect(chunked.claimed).toBe(whole.claimed);
      // 7 queues at 2 a statement: 4 level statements instead of 1.
      expect(
        chunked.statements - whole.statements,
        `statements: ${whole.statements} whole, ${chunked.statements} in chunks of 2`,
      ).toBe(3);
    }, 120_000);

    it('never claims a job of an excluded queue, whatever path picks: an expired claim of `mail` is left alone while another queue is beyond the bound', async () => {
      const result = await pollWith(
        async (driver, clock) => {
          clock.freeze();
          await driver.push('mail', 'mail job', 0);
          expect(await driver.reserve(['mail'])).toBeDefined();
          clock.travel({ seconds: 91 });
          await deep(1, 17)(driver);
        },
        undefined,
        ['mail'],
      );

      expect(result.single, 'the queue beyond the bound was picked by the beyond-bound statement').toBe(true);
      expect(result.claimed).toBe('queue 000 due');
    }, 120_000);

    it('refuses at the lock a job of an excluded queue, even when a pick names it', async () => {
      await withColumn('mysql', async ({ driver, connections }) => {
        await driver.push('mail', 'a', 0);
        const id = (await sql<{ id: number | string }>`select id from jobs`.execute(connections!.get())).rows[0]!.id;
        const lock = (except: string[]) =>
          lockPickedStatement(sql, { id, now: Date.now() + 60_000, expired: 1_000_000, except, idIndex: 'PRIMARY' }).execute(
            connections!.get(),
          );

        expect((await lock([])).rows).toHaveLength(1);
        expect((await lock(['mail'])).rows, 'the queue is excluded').toHaveLength(0);
        expect((await lock(['other'])).rows).toHaveLength(1);
      });
    });

    /** `bulk` has `priorities` priorities of `each` delayed jobs ahead of one due job; `mail` has one due job, pushed first. */
    const backlog = (priorities: number, each: number) => async (driver: QueueUnderTest['driver']) => {
      await driver.push('mail', 'mail due', 0, { priority: 0 });
      for (let p = 0; p < priorities; p += 1)
        await driver.pushMany!(
          Array.from({ length: each }, () => ({
            queue: 'bulk',
            payload: 'later',
            delaySeconds: 3600,
            priority: p - priorities - 10,
          })),
        );
      await driver.push('bulk', 'bulk due', 0, { priority: 5 });
    };

    it('reads the not-due jobs of the better priorities of a queue beyond the bound once, not once for each priority it passes', async () => {
      const jobs = 30 * 1_000;
      const own = await pollWith(backlog(30, 1_000), undefined, [], 'bulk');

      expect(own.claimed).toBe('bulk due');
      expect(
        own.read,
        `rows read by reserve of a queue with ${jobs} delayed jobs on 30 priorities ahead of the due one`,
      ).toBeLessThan(jobs * 2);
      const any = await pollWith(backlog(30, 1_000));

      expect(any.claimed, 'the due job pushed first goes first').toBe('mail due');
      expect(any.read, 'rows read by reserveAny while another queue has that backlog').toBeLessThan(jobs * 2);
      expect(any.statements, 'statements of reserveAny').toBeLessThanOrEqual(20);
    }, 180_000);

    it.each(['reserve', 'reserveAny'] as const)(
      'claims in a transaction of the app begun at READ COMMITTED, with %s, a job that was committed after its first read',
      async (how) => {
        await withColumn('mysql', async ({ connections, clock, driver }) => {
          const db = connections!.get<any>();
          const database = new DatabaseQueueDriver(
            { db, driver: 'mysql', hasPriority: async () => true },
            { retryAfterSeconds: 90, clock },
          );
          const claimed = await db
            .transaction()
            .setIsolationLevel('read committed')
            .execute(async (trx: Connection<any>) => {
              // The transaction has read before the job is committed: a plain read at READ COMMITTED sees it.
              await sql`select count(*) as n from jobs`.execute(trx);
              await driver.push('mail', 'committed since', 0, { priority: 1 });
              const through = database.using(trx);

              return (how === 'reserve' ? await through.reserve(['mail']) : await through.reserveAny())?.payload;
            });

          expect(claimed, 'a claimable job was committed since: the claim takes it').toBe('committed since');
        });
      },
    );

    it('walks at most 15 levels of a queue with 40 priorities that are not due, and reads a head by the beyond-bound statement only above the bound', async () => {
      const above = await pollWith(deep(2, 40));

      expect(above.claimed).toBe('queue 000 due');
      expect(above.single, 'above the bound').toBe(true);
      expect(above.statements, 'statements: 2 + 15 levels + the beyond-bound read, the lock and the write').toBeLessThanOrEqual(
        25,
      );
      const below = await pollWith(deep(2, 5));

      expect(below.single, 'below the bound the beyond-bound statement never runs').toBe(false);
    }, 120_000);

    it('reads for reserveAny do not grow with the jobs that are not due: 200 queues with 20 of them each read what 200 queues with one read', async () => {
      const small = await pollWith(behind(200, 1));
      const large = await pollWith(behind(200, 20));

      // 20 times the not-due jobs read no more (the plans of the seeks differ a little with the table's statistics: about one row a queue).
      expect(
        large.read - small.read,
        `rows read with 1 not-due job per queue: ${small.read}, with 20: ${large.read}`,
      ).toBeLessThan(READS);
      expect(large.read, 'about 15 rows a queue').toBeLessThan(200 * 20);
    }, 180_000);

    it('sends a number of statements for reserveAny that does not grow with the idle queues', async () => {
      const idle = await poll(200, 1000);

      expect(idle.claimed, 'only queue 000 has a due job').toBe('job 0');
      const alone = await poll(2, 1000);

      // begin, the expired claim, the heads of the queues, the lock, the write, commit: the same for 2 queues as for 200.
      expect(idle.statements, `statements for 200 queues: ${idle.statements}, for 2: ${alone.statements}`).toBe(alone.statements);
      expect(idle.read, 'rows read for 200 queues').toBeLessThan(READS * 20);
    }, 120_000);

    it('sends a number of statements for reserveAny that does not grow with the queues that are due', async () => {
      const some = await poll(4, 1);
      const many = await poll(60, 1);

      expect(many.claimed).toBe('job 0');
      expect(many.statements, `statements for 60 due queues: ${many.statements}, for 4: ${some.statements}`).toBe(
        some.statements,
      );
      expect(many.read, 'rows read for 60 due queues').toBeLessThan(READS * 20);
    }, 120_000);

    it('takes the lower id when an expired claim and a due job have the same priority and became due together', async () => {
      await withColumn('mysql', async ({ driver, clock }) => {
        clock.freeze();
        await driver.push('q', 'first', 0, { priority: 2 });
        await driver.push('q', 'second', 0, { priority: 2 });
        expect((await driver.reserve(['q']))?.payload).toBe('first');
        clock.travel({ seconds: 91 });
        // The claim of `first` has run out and `second` is due: equal in everything but the id.
        expect((await driver.reserve(['q']))?.payload).toBe('first');
        expect((await driver.reserve(['q']))?.payload).toBe('second');
      });
    });

    it('reads the due head of a queue by its ordered range read above the bound of priorities without a due job, and by seeks below it', async () => {
      const claimWith = async (pickBounds: PickBounds | undefined) => {
        let read = 0;
        let claimed: string | undefined;
        const recursive: boolean[] = [];

        await withColumn('mysql', async ({ driver, connections, clock }) => {
          // 20 priorities that are not due, 150 jobs each, ahead of the due one.
          await driver.pushMany!(
            Array.from({ length: 3_000 }, (_, n) => ({
              queue: 'a',
              payload: 'later',
              delaySeconds: 3600,
              priority: (n % 20) - 30,
            })),
          );
          await driver.push('a', 'due', 0, { priority: 5 });
          await sql`analyze table jobs`.execute(connections!.get());
          read = await reads(connections!, async (db) => {
            // The beyond-bound statement is the one that names the lane of NULL as `nul`.
            const traced = db.withPlugin({
              transformQuery: ({ node }) => (recursive.push(JSON.stringify(node).includes(' as nul')), node),
              transformResult: async ({ result }) => result,
            });
            const queue = new DatabaseQueueDriver(
              { db: traced as Connection<any>, driver: 'mysql', hasPriority: async () => true },
              { retryAfterSeconds: 90, clock, ...(pickBounds === undefined ? {} : { pickBounds }) },
            );

            await queue.size('a');
            recursive.length = 0;

            return async () => void (claimed = (await queue.reserve(['a']))?.payload);
          });
        });
        expect(claimed).toBe('due');

        return { read, single: recursive.some(Boolean) };
      };
      const above = await claimWith(undefined);

      expect(above.single, 'above the bound the statement of the ordered range read runs').toBe(true);
      expect(
        above.read,
        'rows read above the bound: the ordered read reads the not-due jobs of the better priorities',
      ).toBeGreaterThan(1_000);
      const below = await claimWith({ priorities: 25 });

      expect(below.single, 'below the bound it never runs').toBe(false);
      expect(below.read, 'rows read below the bound: seeks only').toBeLessThan(READS * 4);
    }, 120_000);

    it('picks the same job on the seeks and on the beyond-bound read, in the order of Postgres: NULL last, expired claims at their own priority, delays', async () => {
      const drain = async (pickBounds: PickBounds, how: 'reserve' | 'reserveAny') => {
        const order: string[] = [];

        await withColumn('mysql', async ({ connections, clock }) => {
          clock.freeze();
          const db = connections!.get<any>();

          await sql`alter table jobs modify priority int null`.execute(db);
          const driver = new DatabaseQueueDriver(
            { db, driver: 'mysql', hasPriority: async () => true, keysChecked: async () => 'PRIMARY' },
            { retryAfterSeconds: 90, clock, pickBounds },
          );
          const insert = async (queue: string, priority: number | null, delay: number, label: string) => {
            const at = clock.now() + delay * 1000;

            await sql`insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at, priority) values (${queue}, ${label}, 0, null, ${at}, ${clock.now()}, ${priority})`.execute(
              db,
            );
          };
          // Delays of 3600 stay not due for the whole drain.
          const rows: [string, number | null, number][] = [
            ['q', 3, 0],
            ['q', null, 0],
            ['q', -2, 0],
            ['q', 3, 0],
            ['q', -2, 4],
            ['q', 0, 0],
            ['q', null, 0],
            ['q', 7, 0],
            ['q', -8, 3600],
            ['r', -9, 0],
            ['r', 1, 2],
            ['r', null, 0],
            ['r', 1, 0],
            ['r', -4, 3600],
            ['s', 4, 0],
            ['t', 2, 3600],
          ];

          for (const [n, [queue, priority, delay]] of rows.entries()) {
            await insert(queue, priority, delay, `${queue}${n}:${priority}`);
            if (n % 3 === 0) clock.travel({ seconds: 1 });
          }

          // Three claims that run out: they come back at their own priority (reserveAny: first, the oldest claim first).
          for (let n = 0; n < 3; n += 1) expect(await driver.reserve(['q'])).toBeDefined();
          clock.travel({ seconds: 91 });
          const now = clock.now();
          const claimed = (
            await sql<{
              id: number | string;
              payload: string;
            }>`select id, payload from jobs where reserved_at is not null order by reserved_at, available_at, id`.execute(db)
          ).rows;
          const due = (
            await sql<{
              id: number | string;
              queue: string;
              payload: string;
              priority: number | null;
              available_at: number | string;
            }>`select id, queue, payload, priority, available_at from jobs where available_at <= ${now} order by id`.execute(db)
          ).rows;
          const rank = (job: { priority: number | null; available_at: number | string; id: number | string }) => [
            job.priority === null ? 1 : 0,
            job.priority ?? 0,
            Number(job.available_at),
            Number(job.id),
          ];
          const byRank = (a: (typeof due)[number], b: (typeof due)[number]) => {
            const [x, y] = [rank(a), rank(b)];

            return x.findIndex((v, i) => v !== y[i]) < 0
              ? 0
              : x[x.findIndex((v, i) => v !== y[i])]! - y[x.findIndex((v, i) => v !== y[i])]!;
          };

          for (
            let job = how === 'reserve' ? await driver.reserve(['q']) : await driver.reserveAny();
            job;
            job = how === 'reserve' ? await driver.reserve(['q']) : await driver.reserveAny()
          )
            order.push(job.payload);
          // The order of Postgres, computed here: reserve takes queue q by (NULL last, priority, due time, id), expired claims included at their own priority and not-due jobs left;
          // reserveAny takes the oldest expired claim first, then the head of each queue (its lowest priority, by due time, id) that became due first.
          const expected: string[] = [];

          if (how === 'reserve')
            expected.push(
              ...due
                .filter((job) => job.queue === 'q')
                .sort(byRank)
                .map((job) => job.payload),
            );
          else {
            expected.push(...claimed.map((job) => job.payload));
            const left = due.filter((job) => !claimed.some((c) => c.id === job.id));

            for (;;) {
              const heads = [...new Set(left.map((job) => job.queue))].map(
                (queue) => left.filter((job) => job.queue === queue).sort(byRank)[0]!,
              );

              if (heads.length === 0) break;
              const next = heads.sort(
                (a, b) => Number(a.available_at) - Number(b.available_at) || Number(a.id) - Number(b.id),
              )[0]!;

              expected.push(next.payload);
              left.splice(left.indexOf(next), 1);
            }
          }

          expect(order, `${how}: the order of Postgres`).toEqual(expected);
        });

        return order;
      };

      for (const how of ['reserve', 'reserveAny'] as const) {
        const seeks = await drain({ priorities: 16 }, how);

        expect(seeks.length).toBeGreaterThan(5);
        expect(await drain({ priorities: 0 }, how), `${how}: every queue beyond the bound`).toEqual(seeks);
        expect(await drain({ priorities: 1 }, how), `${how}: one level`).toEqual(seeks);
        expect(await drain({ priorities: 2 }, how), `${how}: two levels`).toEqual(seeks);
      }
    }, 180_000);

    it('claims past more than a thousand priorities that are not due, by the beyond-bound read, whatever the number of them', async () => {
      await withColumn('mysql', async ({ driver }) => {
        await driver.pushMany!(
          Array.from({ length: 1001 }, (_, n) => ({ queue: 'a', payload: `later ${n}`, delaySeconds: 3600, priority: n - 1000 })),
        );
        await driver.push('a', 'due a', 0, { priority: 1 });
        await driver.push('b', 'due b', 0, { priority: 0 });
        expect((await driver.reserve(['a']))?.payload).toBe('due a');
        expect((await driver.reserveAny!())?.payload).toBe('due b');
        await driver.push('a', 'due again', 0, { priority: 1 });
        expect((await driver.reserveAny!())?.payload).toBe('due again');
      });
    }, 60_000);

    describe('while other workers hold claims that ran out locked', () => {
      it.each(['reserve', 'reserveAny'] as const)(
        'still claims the due job in %s after its picks went to claims it found locked',
        async (how) => {
          await withColumn(
            'mysql',
            async ({ driver, clock, connections, target }) => {
              clock.freeze();
              for (let n = 0; n < 5; n += 1) await driver.push('q', `lapsed ${n}`, 0, { priority: -1 });
              for (let n = 0; n < 5; n += 1) expect(await driver.reserve(['q'])).toBeDefined();
              clock.travel({ seconds: 91 });
              await driver.push('q', 'due', 0, { priority: 3 });
              const lapsed = (
                await sql<{ id: number | string }>`select id from jobs where payload like 'lapsed%'`.execute(connections!.get())
              ).rows.map((row) => Number(row.id));
              const other = databaseConnections(connectionOptions(target as MysqlTarget, 2));

              try {
                await other
                  .get<any>()
                  .transaction()
                  .execute(async (trx: Connection<any>) => {
                    for (const id of lapsed) await sql`select id from jobs where id = ${id} for update`.execute(trx);
                    const job = how === 'reserve' ? await driver.reserve(['q']) : await driver.reserveAny!();

                    expect(job?.payload).toBe('due');
                  });
              } finally {
                await other.destroy();
              }
            },
            { retryAfterSeconds: 90 },
          );
        },
      );
    });

    // `head`: the statement walks PRIORITY_HEAD_INDEX; `groupBy`: it lists the queues with a loose index scan.
    it.each([
      [
        'the earliest job of a queue',
        { head: false, groupBy: false, statement: (_id: number) => queueDueStatement(sql, { queue: 'a' }) },
      ],
      [
        'the lowest priority of a queue',
        { head: true, groupBy: false, statement: (_id: number) => nextPriorityStatement(sql, { queue: 'a' }) },
      ],
      [
        'the next priority of a queue',
        { head: true, groupBy: false, statement: (_id: number) => nextPriorityStatement(sql, { queue: 'a', after: -1 }) },
      ],
      [
        'the first job of a priority',
        { head: true, groupBy: false, statement: (_id: number) => laneHeadStatement(sql, { queue: 'a', priority: 2 }) },
      ],
      [
        'the first job of a priority, without the jobs a claim excluded',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) => laneHeadStatement(sql, { queue: 'a', priority: 2, excluded: [1, 2] }),
        },
      ],
      [
        'the first job of the lane of NULL',
        { head: true, groupBy: false, statement: (_id: number) => laneHeadStatement(sql, { queue: 'a', priority: null }) },
      ],
      [
        'the expired claim of a queue',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) => expiredCandidateStatement(sql, { queue: 'a', expired: EXPIRED }),
        },
      ],
      [
        'the expired claim of a queue, without the jobs a claim excluded',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) => expiredCandidateStatement(sql, { queue: 'a', expired: EXPIRED, excluded: [1, 2] }),
        },
      ],
      [
        'the expired claim of reserveAny',
        {
          head: false,
          groupBy: false,
          statement: (_id: number) => expiredAnyStatement(sql, { expired: EXPIRED, except: ['z'], excluded: [1] }),
        },
      ],
      [
        'the heads of every queue with a due job',
        { head: true, groupBy: true, statement: (_id: number) => queueHeadsStatement(sql, { now: NOW, except: [] }) },
      ],
      [
        'the heads of every queue with a due job, but some, without the jobs a claim excluded',
        {
          head: true,
          groupBy: true,
          statement: (_id: number) => queueHeadsStatement(sql, { now: NOW, except: ['z'], excluded: [1, 2] }),
        },
      ],
      [
        'the next priority of queues that are still open',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) =>
            queueLevelStatement(sql, {
              open: [
                { queue: 'a', after: -3 },
                { queue: 'b', after: 0 },
              ],
            }),
        },
      ],
      [
        'the next priority of queues that are still open, without the jobs a claim excluded',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) => queueLevelStatement(sql, { open: [{ queue: 'a', after: -3 }], excluded: [1, 2] }),
        },
      ],
      [
        'the due head of queues beyond the bound',
        { head: true, groupBy: false, statement: (_id: number) => beyondHeadsStatement(sql, { queues: ['a', 'b'], now: NOW }) },
      ],
      [
        'the due head of queues beyond the bound, without the jobs a claim excluded',
        {
          head: true,
          groupBy: false,
          statement: (_id: number) => beyondHeadsStatement(sql, { queues: ['a'], now: NOW, excluded: [1, 2] }),
        },
      ],
      [
        'the lock of a picked job',
        {
          head: false,
          groupBy: false,
          primaryRange: true as const,
          statement: (id: number) => lockPickedStatement(sql, { id, now: LATER, expired: EXPIRED, idIndex: 'PRIMARY' }),
        },
      ],
      [
        'the lock of a picked job of a queue',
        {
          head: false,
          groupBy: false,
          primaryRange: true as const,
          statement: (id: number) =>
            lockPickedStatement(sql, { id, now: LATER, expired: EXPIRED, queue: 'a', idIndex: 'PRIMARY' }),
        },
      ],
    ])('reads %s through an index of jobs, in order and without a sort (EXPLAIN)', async (_name, options) => {
      const { head, groupBy, statement } = options;
      const primaryRange = 'primaryRange' in options;

      await withColumn('mysql', async ({ driver, connections }) => {
        // Rows to plan for, and statistics that know them: on an empty table the optimizer reads nothing and may name no index.
        await driver.pushMany!(
          Array.from({ length: 600 }, (_, n) => ({
            queue: n % 2 === 0 ? 'a' : 'b',
            payload: `job ${n}`,
            delaySeconds: n % 3 === 0 ? 3600 : 0,
            priority: (n % 7) - 3,
          })),
        );
        // A nullable column, as an app's own table has it, so that the lane of NULL is planned as well.
        await sql`alter table jobs modify priority int null`.execute(connections!.get());
        await sql`update jobs set priority = null where id % 5 = 0`.execute(connections!.get());
        await sql`analyze table jobs`.execute(connections!.get());
        const id = Number(
          (await sql<{ id: number | string }>`select min(id) as id from jobs where id % 5 <> 0`.execute(connections!.get()))
            .rows[0]!.id,
        );
        const { tables, sorts, groupBy: grouped } = accesses(await explainRows(connections!, statement(id)));
        const jobs = tables.filter(({ table }) => table === 'jobs');
        const plan = JSON.stringify(tables);

        expect(jobs.length, `reads jobs: ${plan}`).toBeGreaterThan(0);
        expect(sorts, `no sort: ${plan}`).toBe(false);
        // `ALL` is no access of jobs but the one MySQL names for "a range, checked again for each row": no statement here is one.
        for (const { access, key } of jobs) {
          expect(['ref', 'range', 'const', 'eq_ref'], `an index access, not a scan: ${plan}`).toContain(access);
          expect(key, `an index: ${plan}`).toBeDefined();
        }

        if (head)
          expect(
            jobs.some(({ key }) => key === PRIORITY_HEAD_INDEX),
            `walks ${PRIORITY_HEAD_INDEX}: ${plan}`,
          ).toBe(true);
        // A lock by an equality on the primary key is a const read, which keeps the lock on a row the rest of the WHERE rejects; a range lets go of it at READ COMMITTED.
        if (primaryRange)
          expect(
            jobs.map(({ key, access }) => `${key}:${access}`),
            `reads jobs by a range of PRIMARY: ${plan}`,
          ).toEqual(['PRIMARY:range']);
        expect(grouped, `the queues by a loose index scan: ${plan}`).toBe(groupBy);
      });
    });
  },
);
