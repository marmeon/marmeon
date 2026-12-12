import type { Connections } from '@marmeon/database';
import { sql } from '@marmeon/database';
import { setTimeout as pause } from 'node:timers/promises';

/** Settings that switch off index scans, leaving the plan a sequential scan (the table in storage order). */
export const SEQ = ['enable_indexscan', 'enable_bitmapscan'];
/** Settings that switch off sequential scans, leaving the plan an index scan. */
export const INDEX = ['enable_seqscan', 'enable_bitmapscan'];

/** Runs `work` in a transaction in which the scans named in `off` are disabled. */
export const withoutScans = <R>(connections: Connections, off: readonly string[], work: () => Promise<R>): Promise<R> =>
  connections.transaction(async () => {
    for (const setting of off) await sql`${sql.raw(`set local ${setting} = off`)}`.execute(connections.get<any>());

    return work();
  });

/** Waits until `waiting` backends of this database wait for a lock; counts the work, caps at ten seconds. */
export async function untilPgLockWait(connections: Connections, waiting: number): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    const waits = await sql<{
      n: number | string;
    }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
      connections.infrastructure<any>(),
    );

    if (Number(waits.rows[0]?.n) >= waiting) return;
    await pause(20); // the poll waits for work to happen; it does not measure it
  }

  throw new Error(`Fewer than ${waiting} backends of this database came into lock wait within ten seconds.`);
}

/**
 * `first` and `second` queue behind a holder transaction that runs `hold()` (it takes a row lock both want): `first` starts and waits, then `second` starts and waits, then the
 * holder ends. Without a fixed lock order, `first` gets what it waited for and wants the row `second` holds.
 */
export async function queueBehind(
  connections: Connections,
  hold: () => Promise<unknown>,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<PromiseSettledResult<unknown>[]> {
  const started: Promise<unknown>[] = [];
  let release!: () => void;

  try {
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = connections.transaction(async () => {
      await hold();
      held();
      await released;
    });

    started.push(holder);
    await holding;
    const one = first();

    started.push(one);
    await untilPgLockWait(connections, 1);
    const two = second();

    started.push(two);
    await untilPgLockWait(connections, 2);
    release();
    await holder;

    return await Promise.allSettled([one, two]);
  } finally {
    release?.();
    await Promise.allSettled(started);
  }
}
