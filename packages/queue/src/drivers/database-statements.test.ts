import { sql, type Connection } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { composingQueue, databaseKinds, queueUnderTest } from '../__fixtures__/targets.ts';
import { QueueError } from '../registry.ts';
import {
  DatabaseQueueDriver,
  findStatement,
  PRIORITY_COLUMN_MISSING,
  pruneBatchesStatement,
  pruneResultsStatement,
  resultsStatement,
  resultStatement,
  stateStatement,
} from './database.ts';

/** Every statement `work` sends through `db`, as the database receives it (placeholders as `?`). */
async function statementsOf(db: Connection<any>, work: (recording: Connection<any>) => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const recording = db.withPlugin({
    transformQuery: ({ node, queryId }) => (
      seen.push(db.getExecutor().compileQuery(node, queryId).sql.replaceAll(/\$\d+/g, '?')),
      node
    ),
    transformResult: async ({ result }) => result,
  });

  await work(recording);

  return seen;
}

describe.each(databaseKinds)('the database queue driver on %s, with a jobs table that has no priority column', (kind) => {
  const lock = kind === 'pgsql' ? 'for update skip locked' : '';

  it('sends the statements it always did, byte for byte', async () => {
    const queue = await queueUnderTest(kind, { priorities: false });

    try {
      const seen = await statementsOf(queue.connections!.get(), async (db) => {
        const driver = new DatabaseQueueDriver(
          { db, driver: kind, hasPriority: async () => false },
          { retryAfterSeconds: 90, clock: queue.clock },
        );

        await driver.push('default', 'a', 0);
        await driver.pushMany([
          { queue: 'default', payload: 'b', delaySeconds: 0 },
          { queue: 'mail', payload: 'c', delaySeconds: 5 },
        ]);
        const job = await driver.reserve(['default']);

        await driver.reserveAny(['mail']);
        await driver.release(job!, 3);
        queue.clock.travel({ seconds: 3 });
        const again = await driver.reserveAny();

        // The claim is held: the acknowledgement goes through and the successor is inserted, without a priority.
        expect(again).toBeDefined();
        expect(await driver.ack(again!, [{ queue: 'default', payload: 'd', delaySeconds: 0 }])).toBe(true);
      });

      expect(seen).toEqual([
        'insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)\n      values (?, ?, 0, null, cast(? as bigint), cast(? as bigint)) returning id',
        'insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at) values (?, ?, 0, null, cast(? as bigint), cast(? as bigint)), (?, ?, 0, null, cast(? as bigint), cast(? as bigint))',
        `update jobs\n          set reserved_at = cast(? as bigint), attempts = attempts + 1\n          where id = (\n            select id from jobs\n            where queue = ? and ((reserved_at is null and available_at <= cast(? as bigint)) or reserved_at <= cast(? as bigint))\n            order by id\n            limit 1 ${lock}\n          )\n          returning id, queue, payload, attempts`,
        `update jobs\n      set reserved_at = cast(? as bigint), attempts = attempts + 1\n      where id = coalesce(\n        (select id from jobs where reserved_at <= cast(? as bigint) and queue not in (?)\n          order by reserved_at, available_at, id limit 1 ${lock}),\n        (select id from jobs where reserved_at is null and available_at <= cast(? as bigint) and queue not in (?)\n          order by reserved_at, available_at, id limit 1 ${lock})\n      )\n      returning id, queue, payload, attempts`,
        'update jobs set reserved_at = null, available_at = cast(? as bigint),\n      attempts = cast(? as integer), payload = ?\n      where id = cast(? as bigint) and attempts = cast(? as integer) and reserved_at is not null',
        `update jobs\n      set reserved_at = cast(? as bigint), attempts = attempts + 1\n      where id = coalesce(\n        (select id from jobs where reserved_at <= cast(? as bigint) ${''}\n          order by reserved_at, available_at, id limit 1 ${lock}),\n        (select id from jobs where reserved_at is null and available_at <= cast(? as bigint) ${''}\n          order by reserved_at, available_at, id limit 1 ${lock})\n      )\n      returning id, queue, payload, attempts`,
        'delete from jobs where id = cast(? as bigint) and attempts = cast(? as integer) and reserved_at is not null',
        'insert into jobs (queue, payload, attempts, reserved_at, available_at, created_at)\n      values (?, ?, 0, null, cast(? as bigint), cast(? as bigint)) returning id',
      ]);
    } finally {
      await queue.close();
    }
  });

  it('says it does not order by priority, and refuses a priority before any SQL', async () => {
    const queue = await queueUnderTest(kind, { priorities: false });

    try {
      const sent: string[] = await statementsOf(queue.connections!.get(), async (db) => {
        const driver = new DatabaseQueueDriver(
          { db, driver: kind, hasPriority: async () => false },
          { retryAfterSeconds: 90, clock: queue.clock },
        );

        expect(await driver.priorities()).toBe(false);
        await expect(driver.push('default', 'a', 0, { priority: 1 })).rejects.toThrow(
          new QueueError(`The jobs table ${PRIORITY_COLUMN_MISSING}`),
        );
        await expect(driver.pushMany([{ queue: 'default', payload: 'a', delaySeconds: 0, priority: -1 }])).rejects.toBeInstanceOf(
          QueueError,
        );
        await driver.push('default', 'seed', 0);
        const seed = await driver.reserve(['default']);

        // An acknowledgement takes a successor with a priority without it: the claim ends, and the chain goes on.
        expect(await driver.ack(seed!, [{ queue: 'default', payload: 'x', delaySeconds: 0, priority: 5 }])).toBe(true);
        expect(await driver.size('default')).toBe(1);
        await expect(
          driver.ack(seed!, [{ queue: 'default', payload: 'y', delaySeconds: 0, priority: 5000 }]),
        ).rejects.toBeInstanceOf(QueueError);
      });

      // The seed's insert and the successor's: the refused pushes sent nothing.
      expect(sent.filter((statement) => statement.startsWith('insert')).length).toBe(2);
    } finally {
      await queue.close();
    }
  });

  it('a connection that cannot tell, or answers something but true, counts as one without the column', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const db = queue.connections!.get();
      // The table has the column, but this connection says nothing about it.
      const silent = new DatabaseQueueDriver({ db, driver: kind }, { retryAfterSeconds: 90, clock: queue.clock });

      expect(await silent.priorities()).toBe(false);
      await expect(silent.push('default', 'a', 0, { priority: 1 })).rejects.toBeInstanceOf(QueueError);
      // Something other than exactly true is no column.
      const vague = new DatabaseQueueDriver(
        { db, driver: kind, hasPriority: (async () => 'yes') as unknown as () => Promise<boolean> },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      expect(await vague.priorities()).toBe(false);
    } finally {
      await queue.close();
    }
  });

  it('runs a chain through on a table with the column when this process counts it as one without: nothing runs twice', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const db = queue.connections!.get();
      const stale = new DatabaseQueueDriver(
        { db, driver: kind, hasPriority: async () => false },
        { retryAfterSeconds: 90, clock: queue.clock },
      );
      const aware = new DatabaseQueueDriver(
        { db, driver: kind, hasPriority: async () => true },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      // Another process, which saw the column, dispatched the chain with a priority; the worker of this one does not know it.
      await aware.push('default', 'link 1', 0, { priority: -2 });
      const first = (await stale.reserve(['default']))!;

      expect(await stale.ack(first, [{ queue: 'default', payload: 'link 2', delaySeconds: 0, priority: -2 }])).toBe(true);
      const second = (await stale.reserve(['default']))!;

      expect([first.payload, second.payload]).toEqual(['link 1', 'link 2']);
      expect(await stale.ack(second)).toBe(true);
      expect(await stale.reserve(['default'])).toBeUndefined();
      expect(await stale.size('default')).toBe(0);
    } finally {
      await queue.close();
    }
  });

  it('does not use a column priority that is not an integer: it counts as no column', async () => {
    const queue = await queueUnderTest(kind, { priorities: false });

    try {
      const { sql } = await import('@marmeon/database');
      const { tableHasColumn } = await import('@marmeon/database/internal');

      await sql`alter table jobs add column priority varchar(20)`.execute(queue.connections!.get());
      const driver = new DatabaseQueueDriver(
        {
          db: queue.connections!.get(),
          driver: kind,
          hasPriority: () => tableHasColumn(queue.connections!, 'default', 'jobs', 'priority', 'integer'),
        },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      expect(await driver.priorities()).toBe(false);
      await expect(driver.push('default', 'a', 0, { priority: 1 })).rejects.toBeInstanceOf(QueueError);
      await driver.push('default', 'a', 0);
      expect((await driver.reserve(['default']))?.payload).toBe('a');
    } finally {
      await queue.close();
    }
  });

  it('inserts the successor of an acknowledged job without its priority on a table without the column', async () => {
    const queue = await queueUnderTest(kind, { priorities: false });

    try {
      const driver = new DatabaseQueueDriver(
        { db: queue.connections!.get(), driver: kind, hasPriority: async () => false },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      // What `chain()` writes for a link that was queued with a priority by a process that saw the column: the first link, then its successor in ack.
      await driver.push('default', JSON.stringify({ link: 1 }), 0);
      const first = (await driver.reserve(['default']))!;

      expect(
        await driver.ack(first, [{ queue: 'default', payload: JSON.stringify({ link: 2 }), delaySeconds: 0, priority: -3 }]),
      ).toBe(true);
      const second = (await driver.reserve(['default']))!;

      expect(JSON.parse(second.payload)).toEqual({ link: 2 });
      expect(await driver.ack(second)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    } finally {
      await queue.close();
    }
  });
});

describe.each(databaseKinds)('the database queue driver on %s, with the tables of batches and results', (kind) => {
  it('ends a claim with the one delete it always sent when no settlement comes along, and never asks for a batch table', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const driver = new DatabaseQueueDriver(
        { db: queue.connections!.get(), driver: kind, hasPriority: async () => true, hasTables: async () => true },
        { retryAfterSeconds: 90, clock: queue.clock },
      );

      await driver.push('default', 'a', 0);
      await driver.push('default', 'b', 0);
      const first = (await driver.reserve(['default']))!;
      const second = (await driver.reserve(['default']))!;
      const seen = await statementsOf(queue.connections!.get(), async (db) => {
        const recording = new DatabaseQueueDriver(
          { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
          { retryAfterSeconds: 90, clock: queue.clock },
        );

        expect(await recording.ack(first)).toBe(true);
        expect(await recording.fail(second)).toBe(true);
      });
      const end = 'delete from jobs where id = cast(? as bigint) and attempts = cast(? as integer) and reserved_at is not null';

      expect(seen).toEqual([end, end]);
      expect(seen.some((statement) => /job_batch|job_results/.test(statement))).toBe(false);
    } finally {
      await queue.close();
    }
  });

  it.runIf(kind === 'sqlite')(
    'takes the write lock of SQLite before it reads a batch: the delete first when a job ends, the lock-taking update first for a cancel and an add',
    async () => {
      const queue = await queueUnderTest(kind);

      try {
        const driver = new DatabaseQueueDriver(
          { db: queue.connections!.get(), driver: kind, hasPriority: async () => true, hasTables: async () => true },
          { retryAfterSeconds: 90, clock: queue.clock },
        );
        const id = crypto.randomUUID();
        const member = crypto.randomUUID();

        await (await driver.composition())!.create(
          [{ id, kind: 'batch', total: 1, allowFailures: false }],
          [{ queue: 'member', payload: '{}', delaySeconds: 0 }],
        );
        const job = (await driver.reserve(['member']))!;
        const seen = await statementsOf(queue.connections!.get(), async (db) => {
          const recording = new DatabaseQueueDriver(
            { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
            { retryAfterSeconds: 90, clock: queue.clock },
          );

          expect(await recording.ack(job, undefined, { batch: { id, member, job: member, outcome: 'succeeded' } })).toBe(true);
        });

        expect(seen[0]).toMatch(/^delete from jobs /);
        expect(seen.findIndex((statement) => /from job_batches/.test(statement))).toBeGreaterThan(0);
        const other = crypto.randomUUID();

        await (await driver.composition())!.create([{ id: other, kind: 'batch', total: 1, allowFailures: false }], []);
        for (const run of [
          (store: Awaited<ReturnType<NonNullable<DatabaseQueueDriver['composition']>>> & {}) => store.cancel(other),
          (store: Awaited<ReturnType<NonNullable<DatabaseQueueDriver['composition']>>> & {}) => store.add(other, []),
        ]) {
          const recorded = await statementsOf(queue.connections!.get(), async (db) => {
            const recording = new DatabaseQueueDriver(
              { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
              { retryAfterSeconds: 90, clock: queue.clock },
            );

            await run((await recording.composition())!);
          });

          expect(recorded[0]).toBe('update job_batches set id = id where id = ?');
          expect(recorded.findIndex((statement) => statement.startsWith('select options from job_batches'))).toBe(1);
        }
      } finally {
        await queue.close();
      }
    },
  );

  it('reads a batch and its members in one statement, and the results of a flow in one', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const driver = new DatabaseQueueDriver(
        { db: queue.connections!.get(), driver: kind, hasPriority: async () => true, hasTables: async () => true },
        { retryAfterSeconds: 90, clock: queue.clock },
      );
      const id = crypto.randomUUID();

      await (await driver.composition())!.create(
        [
          {
            id,
            kind: 'flow',
            total: 2,
            allowFailures: false,
            members: [crypto.randomUUID(), crypto.randomUUID()].map((member) => ({ id: member, job: 'a.b' })),
          },
        ],
        [],
      );
      const seen = await statementsOf(queue.connections!.get(), async (db) => {
        const store = (await new DatabaseQueueDriver(
          { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
          { retryAfterSeconds: 90, clock: queue.clock },
        ).composition())!;

        expect((await store.find(id))?.members).toHaveLength(2);
        expect(await store.results(id)).toEqual([]);
      });

      expect(seen).toHaveLength(2);
    } finally {
      await queue.close();
    }
  });

  it('reads the state of a batch from its own row alone: one statement that never touches the member rows', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const open = (db: Connection<any>) =>
        new DatabaseQueueDriver(
          { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
          { retryAfterSeconds: 90, clock: queue.clock },
        );
      const driver = open(queue.connections!.get());
      const id = crypto.randomUUID();
      const flow = crypto.randomUUID();
      const members = Array.from({ length: 3 }, () => crypto.randomUUID());
      const store = (await driver.composition())!;

      await store.create(
        [
          { id, kind: 'batch', total: 3, allowFailures: true },
          {
            id: flow,
            kind: 'flow',
            total: 3,
            allowFailures: true,
            members: members.map((member) => ({ id: member, job: 'a.b' })),
            parent: { queue: 'parents', payload: '{}' },
          },
        ],
        [],
      );
      for (const [batch, kindOf] of [
        [id, 'batch'],
        [flow, 'flow'],
      ] as const) {
        for (const member of members) {
          await driver.push('m', '{}', 0);
          const job = (await driver.reserve(['m']))!;

          expect(await driver.fail(job, { batch: { id: batch, member, outcome: 'failed', job: member } })).toBe(true);
        }

        const stateSeen = await statementsOf(queue.connections!.get(), async (db) => {
          expect(await (await open(db).composition())!.state!(batch)).toMatchObject({ kind: kindOf, failedJobs: 3 });
        });

        expect(stateSeen).toHaveLength(1);
        expect(stateSeen[0], stateSeen[0]).toMatch(/job_batches/);
        expect(stateSeen[0], stateSeen[0]).not.toMatch(/job_batch_members/);
      }

      // The old read, to show the probe sees member rows when there are some.
      const findSeen = await statementsOf(queue.connections!.get(), async (db) => {
        await (await open(db).composition())!.find(id);
      });

      expect(findSeen.join('\n')).toMatch(/job_batch_members/);
    } finally {
      await queue.close();
    }
  });

  it('lists the failed members of a batch without reading the members that are done: the cost of find grows with the failures, not with the batch', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const db = queue.connections!.get();
      const driver = new DatabaseQueueDriver(
        { db, driver: kind, hasPriority: async () => true, hasTables: async () => true },
        { retryAfterSeconds: 90, clock: queue.clock },
      );
      const store = (await driver.composition())!;
      const id = crypto.randomUUID();
      const done = 600;

      await store.create([{ id, kind: 'batch', total: done + 2, allowFailures: true }], []);
      // The members that ended well, written as a settlement writes them: one row each, state `done`.
      for (let at = 0; at < done; at += 200) {
        const rows = Array.from(
          { length: Math.min(200, done - at) },
          () => sql`(${id}, ${crypto.randomUUID()}, '', 0, 'done', null)`,
        );

        await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id) values ${sql.join(rows)}`.execute(
          db,
        );
      }

      const failed = [crypto.randomUUID(), crypto.randomUUID()];

      for (const member of failed) {
        await driver.push('m', '{}', 0);
        const job = (await driver.reserve(['m']))!;

        expect(await driver.fail(job, { batch: { id, member, outcome: 'failed', job: member } })).toBe(true);
      }

      expect([...(await store.find(id))!.failedJobIds].sort()).toEqual([...failed].sort());
      // SQLite counts no rows in a plan: there the plan proves that the failed members are sought by batch and state, not filtered out of all of them,
      // and that the flow branch looks up the batch row before any member, so a plain batch reads none of its members there.
      if (kind === 'sqlite') {
        const plan = (await sql<{ detail: string }>`explain query plan ${findStatement(sql, id, kind)}`.execute(db)).rows
          .map((row) => row.detail)
          .join(' | ');

        expect(plan, plan).toMatch(/job_batch_members_state_batch_id_index \(state=\? AND batch_id=\?\)/);
        expect(plan, plan).toMatch(
          /SEARCH k USING INDEX sqlite_autoindex_job_batches_1 \(id=\?\) \| SEARCH m USING INDEX job_batch_members_batch_id_member_unique \(batch_id=\?\)/,
        );

        return;
      }

      // Postgres: what each node actually read. Sequential scans are off, as in the EXPLAIN test below, so the choice between scan and index is not a near tie on a small table.
      const lines = await db.transaction().execute(async (trx) => {
        await sql`set local enable_seqscan = off`.execute(trx);

        return (
          await sql<{
            'QUERY PLAN': string;
          }>`explain (analyze, costs off, timing off, summary off) ${findStatement(sql, id, kind)}`.execute(trx)
        ).rows.map((row) => row['QUERY PLAN']);
      });
      const plan = lines.join('\n');
      // Every node that reads member rows says how many it returned per loop: none may come near the members that are done, however the planner joins them.
      const reads = lines
        .filter((line) => /\bon job_batch_members\b/.test(line))
        .map((line) => {
          if (line.includes('(never executed)')) return 0;
          const counted = /actual rows=(\d+(?:\.\d+)?) loops=(\d+)/.exec(line);

          return counted === null ? Number.POSITIVE_INFINITY : Number(counted[1]) * Number(counted[2]);
        });

      expect(reads.length, plan).toBeGreaterThan(0);
      expect(Math.max(...reads), plan).toBeLessThan(done);
      const removed = [...plan.matchAll(/Rows Removed by (?:Join )?Filter: (\d+)/g)].map((match) => Number(match[1]));

      expect(Math.max(0, ...removed), plan).toBeLessThan(done);
      expect(plan, plan).toMatch(/job_batch_members_state_batch_id_index/);
    } finally {
      await queue.close();
    }
  });

  it('reads a result through its key, and prunes batches and results through their indexes (EXPLAIN)', async () => {
    const queue = await queueUnderTest(kind);

    try {
      const connections = queue.connections!;
      const plan = async (statement: unknown) => {
        const compiled = statement as ReturnType<typeof resultStatement>;

        if (kind === 'sqlite')
          return (await sql<{ detail: string }>`explain query plan ${compiled}`.execute(connections.get())).rows
            .map((row) => row.detail)
            .join(' | ');

        return connections
          .get()
          .transaction()
          .execute(async (trx) => {
            // An empty table is read whole by Postgres anyway: without sequential scans the plan shows which index it would walk.
            await sql`set local enable_seqscan = off`.execute(trx);

            return (await sql<{ 'QUERY PLAN': string }>`explain ${compiled}`.execute(trx)).rows
              .map((row) => row['QUERY PLAN'].trim())
              .join(' | ');
          });
      };
      const result = await plan(resultStatement(sql, { id: crypto.randomUUID(), now: 1 }, kind));

      expect(result, result).toMatch(kind === 'sqlite' ? /sqlite_autoindex_job_results_1/ : /job_results_pkey/);
      for (const prune of ['finished', 'cancelled', 'unfinished', 'flows'] as const) {
        const batches = await plan(pruneBatchesStatement(sql, prune, 1, kind));

        expect(batches, `${prune}: ${batches}`).toMatch(/job_batches_finished_at_created_at_index/);
        expect(batches, `${prune}: ${batches}`).not.toMatch(/Seq Scan|SCAN job_batches/);
      }

      const stateReading = await plan(stateStatement(sql, crypto.randomUUID()));

      expect(stateReading, stateReading).toMatch(kind === 'sqlite' ? /sqlite_autoindex_job_batches_1/ : /job_batches_pkey/);
      expect(stateReading, stateReading).not.toMatch(/Seq Scan|SCAN job_batches|job_batch_members/);
      // The members come out in order through a sort of one batch's rows, but the batch and its members are never scanned whole.
      for (const read of [findStatement(sql, crypto.randomUUID(), kind), resultsStatement(sql, crypto.randomUUID())]) {
        const reading = await plan(read);

        expect(reading, reading).toMatch(kind === 'sqlite' ? /sqlite_autoindex_job_batches_1/ : /job_batches_pkey/);
        expect(reading, reading).toMatch(/job_batch_members_batch_id_member_unique/);
        expect(reading, reading).not.toMatch(/Seq Scan|SCAN job_batches|SCAN m\b|SCAN job_batch_members/);
      }

      // The failed members of a plain batch are read through `(state, batch_id)`, so the members that are done are never read.
      const failedReading = await plan(findStatement(sql, crypto.randomUUID(), kind));

      expect(failedReading, failedReading).toMatch(/job_batch_members_state_batch_id_index/);
      if (kind === 'sqlite')
        expect(failedReading, failedReading).toMatch(/job_batch_members_state_batch_id_index \(state=\? AND batch_id=\?\)/);
      else
        expect(failedReading, failedReading).toMatch(
          /Index Cond: \(\(\(?state\)?(::text)? = 'failed'.*\) AND \(\(?batch_id\)?(::text)? = /,
        );
      const results = await plan(pruneResultsStatement(sql, 1, kind));

      expect(results, results).toMatch(/job_results_expires_at_index/);
      expect(results, results).toMatch(/job_batch_members_batch_id_member_unique/);
      expect(results, results).not.toMatch(/Seq Scan|SCAN job_results|SCAN m\b/);
    } finally {
      await queue.close();
    }
  });
});

// Runs when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`): the statements of the batch store on MySQL, with the plans the optimizer chooses.
describe.runIf(process.env.MARMEON_TEST_MYSQL_URL !== undefined)('the statements of batches, flows and results on mysql', () => {
  interface PlanRow {
    select_type: string;
    table: string | null;
    type: string | null;
    possible_keys: string | null;
    key: string | null;
    rows: number | string | null;
    Extra: string | null;
  }

  /** The ids the plans are asked about: a flow and a plain batch that have members and results, as the optimizer sees them in tables that are not empty. */
  interface Seeded {
    flow: string;
    batch: string;
    /** The uuid of a stored result. */
    result: string;
  }

  /**
   * Tables with rows in them: on an empty table the optimizer answers from the statistics and reads nothing, so the plans would say nothing about the keys. Most batches have
   * finished, as in an app that prunes, and a tenth have not.
   */
  async function withTables(test: (db: Connection<any>, seeded: Seeded) => Promise<void>): Promise<void> {
    const queue = await composingQueue('mysql');

    try {
      const db = queue.connections!.get();
      const seeded: Seeded = { flow: '', batch: '', result: '' };

      for (let n = 0; n < 400; n++) {
        const id = crypto.randomUUID();
        const kind = n % 4 === 0 ? 'flow' : 'batch';
        const finished = n % 10 !== 0;

        if (kind === 'flow' && finished) seeded.flow = id;
        if (kind === 'batch' && finished) seeded.batch = id;
        await sql`insert into job_batches (id, kind, name, total_jobs, pending_jobs, failed_jobs, options, created_at, cancelled_at, finished_at)
          values (${id}, ${kind}, null, 2, 0, 0, ${'{}'}, ${n + 1000}, ${n % 20 === 0 ? n : null}, ${finished ? n + 2000 : null})`.execute(
          db,
        );
        for (let member = 0; member < 3; member++) {
          const uuid = crypto.randomUUID();
          const failed = member === 0 && n % 3 === 0;

          await sql`insert into job_batch_members (batch_id, member, job, "position", state, failed_job_id) values (${id}, ${uuid}, 'a.b', ${member}, ${failed ? 'failed' : 'done'}, ${failed ? crypto.randomUUID() : null})`.execute(
            db,
          );
          if (kind === 'flow') seeded.result = uuid;
          if (kind === 'flow')
            await sql`insert into job_results (uuid, batch_id, job, result, created_at, expires_at) values (${uuid}, ${id}, 'a.b', '1', ${n}, ${n + 10_000})`.execute(
              db,
            );
        }
      }

      await sql`analyze table job_batches, job_batch_members, job_results`.execute(db);
      await test(db, seeded);
    } finally {
      await queue.close();
    }
  }

  const explain = async (db: Connection<any>, statement: unknown) =>
    (await sql<PlanRow>`explain format=traditional ${statement as ReturnType<typeof resultStatement>}`.execute(db)).rows;
  const show = (rows: readonly PlanRow[]) =>
    JSON.stringify(
      rows.map(({ select_type, table, type, possible_keys, key, rows: read, Extra }) => ({
        select_type,
        table,
        type,
        possible_keys,
        key,
        read,
        Extra,
      })),
    );

  it('reads a result and the record of a batch through their primary keys', async () => {
    await withTables(async (db, { batch, result: stored }) => {
      const result = await explain(db, resultStatement(sql, { id: stored, now: 1 }, 'mysql'));

      expect(
        result.map(({ key, type }) => [key, type]),
        show(result),
      ).toEqual([['PRIMARY', 'const']]);
      const state = await explain(db, stateStatement(sql, batch));

      expect(
        state.map(({ key, type }) => [key, type]),
        show(state),
      ).toEqual([['PRIMARY', 'const']]);
    });
  });

  it('prunes batches through the index on (finished_at, created_at), and finished flows through a range of it', async () => {
    await withTables(async (db) => {
      for (const prune of ['finished', 'cancelled', 'unfinished'] as const) {
        const plan = await explain(db, pruneBatchesStatement(sql, prune, 1, 'mysql'));

        expect(
          plan.map(({ key }) => key),
          `${prune}: ${show(plan)}`,
        ).toEqual(['job_batches_finished_at_created_at_index']);
      }

      // The finished flows are most of the finished batches, so the optimizer may read the table whole; the index is what the statement offers.
      const flows = await explain(db, pruneBatchesStatement(sql, 'flows', 1, 'mysql'));

      expect(flows[0]!.possible_keys, show(flows)).toBe('job_batches_finished_at_created_at_index');
    });
  });

  it('prunes results through the index on expires_at, and finds the flow of a result through the unique key of the members', async () => {
    await withTables(async (db) => {
      const results = await explain(db, pruneResultsStatement(sql, 1, 'mysql'));
      const reads = results.filter(({ table }) => table === 'job_results' || table === 'm');

      expect(
        reads.map(({ key }) => key),
        show(results),
      ).toEqual(['job_results_expires_at_index', 'job_batch_members_batch_id_member_unique']);
      expect(
        results.every(({ type }) => type !== 'ALL'),
        show(results),
      ).toBe(true);
    });
  });

  it('reads the members of a flow and its results through the keys of their tables, never a table whole', async () => {
    await withTables(async (db, { flow, batch }) => {
      for (const read of [findStatement(sql, flow, 'mysql'), findStatement(sql, batch, 'mysql'), resultsStatement(sql, flow)]) {
        const plan = await explain(db, read);
        const tables = plan.filter(({ table }) => table !== null && !table.startsWith('<'));

        expect(tables.length, show(plan)).toBeGreaterThan(0);
        expect(
          tables.map(({ type }) => type).filter((type) => type === 'ALL' || type === 'index'),
          show(plan),
        ).toEqual([]);
        expect(
          tables.every(({ key }) => key !== null),
          show(plan),
        ).toBe(true);
      }
    });
  });
});
