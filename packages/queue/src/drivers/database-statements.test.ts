import type { Connection } from '@marmeon/database';
import { describe, expect, it } from 'vitest';
import { databaseKinds, queueUnderTest } from '../__fixtures__/targets.ts';
import { QueueError } from '../registry.ts';
import { DatabaseQueueDriver, PRIORITY_COLUMN_MISSING } from './database.ts';

/** Every statement `work` sends through `db`, as the database receives it (placeholders as `?`). */
async function statementsOf(db: Connection<any>, work: (recording: Connection<any>) => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const recording = db.withPlugin({
    transformQuery: ({ node, queryId }) => (seen.push(db.getExecutor().compileQuery(node, queryId).sql.replaceAll(/\$\d+/g, '?')), node),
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
        const driver = new DatabaseQueueDriver({ db, driver: kind, hasPriority: async () => false }, { retryAfterSeconds: 90, clock: queue.clock });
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
        const driver = new DatabaseQueueDriver({ db, driver: kind, hasPriority: async () => false }, { retryAfterSeconds: 90, clock: queue.clock });
        expect(await driver.priorities()).toBe(false);
        await expect(driver.push('default', 'a', 0, { priority: 1 })).rejects.toThrow(new QueueError(`The jobs table ${PRIORITY_COLUMN_MISSING}`));
        await expect(driver.pushMany([{ queue: 'default', payload: 'a', delaySeconds: 0, priority: -1 }])).rejects.toBeInstanceOf(QueueError);
        await driver.push('default', 'seed', 0);
        const seed = await driver.reserve(['default']);
        // An acknowledgement takes a successor with a priority without it: the claim ends, and the chain goes on.
        expect(await driver.ack(seed!, [{ queue: 'default', payload: 'x', delaySeconds: 0, priority: 5 }])).toBe(true);
        expect(await driver.size('default')).toBe(1);
        await expect(driver.ack(seed!, [{ queue: 'default', payload: 'y', delaySeconds: 0, priority: 5000 }])).rejects.toBeInstanceOf(QueueError);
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
      const vague = new DatabaseQueueDriver({ db, driver: kind, hasPriority: (async () => 'yes') as unknown as () => Promise<boolean> }, { retryAfterSeconds: 90, clock: queue.clock });
      expect(await vague.priorities()).toBe(false);
    } finally {
      await queue.close();
    }
  });

  it('runs a chain through on a table with the column when this process counts it as one without: nothing runs twice', async () => {
    const queue = await queueUnderTest(kind);
    try {
      const db = queue.connections!.get();
      const stale = new DatabaseQueueDriver({ db, driver: kind, hasPriority: async () => false }, { retryAfterSeconds: 90, clock: queue.clock });
      const aware = new DatabaseQueueDriver({ db, driver: kind, hasPriority: async () => true }, { retryAfterSeconds: 90, clock: queue.clock });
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
        { db: queue.connections!.get(), driver: kind, hasPriority: () => tableHasColumn(queue.connections!, 'default', 'jobs', 'priority', 'integer') },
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
      const driver = new DatabaseQueueDriver({ db: queue.connections!.get(), driver: kind, hasPriority: async () => false }, { retryAfterSeconds: 90, clock: queue.clock });
      // What `chain()` writes for a link that was queued with a priority by a process that saw the column: the first link, then its successor in ack.
      await driver.push('default', JSON.stringify({ link: 1 }), 0);
      const first = (await driver.reserve(['default']))!;
      expect(await driver.ack(first, [{ queue: 'default', payload: JSON.stringify({ link: 2 }), delaySeconds: 0, priority: -3 }])).toBe(true);
      const second = (await driver.reserve(['default']))!;
      expect(JSON.parse(second.payload)).toEqual({ link: 2 });
      expect(await driver.ack(second)).toBe(true);
      expect(await driver.size('default')).toBe(0);
    } finally {
      await queue.close();
    }
  });
});
