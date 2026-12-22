import { Connections, sql } from '@marmeon/database';
import type { TestApp } from '@marmeon/testing';
import { setTimeout as pause } from 'node:timers/promises';
import { expect } from 'vitest';

/** Waits until `waiting` backends of this database wait for a lock; counts the work, caps at ten seconds. */
async function untilLockWait(app: TestApp, waiting: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const waits = await sql<{
      n: number | string;
    }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
      app.make(Connections).infrastructure<any>(),
    );
    if (Number(waits.rows[0]?.n) >= waiting) return;
    await pause(20); // the poll waits for work to happen; it does not measure it
  }
  throw new Error(`Fewer than ${waiting} backends of this database came into lock wait within ten seconds.`);
}

/**
 * For lock-order tests on Postgres with an app of `database: 'isolated'`. `hold()` locks a row in a holder transaction, `store` starts
 * and waits for it, then `deletion` starts and waits, then the holder ends. Fails when either side rejects, as a deadlock victim does.
 */
export async function queued(
  app: TestApp,
  hold: () => Promise<unknown>,
  store: () => Promise<unknown>,
  deletion: () => Promise<unknown>,
): Promise<void> {
  const started: Promise<unknown>[] = [];
  let release!: () => void;
  try {
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = app.make(Connections).transaction(async () => {
      await hold();
      held();
      await released;
    });
    started.push(holder);
    await Promise.race([holding, holder]);
    const one = store();
    started.push(one);
    await untilLockWait(app, 1);
    const two = deletion();
    started.push(two);
    await untilLockWait(app, 2);
    release();
    await holder;
    const [ofStore, ofDeletion] = await Promise.allSettled([one, two]);
    expect(ofStore.status, `the store: ${String((ofStore as PromiseRejectedResult).reason)}`).toBe('fulfilled');
    expect(ofDeletion.status, `the deletion: ${String((ofDeletion as PromiseRejectedResult).reason)}`).toBe('fulfilled');
  } finally {
    release?.();
    await Promise.allSettled(started);
  }
}
