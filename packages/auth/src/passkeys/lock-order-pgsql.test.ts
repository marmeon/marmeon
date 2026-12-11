import type { Connections } from '@marmeon/database';
import { sql } from '@marmeon/database';
import { TestClock } from '@marmeon/core/testing';
import { setTimeout as pause } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, PGSQL_URL } from '../__fixtures__/databases.ts';
import type { AuthUserId } from '../user.ts';
import { RECOVERY_CODES_TABLE } from '../two-factor/store.ts';
import { PASSKEYS_TABLE, PasskeyStore, type NewPasskey } from './store.ts';

// Runs on Postgres (`pnpm test:pgsql`). A locking read locks the rows in the order its plan delivers them, and after an update a sequential scan and an index scan deliver the
// rows of one account in opposite order: two removals of the account's passkeys whose statements compiled to different plans deadlock unless the statement fixes the order.
describe.runIf(PGSQL_URL !== undefined)('the locks of remove() of a passkey on postgres', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  const clock = new TestClock();
  const user = 1 as AuthUserId;
  const db = () => connections.infrastructure<any>();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('pgsql'));
  }, 60_000);
  afterAll(() => close());
  beforeEach(async () => {
    for (const table of [PASSKEYS_TABLE, RECOVERY_CODES_TABLE]) await connections.get<any>().deleteFrom(table).execute();
  });

  const passkey = (overrides: Partial<NewPasskey>): NewPasskey => ({
    userId: 1,
    userHandle: 'handle-1',
    credentialId: 'cred-1',
    publicKey: 'key-1',
    algorithm: -7,
    signCount: 0,
    transports: [],
    aaguid: '00000000-0000-0000-0000-000000000000',
    backupEligible: false,
    backedUp: false,
    name: 'Laptop',
    ...overrides,
  });
  /** Waits until `waiting` backends of this database wait for a lock; counts the work, caps at ten seconds. */
  const untilLockWait = async (waiting: number) => {
    const deadline = Date.now() + 10_000;

    while (Date.now() < deadline) {
      const waits = await sql<{
        n: number | string;
      }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
        db(),
      );

      if (Number(waits.rows[0]?.n) >= waiting) return;
      await pause(20); // the poll waits for work to happen; it does not measure it
    }

    throw new Error(`Fewer than ${waiting} backends of this database came into lock wait within ten seconds.`);
  };
  /** Runs `work` in a transaction in which the scans named in `off` are disabled. */
  const without = <R>(off: readonly string[], work: () => Promise<R>) =>
    connections.transaction(async () => {
      for (const setting of off) await sql`${sql.raw(`set local ${setting} = off`)}`.execute(connections.get<any>());

      return work();
    });
  const delivered = (off: readonly string[]) =>
    without(off, async () =>
      (await sql<{ id: number }>`select id from passkeys where user_id = 1`.execute(connections.get<any>())).rows.map((row) =>
        Number(row.id),
      ),
    );

  const SEQ = ['enable_indexscan', 'enable_bitmapscan'];
  const INDEX = ['enable_seqscan', 'enable_bitmapscan'];

  /** Two passkeys of the account, the first renamed: a HOT update that moves its row within the page, so that a sequential and an index scan deliver them in opposite order. */
  const renamedPair = async (store: PasskeyStore) => {
    await sql`alter table passkeys set (autovacuum_enabled = false)`.execute(db());
    const first = await store.create(passkey({ credentialId: 'cred-a' }));
    const next = await store.create(passkey({ credentialId: 'cred-b' }));

    if (!first.ok || !next.ok) throw new Error('The passkeys were not created.');
    const a = first.value.id;
    const b = next.value.id;

    expect(await store.rename(user, a, 'Renamed')).toBe(true);
    const message =
      "A sequential and an index scan no longer deliver the account's passkeys in opposite order after the rename, so the test lacks the state the deadlock needs and must be rebuilt.";

    expect(await delivered(SEQ), message).toEqual([b, a]);
    expect(await delivered(INDEX), message).toEqual([a, b]);

    return { a, b };
  };

  /**
   * `second` and `first` queue behind a holder of the passkey `b`: `first` starts on the sequential side, which reaches `b` first, `second` on the index side, which reaches `a` first
   * and then waits for `b`. Without a fixed order, `first` gets `b` when the holder ends and wants `a`, which `second` holds.
   */
  const queued = async (
    b: number,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ): Promise<PromiseSettledResult<unknown>[]> => {
    const started: Promise<unknown>[] = [];
    let release!: () => void;

    try {
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      const holder = connections.transaction(async () => {
        await sql`select id from passkeys where id = ${b} for update`.execute(connections.get<any>());
        held();
        await released;
      });

      started.push(holder);
      await holding;
      const one = first();

      started.push(one);
      await untilLockWait(1);
      const two = second();

      started.push(two);
      await untilLockWait(2);
      release();
      await holder;

      return await Promise.allSettled([one, two]);
    } finally {
      release?.();
      await Promise.allSettled(started);
    }
  };

  it('lets two remove() of one account queue when one statement scans the table and the other an index, after a rename moved a row: both done, no deadlock', async () => {
    const store = new PasskeyStore(connections, clock);
    const { a, b } = await renamedPair(store);
    const [x, y] = await queued(
      b,
      () => without(SEQ, () => store.remove(user, a, { lastFactorAllowed: true })),
      () => without(INDEX, () => store.remove(user, b, { lastFactorAllowed: true })),
    );

    expect(x!.status, `first: ${String((x as PromiseRejectedResult).reason)}`).toBe('fulfilled');
    expect(y!.status, `second: ${String((y as PromiseRejectedResult).reason)}`).toBe('fulfilled');
    expect((x as PromiseFulfilledResult<unknown>).value).toEqual({ ok: true, value: { lastFactor: false } });
    expect((y as PromiseFulfilledResult<unknown>).value).toEqual({ ok: true, value: { lastFactor: true } });
    expect(await store.forUser(user)).toEqual([]);
  }, 60_000);

  it('lets a removeAll() and a remove() of one account queue when one statement scans the table and the other an index, after a rename moved a row: both done, no deadlock', async () => {
    const store = new PasskeyStore(connections, clock);
    const { b } = await renamedPair(store);
    const [x, y] = await queued(
      b,
      () => without(SEQ, () => store.removeAll(user)),
      () => without(INDEX, () => store.remove(user, b, { lastFactorAllowed: true })),
    );

    expect(x!.status, `removeAll: ${String((x as PromiseRejectedResult).reason)}`).toBe('fulfilled');
    expect(y!.status, `remove: ${String((y as PromiseRejectedResult).reason)}`).toBe('fulfilled');
    // The removeAll() came first in the queue, so the passkey was gone when the remove() reached it.
    expect((y as PromiseFulfilledResult<unknown>).value).toEqual({ ok: false, error: { kind: 'not-found' } });
    expect(await store.forUser(user)).toEqual([]);
  }, 60_000);
});
