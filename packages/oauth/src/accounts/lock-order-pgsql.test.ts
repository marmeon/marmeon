import type { AuthUserId } from '@marmeon/auth';
import { TestClock } from '@marmeon/core/testing';
import { Connections, sql } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { setTimeout as pause } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migratedConnections, PGSQL_URL } from '../__fixtures__/databases.ts';
import { marked, world } from '../test-helpers/social-accounts.ts';
import { SocialAccountStore } from './store.ts';

// Runs on Postgres (`pnpm test:pgsql`). A locking read locks the rows in the order its plan delivers them, so two removals of one user whose statements compiled to different plans
// (a sequential scan, an index scan) lock the user's rows in opposite order unless the statement fixes the order.
describe.runIf(PGSQL_URL !== undefined)('the locks of remove() on postgres', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let store: SocialAccountStore;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections('pgsql'));
  });
  afterAll(() => close());
  beforeEach(async () => {
    await connections.get<any>().deleteFrom('social_accounts').execute();
    await connections.get<any>().deleteFrom('users').execute();
    await world(connections).add({ id: 1 });
    store = new SocialAccountStore(
      connections,
      new TestClock(),
      new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64')),
      { registration: true, storeTokens: false },
    );
  });

  const db = () => connections.infrastructure<any>();
  const plan = async (query: string) =>
    (await sql<Record<string, string>>`${sql.raw(`explain (costs off) ${query}`)}`.execute(db())).rows
      .map((row) => Object.values(row).join(' '))
      .join('\n');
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

  it('lets two remove() of one user queue after the statistics turned a sequential scan into an index scan: one ok, one last-method, no deadlock', async () => {
    const started: Promise<unknown>[] = [];
    let release!: () => void;

    await sql`alter table social_accounts set (autovacuum_enabled = false)`.execute(db());

    try {
      // The physical order (gitlab, github) is the opposite of the provider order.
      expect((await store.create(1 as AuthUserId, marked('link', { id: 'gl-1', provider: 'gitlab' }, '1'))).ok).toBe(true);
      expect((await store.create(1 as AuthUserId, marked('link', { id: 'gh-1' }, '1'))).ok).toBe(true);
      await sql`analyze social_accounts`.execute(db());
      expect(
        await plan('select * from social_accounts where user_id = 1 for update'),
        'The statistics no longer make the server scan the table for this read, so the test lacks the state the deadlock needs and must be rebuilt.',
      ).toContain('Seq Scan');
      const gitlab = (
        await connections
          .get<any>()
          .selectFrom('social_accounts')
          .select('id')
          .where('provider', '=', 'gitlab')
          .executeTakeFirstOrThrow()
      ).id;
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      const holder = connections.transaction(async () => {
        await connections.get<any>().selectFrom('social_accounts').selectAll().where('id', '=', gitlab).forUpdate().execute();
        held();
        await released;
      });

      started.push(holder);
      await holding;
      const a = store.remove(1 as AuthUserId, 'github', async (rest) => rest.length > 0);

      started.push(a);
      await untilLockWait(1);
      const now = new Date();

      for (let from = 0; from < 5000; from += 1000) {
        const ids = Array.from({ length: 1000 }, (_, index) => 1000 + from + index);

        await connections
          .get<any>()
          .insertInto('users')
          .values(ids.map((id) => ({ id })))
          .execute();
        await connections
          .get<any>()
          .insertInto('social_accounts')
          .values(
            ids.map((id) => ({ user_id: id, provider: 'github', provider_id: `other-${id}`, created_at: now, updated_at: now })),
          )
          .execute();
      }

      await sql`analyze social_accounts`.execute(db());
      expect(
        await plan('select * from social_accounts where user_id = 1 for update'),
        'The statistics no longer make the server use the (user_id, provider) index for this read, so the test lacks the state the deadlock needs and must be rebuilt.',
      ).toContain('social_accounts_user_id_provider_unique');
      const b = store.remove(1 as AuthUserId, 'gitlab', async (rest) => rest.length > 0);

      started.push(b);
      await untilLockWait(2);
      release();
      await holder;
      const [x, y] = await Promise.allSettled([a, b]);

      expect(x.status, `first: ${String((x as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      expect(y.status, `second: ${String((y as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      const answers = [x, y].map((outcome) => (outcome as PromiseFulfilledResult<Awaited<typeof a>>).value);

      expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
      expect(answers.filter((answer) => !answer.ok).map((answer) => (answer as { error: { kind: string } }).error.kind)).toEqual([
        'last-method',
      ]);
      expect(await store.forUser(1 as AuthUserId)).toHaveLength(1);
    } finally {
      release?.();
      await Promise.allSettled(started);
    }
  }, 60_000);
});
